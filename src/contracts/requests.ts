/**
 * Request log contract (M6): the recorder used by tools and routes, and the
 * wire shapes behind the frontend's requests and results tabs.
 *
 * Contract: docs/architecture/contracts.md, section 1.
 */

import * as z from "zod";
import {
    AI_STATUSES,
    REQUEST_ORIGINS,
    REQUEST_STATUSES,
} from "../db/schema.ts";

export const RequestView = z.object({
    id: z.uuid(),
    origin: z.enum(REQUEST_ORIGINS),
    operation: z.string().trim(),
    searchTerm: z.string().trim().nullable(),
    status: z.enum(REQUEST_STATUSES),
    error: z.string().trim().nullable(),
    ts: z.iso.datetime(),
    completedAt: z.iso.datetime().nullable(),
});
export type RequestView = z.output<typeof RequestView>;

export const ResultView = z.object({
    id: z.uuid(),
    requestId: z.uuid(),
    ordinal: z.int().nonnegative(),
    sourceUrl: z.string().trim(),
    snapshotTimestamp: z.string().trim().nullable(),
    mediaType: z.string().trim(),
    byteSize: z.int().nonnegative(),
    sha256: z.string().trim(),
    diskLocation: z.string().trim(),
    aiStatus: z.enum(AI_STATUSES),
    aiLocation: z.string().trim().nullable(),
    aiMediaType: z.string().trim().nullable(),
    aiByteSize: z.int().nonnegative().nullable(),
    aiSha256: z.string().trim().nullable(),
    aiError: z.string().trim().nullable(),
    createdAt: z.iso.datetime(),
});
export type ResultView = z.output<typeof ResultView>;

/** Keyset pagination over (ts, id), newest first. */
export const ListRequestsQuery = z.object({
    origin: z.enum(REQUEST_ORIGINS).optional(),
    status: z.enum(REQUEST_STATUSES).optional(),
    searchTerm: z.string().trim().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    /** Opaque; from the previous page's nextCursor. */
    cursor: z.string().trim().min(1).optional(),
});
export type ListRequestsQuery = z.output<typeof ListRequestsQuery>;

export const RequestPage = z.object({
    requests: z.array(RequestView),
    /** NULL means this is the last page. */
    nextCursor: z.string().trim().nullable(),
});
export type RequestPage = z.output<typeof RequestPage>;

export const RequestResults = z.object({
    request: RequestView,
    results: z.array(ResultView),
});
export type RequestResults = z.output<typeof RequestResults>;

/** Bytes to keep. The store computes size and sha256 itself. */
export interface ResultPayload {
    readonly sourceUrl: string;
    readonly snapshotTimestamp: string | null;
    readonly mediaType: string;
    readonly body: Uint8Array;
}

/** Off-Cloudflare byte storage on the LXC filesystem. */
export interface ResultByteStore {
    /** Durable on return: temp file, fsync, rename. */
    put(
        requestId: string,
        ordinal: number,
        payload: ResultPayload
    ): Promise<{
        readonly diskLocation: string;
        readonly byteSize: number;
        readonly sha256: string;
    }>;
    get(diskLocation: string): Promise<Uint8Array | undefined>;
    delete(diskLocation: string): Promise<void>;
}

/** Writes one request row, then zero or more result rows. */
export interface RequestRecorder {
    /** Insert the pending row and return its id. Runs before the work. */
    begin(input: {
        readonly origin: (typeof REQUEST_ORIGINS)[number];
        readonly operation: string;
        readonly searchTerm: string | null;
    }): Promise<string>;
    /** Bytes first, row second, so a row always resolves to a file. */
    addResult(
        requestId: string,
        ordinal: number,
        payload: ResultPayload
    ): Promise<string>;
    succeed(requestId: string): Promise<void>;
    fail(requestId: string, error: string): Promise<void>;
}
