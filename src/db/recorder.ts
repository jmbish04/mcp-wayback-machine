/**
 * RequestRecorder over Postgres (contract: src/contracts/requests.ts, section 1).
 *
 * - begin() inserts the pending request row before any work.
 * - addResult() writes the bytes to the ResultByteStore FIRST, then the row,
 *   so a row always resolves to a file. A failed insert leaves an unreferenced
 *   file for the 24 h sweep; it is never deleted here.
 * - search_term never carries credentials: URL userinfo is stripped.
 *
 * SafeRecorder wraps any recorder so a logging failure never fails the
 * user's call (rule 3): it logs, marks itself degraded for /health, and
 * carries on.
 */

import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type {
    RequestRecorder,
    ResultByteStore,
    ResultPayload,
} from "../contracts/requests.ts";
import { REQUEST_ORIGINS, requests, results } from "./schema.ts";

type Origin = (typeof REQUEST_ORIGINS)[number];
// The recorder works over any Postgres driver drizzle supports (postgres-js, PGlite).
export type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

const MAX_ERROR_LENGTH = 2_000;
const MAX_SEARCH_TERM_LENGTH = 2_048;

/** URL or query, minus credentials, or null when blank (rule 4). */
export function sanitizeSearchTerm(
    term: string | null | undefined
): string | null {
    if (term === null || term === undefined) return null;
    let t = term.trim();
    if (t === "") return null;
    try {
        const u = new URL(t);
        if (u.username !== "" || u.password !== "") {
            u.username = "";
            u.password = "";
            t = u.toString();
        }
    } catch {
        // Not a URL; a free-text query is stored as given.
    }
    return t.slice(0, MAX_SEARCH_TERM_LENGTH);
}

export class PostgresRequestRecorder implements RequestRecorder {
    private readonly db: AnyPgDb;
    private readonly store: ResultByteStore;

    constructor(db: AnyPgDb, store: ResultByteStore) {
        this.db = db;
        this.store = store;
    }

    async begin(input: {
        readonly origin: Origin;
        readonly operation: string;
        readonly searchTerm: string | null;
    }): Promise<string> {
        const operation = input.operation.trim();
        if (operation === "") throw new Error("operation must not be blank");
        const [row] = await this.db
            .insert(requests)
            .values({
                origin: input.origin,
                operation,
                searchTerm: sanitizeSearchTerm(input.searchTerm),
            })
            .returning({ id: requests.id });
        if (row === undefined)
            throw new Error("request insert returned no row");
        return row.id;
    }

    async addResult(
        requestId: string,
        ordinal: number,
        payload: ResultPayload
    ): Promise<string> {
        // Bytes first. The store never overwrites (each put gets a unique file),
        // so a retry or a duplicate ordinal can never destroy a recorded file.
        const stored = await this.store.put(requestId, ordinal, payload);
        // Row second. On failure the file is left in place: the insert may have
        // committed before a timeout, and an unreferenced file is the 24 h
        // sweep's job (contracts section 1, rule 2), never this call's.
        const [row] = await this.db
            .insert(results)
            .values({
                requestId,
                ordinal,
                sourceUrl: payload.sourceUrl,
                snapshotTimestamp: payload.snapshotTimestamp,
                mediaType: payload.mediaType,
                byteSize: stored.byteSize,
                sha256: stored.sha256,
                diskLocation: stored.diskLocation,
            })
            .returning({ id: results.id });
        if (row === undefined) throw new Error("result insert returned no row");
        return row.id;
    }

    async succeed(requestId: string): Promise<void> {
        await this.db
            .update(requests)
            .set({ status: "succeeded", completedAt: new Date() })
            .where(
                and(eq(requests.id, requestId), eq(requests.status, "pending"))
            );
    }

    async fail(requestId: string, error: string): Promise<void> {
        const message =
            error.trim() === ""
                ? "unknown error"
                : error.slice(0, MAX_ERROR_LENGTH);
        await this.db
            .update(requests)
            .set({ status: "failed", error: message, completedAt: new Date() })
            .where(
                and(eq(requests.id, requestId), eq(requests.status, "pending"))
            );
    }
}

export interface RecorderHealth {
    ok: boolean;
    /** Failures since start; non-zero means degraded. */
    failures: number;
    lastFailureAt: string | null;
}

/**
 * Never throws. Returns null from begin() when logging is down, and every
 * later call with a null id is a no-op, so a tool runs exactly the same
 * whether logging works or not.
 */
export class SafeRecorder {
    private readonly inner: RequestRecorder;
    private failures = 0;
    private lastFailureAt: Date | null = null;
    private readonly log: (msg: string, err: unknown) => void;
    private readonly beginTimeoutMs: number;

    constructor(
        inner: RequestRecorder,
        log: (msg: string, err: unknown) => void = (m, e) => {
            console.error(m, e);
        },
        beginTimeoutMs = 1_500
    ) {
        this.inner = inner;
        this.log = log;
        this.beginTimeoutMs = beginTimeoutMs;
    }

    private note(what: string, error: unknown): void {
        this.failures += 1;
        this.lastFailureAt = new Date();
        this.log(`request log: ${what} failed`, error);
    }

    health(): RecorderHealth {
        return {
            ok: this.failures === 0,
            failures: this.failures,
            lastFailureAt: this.lastFailureAt?.toISOString() ?? null,
        };
    }

    async begin(input: {
        readonly origin: Origin;
        readonly operation: string;
        readonly searchTerm: string | null;
    }): Promise<string | null> {
        // begin() is the one write on the request path; a down database must
        // cost at most beginTimeoutMs, not a full connect timeout.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.inner.begin(input),
                new Promise<never>((_r, reject) => {
                    timer = setTimeout(() => {
                        reject(
                            new Error(
                                `begin exceeded ${String(this.beginTimeoutMs)}ms`
                            )
                        );
                    }, this.beginTimeoutMs);
                }),
            ]);
        } catch (error) {
            this.note("begin", error);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    async addResult(
        requestId: string | null,
        ordinal: number,
        payload: ResultPayload
    ): Promise<string | null> {
        if (requestId === null) return null;
        try {
            return await this.inner.addResult(requestId, ordinal, payload);
        } catch (error) {
            this.note("addResult", error);
            return null;
        }
    }

    async succeed(requestId: string | null): Promise<void> {
        if (requestId === null) return;
        try {
            await this.inner.succeed(requestId);
        } catch (error) {
            this.note("succeed", error);
        }
    }

    async fail(requestId: string | null, message: string): Promise<void> {
        if (requestId === null) return;
        try {
            await this.inner.fail(requestId, message);
        } catch (error) {
            this.note("fail", error);
        }
    }
}

/**
 * Run one call under the request log. The work's own result or exception is
 * returned or rethrown untouched; logging can only add rows, never change it.
 */
/** Hands work that may finish after the response (Worker ctx.waitUntil). */
export type Defer = (work: Promise<unknown>) => void;

export interface RecordCallOptions {
    /**
     * Where the post-work writes (result bytes, rows, close) run. With a
     * defer, the user's answer is returned before the LXC and Postgres are
     * touched; without one they are awaited (tests, CLI one-shots).
     */
    defer?: Defer;
    /** Told the request id (null when logging is down) before the work starts. */
    onBegin?: (requestId: string | null) => void;
}

/**
 * Run one call under the request log. The work's own result or exception is
 * returned or rethrown untouched; logging can only add rows, never change it,
 * and never fail it (contracts section 1, rule 3).
 */
export async function recordCall<T>(
    recorder: SafeRecorder | undefined,
    meta: { origin: Origin; operation: string; searchTerm: string | null },
    work: () => Promise<T>,
    collect: (value: T) => {
        ok: boolean;
        error?: string;
        results: ResultPayload[];
    },
    options: RecordCallOptions = {}
): Promise<T> {
    if (recorder === undefined) return work();
    const id = await recorder.begin(meta);
    options.onBegin?.(id);
    const finish = (tail: Promise<void>): Promise<void> => {
        if (options.defer !== undefined) {
            options.defer(tail);
            return Promise.resolve();
        }
        return tail;
    };
    let value: T;
    try {
        value = await work();
    } catch (error) {
        await finish(
            recorder.fail(
                id,
                error instanceof Error ? error.message : String(error)
            )
        );
        throw error;
    }
    await finish(
        (async () => {
            let outcome: ReturnType<typeof collect>;
            try {
                outcome = collect(value);
            } catch (error) {
                await recorder.fail(
                    id,
                    `result collection failed: ${error instanceof Error ? error.message : String(error)}`
                );
                return;
            }
            for (const [i, payload] of outcome.results.entries()) {
                await recorder.addResult(id, i, payload);
            }
            if (outcome.ok) {
                await recorder.succeed(id);
            } else {
                await recorder.fail(
                    id,
                    outcome.error ?? "tool reported failure"
                );
            }
        })()
    );
    return value;
}
