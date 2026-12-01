/**
 * CodeReplayGuard implementations: make each authorization code single use.
 *
 * Production uses D1 (`oauth_consumed_codes`, src/db/d1-schema.ts). The
 * in-memory guard is for tests and stdio only: it is per isolate, so it does
 * not stop a replay that lands on another Worker instance.
 */

import type { CodeReplayGuard } from "../contracts/auth.ts";

export class MemoryReplayGuard implements CodeReplayGuard {
    private readonly seen = new Map<string, number>();
    private readonly now: () => number;

    constructor(now: () => number = () => Math.floor(Date.now() / 1000)) {
        this.now = now;
    }

    consume(jti: string, expiresAt: number): Promise<boolean> {
        const now = this.now();
        for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
        if (this.seen.has(jti)) return Promise.resolve(false);
        this.seen.set(jti, expiresAt);
        return Promise.resolve(true);
    }
}

/** The subset of the D1 binding this guard uses. */
export interface D1Like {
    prepare(sql: string): D1StatementLike;
    batch(
        statements: D1StatementLike[]
    ): Promise<{ meta: { changes?: number } }[]>;
}
export interface D1StatementLike {
    bind(...values: unknown[]): D1StatementLike;
}

/**
 * Health probe for the code store: reads the table the token route writes,
 * so a missing migration shows as down, not only an unreachable database.
 */
export async function probeReplayStore(db: D1Like): Promise<"ok" | "down"> {
    try {
        await db.batch([
            db.prepare(
                "SELECT count(*) FROM oauth_consumed_codes WHERE expires_at < 0"
            ),
        ]);
        return "ok";
    } catch (error) {
        console.error("health: oauth code store unavailable", error);
        return "down";
    }
}

/**
 * Atomic insert-if-absent. `changes === 1` means this call stored the jti
 * first. A D1 error propagates, so the token route answers 503 rather than
 * treating an unreachable store as "not seen".
 */
export class D1ReplayGuard implements CodeReplayGuard {
    private readonly db: D1Like;
    private readonly now: () => number;

    constructor(
        db: D1Like,
        now: () => number = () => Math.floor(Date.now() / 1000)
    ) {
        this.db = db;
        this.now = now;
    }

    async consume(jti: string, expiresAt: number): Promise<boolean> {
        const [, insert] = await this.db.batch([
            this.db
                .prepare(
                    "DELETE FROM oauth_consumed_codes WHERE expires_at < ?"
                )
                .bind(this.now()),
            this.db
                .prepare(
                    "INSERT INTO oauth_consumed_codes (jti, expires_at) VALUES (?, ?) ON CONFLICT(jti) DO NOTHING"
                )
                .bind(jti, expiresAt),
        ]);
        if (insert === undefined)
            throw new Error("D1 batch returned no result for the insert");
        return insert.meta.changes === 1;
    }
}

/** Clients tracked at once by one isolate's limiter. */
export const MAX_TRACKED_CLIENTS = 10_000;

/**
 * Failed-passcode limiter (contracts.md section 3, OAuth rule 7). Per
 * isolate: it slows guessing from one client without any storage binding.
 * WORKER_API_KEY is high-entropy, so this is defence in depth.
 */
export class PasscodeLimiter {
    private readonly failures = new Map<
        string,
        { count: number; resetAt: number }
    >();

    private readonly maxFailures: number;
    private readonly windowSeconds: number;
    private readonly now: () => number;

    constructor(
        maxFailures = 10,
        windowSeconds = 15 * 60,
        now: () => number = () => Math.floor(Date.now() / 1000)
    ) {
        this.maxFailures = maxFailures;
        this.windowSeconds = windowSeconds;
        this.now = now;
    }

    blocked(client: string): boolean {
        const entry = this.failures.get(client);
        if (entry === undefined) return false;
        if (entry.resetAt <= this.now()) {
            this.failures.delete(client);
            return false;
        }
        return entry.count >= this.maxFailures;
    }

    fail(client: string): void {
        const now = this.now();
        // Bound memory: drop the oldest entry (Map keeps insertion order).
        if (
            !this.failures.has(client) &&
            this.failures.size >= MAX_TRACKED_CLIENTS
        ) {
            const oldest = this.failures.keys().next().value;
            if (oldest !== undefined) this.failures.delete(oldest);
        }
        const entry = this.failures.get(client);
        if (entry === undefined || entry.resetAt <= now) {
            this.failures.set(client, {
                count: 1,
                resetAt: now + this.windowSeconds,
            });
        } else {
            entry.count++;
        }
    }
}
