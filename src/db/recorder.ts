/**
 * RequestRecorder over Postgres (contract: src/contracts/requests.ts, section 1).
 *
 * - begin() inserts the pending request row before any work.
 * - addResult() writes the bytes to the ResultByteStore FIRST, then the row,
 *   so a row always resolves to a file. If the row insert fails the file is
 *   removed; a crash in between leaves an unreferenced file for the sweep.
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
        const stored = await this.store.put(requestId, ordinal, payload);
        try {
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
            if (row === undefined)
                throw new Error("result insert returned no row");
            return row.id;
        } catch (error) {
            await this.store.delete(stored.diskLocation).catch(() => undefined);
            throw error;
        }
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

    constructor(
        inner: RequestRecorder,
        log: (msg: string, err: unknown) => void = (m, e) => {
            console.error(m, e);
        }
    ) {
        this.inner = inner;
        this.log = log;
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
        try {
            return await this.inner.begin(input);
        } catch (error) {
            this.note("begin", error);
            return null;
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
export async function recordCall<T>(
    recorder: SafeRecorder | undefined,
    meta: { origin: Origin; operation: string; searchTerm: string | null },
    work: () => Promise<T>,
    collect: (value: T) => {
        ok: boolean;
        error?: string;
        results: ResultPayload[];
    }
): Promise<T> {
    if (recorder === undefined) return work();
    const id = await recorder.begin(meta);
    let value: T;
    try {
        value = await work();
    } catch (error) {
        await recorder.fail(
            id,
            error instanceof Error ? error.message : String(error)
        );
        throw error;
    }
    const outcome = collect(value);
    for (const [i, payload] of outcome.results.entries()) {
        await recorder.addResult(id, i, payload);
    }
    if (outcome.ok) {
        await recorder.succeed(id);
    } else {
        await recorder.fail(id, outcome.error ?? "tool reported failure");
    }
    return value;
}
