/**
 * Read side of the request log, behind GET /api/requests and
 * GET /api/requests/{id}/results (contracts section 2: A writes the query,
 * B mounts the route). Keyset paging over (ts, id) descending (rule 8).
 */

import { and, asc, desc, eq, lt, or, type SQL } from "drizzle-orm";
import type {
    ListRequestsQuery,
    RequestPage,
    RequestResults,
    RequestView,
    ResultView,
} from "../contracts/requests.ts";
import type { AnyPgDb } from "./recorder.ts";
import {
    requests,
    results,
    type RequestRow,
    type ResultRow,
} from "./schema.ts";

function encodeCursor(row: RequestRow): string {
    return Buffer.from(`${row.ts.toISOString()}|${row.id}`, "utf8").toString(
        "base64url"
    );
}

/** A malformed or forged cursor: the HTTP layer maps this to 400, not 500. */
export class InvalidCursorError extends Error {
    readonly status = 400;
    constructor() {
        super("Invalid cursor");
        this.name = "InvalidCursorError";
    }
}

function decodeCursor(cursor: string): { ts: Date; id: string } {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const [iso, id] = raw.split("|");
    const ts = new Date(iso ?? "");
    if (
        id === undefined ||
        !/^[0-9a-f-]{36}$/.test(id) ||
        Number.isNaN(ts.getTime())
    ) {
        throw new InvalidCursorError();
    }
    return { ts, id };
}

export function toRequestView(r: RequestRow): RequestView {
    return {
        id: r.id,
        origin: r.origin,
        operation: r.operation,
        searchTerm: r.searchTerm,
        status: r.status,
        error: r.error,
        ts: r.ts.toISOString(),
        completedAt: r.completedAt?.toISOString() ?? null,
    };
}

export function toResultView(r: ResultRow): ResultView {
    return {
        id: r.id,
        requestId: r.requestId,
        ordinal: r.ordinal,
        sourceUrl: r.sourceUrl,
        snapshotTimestamp: r.snapshotTimestamp,
        mediaType: r.mediaType,
        byteSize: r.byteSize,
        sha256: r.sha256,
        diskLocation: r.diskLocation,
        aiStatus: r.aiStatus,
        aiLocation: r.aiLocation,
        aiMediaType: r.aiMediaType,
        aiByteSize: r.aiByteSize,
        aiSha256: r.aiSha256,
        aiError: r.aiError,
        createdAt: r.createdAt.toISOString(),
    };
}

export async function listRequests(
    db: AnyPgDb,
    query: ListRequestsQuery
): Promise<RequestPage> {
    const filters: SQL[] = [];
    if (query.origin !== undefined)
        filters.push(eq(requests.origin, query.origin));
    if (query.status !== undefined)
        filters.push(eq(requests.status, query.status));
    if (query.searchTerm !== undefined)
        filters.push(eq(requests.searchTerm, query.searchTerm));
    if (query.cursor !== undefined) {
        const c = decodeCursor(query.cursor);
        const before = or(
            lt(requests.ts, c.ts),
            and(eq(requests.ts, c.ts), lt(requests.id, c.id))
        );
        if (before !== undefined) filters.push(before);
    }
    const rows = await db
        .select()
        .from(requests)
        .where(filters.length > 0 ? and(...filters) : undefined)
        .orderBy(desc(requests.ts), desc(requests.id))
        .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
        requests: page.map(toRequestView),
        nextCursor:
            rows.length > query.limit && last !== undefined
                ? encodeCursor(last)
                : null,
    };
}

/** Undefined when the request does not exist. */
export async function getRequestResults(
    db: AnyPgDb,
    requestId: string
): Promise<RequestResults | undefined> {
    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            requestId
        )
    )
        return undefined;
    const [request] = await db
        .select()
        .from(requests)
        .where(eq(requests.id, requestId))
        .limit(1);
    if (request === undefined) return undefined;
    const rows = await db
        .select()
        .from(results)
        .where(eq(results.requestId, requestId))
        .orderBy(asc(results.ordinal));
    return { request: toRequestView(request), results: rows.map(toResultView) };
}
