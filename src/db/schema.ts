/**
 * Postgres schema for request and result logging (M6, M7).
 *
 * Lives in its own `wayback` Postgres schema on the shared server, reached
 * through a Hyperdrive config dedicated to this project.
 *
 * Result bytes are never stored here, nor on any Cloudflare product. A row
 * stores where the bytes are on the LXC disk, how many, and their sha256.
 *
 * Timestamps are precision 3: a cursor carries a JS Date, which has
 * milliseconds only, so a microsecond column would make paging skip rows.
 *
 * Contract: docs/architecture/contracts.md, section 1.
 */

import { sql } from "drizzle-orm";
import {
    bigint,
    check,
    index,
    integer,
    pgSchema,
    text,
    timestamp,
    unique,
    uuid,
} from "drizzle-orm/pg-core";

export const REQUEST_ORIGINS = ["api", "mcp"] as const;
export const REQUEST_STATUSES = ["pending", "succeeded", "failed"] as const;
export const AI_STATUSES = [
    "pending",
    "succeeded",
    "failed",
    "skipped",
] as const;

export const wayback = pgSchema("wayback");

export const requestOrigin = wayback.enum("request_origin", REQUEST_ORIGINS);
export const requestStatus = wayback.enum("request_status", REQUEST_STATUSES);
export const aiStatus = wayback.enum("ai_status", AI_STATUSES);

/** One row per API or MCP call, written before the call does any work. */
export const requests = wayback.table(
    "requests",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        origin: requestOrigin("origin").notNull(),
        /** MCP tool name or OpenAPI operationId. */
        operation: text("operation").notNull(),
        /** URL or query the caller asked about. NULL when there is none. */
        searchTerm: text("search_term"),
        status: requestStatus("status").notNull().default("pending"),
        error: text("error"),
        ts: timestamp("ts", { withTimezone: true, precision: 3 })
            .notNull()
            .defaultNow(),
        completedAt: timestamp("completed_at", {
            withTimezone: true,
            precision: 3,
        }),
    },
    (t) => [
        // Plain ascending: ORDER BY ts DESC, id DESC is a backward scan. Drizzle's
        // .desc() emits NULLS LAST, which does not match that ORDER BY.
        index("requests_ts_idx").on(t.ts, t.id),
        index("requests_origin_ts_idx").on(t.origin, t.ts, t.id),
        index("requests_search_term_ts_idx").on(t.searchTerm, t.ts, t.id),
        check("requests_operation_not_blank", sql`btrim(${t.operation}) <> ''`),
        check(
            "requests_search_term_not_blank",
            sql`${t.searchTerm} is null or btrim(${t.searchTerm}) <> ''`
        ),
        check(
            "requests_error_iff_failed",
            sql`(${t.status} = 'failed') = (${t.error} is not null)`
        ),
        check(
            "requests_completed_iff_terminal",
            sql`(${t.status} <> 'pending') = (${t.completedAt} is not null)`
        ),
    ]
);

/**
 * One row per collected result.
 *
 * ON DELETE RESTRICT is deliberate: a cascade would drop the only record of
 * where the bytes live and orphan the files. Purge files, then results, then
 * the request.
 */
export const results = wayback.table(
    "results",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        requestId: uuid("request_id")
            .notNull()
            .references(() => requests.id, {
                onDelete: "restrict",
                onUpdate: "restrict",
            }),
        /** Zero-based position within the request. */
        ordinal: integer("ordinal").notNull(),
        sourceUrl: text("source_url").notNull(),
        /** Wayback capture time (YYYYMMDDhhmmss). NULL for a non-snapshot. */
        snapshotTimestamp: text("snapshot_timestamp"),
        mediaType: text("media_type").notNull(),
        byteSize: bigint("byte_size", { mode: "number" }).notNull(),
        sha256: text("sha256").notNull(),
        /** Absolute path of the raw copy on the storage LXC. */
        diskLocation: text("disk_location").notNull(),

        /** Docling copy (M7). Only `succeeded` carries a location. */
        aiStatus: aiStatus("ai_status").notNull().default("pending"),
        aiLocation: text("ai_location"),
        aiMediaType: text("ai_media_type"),
        aiByteSize: bigint("ai_byte_size", { mode: "number" }),
        aiSha256: text("ai_sha256"),
        aiError: text("ai_error"),

        createdAt: timestamp("created_at", { withTimezone: true, precision: 3 })
            .notNull()
            .defaultNow(),
    },
    (t) => [
        // Also serves every lookup by request_id.
        unique("results_request_ordinal_uq").on(t.requestId, t.ordinal),
        unique("results_disk_location_uq").on(t.diskLocation),
        unique("results_ai_location_uq").on(t.aiLocation),
        // Docling worker queue.
        index("results_ai_pending_idx")
            .on(t.createdAt)
            .where(sql`${t.aiStatus} = 'pending'`),
        check("results_ordinal_nonnegative", sql`${t.ordinal} >= 0`),
        check("results_byte_size_nonnegative", sql`${t.byteSize} >= 0`),
        check("results_sha256_hex", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
        check(
            "results_snapshot_timestamp_format",
            sql`${t.snapshotTimestamp} is null or ${t.snapshotTimestamp} ~ '^[0-9]{14}$'`
        ),
        check(
            "results_disk_location_absolute",
            sql`${t.diskLocation} ~ '^/[^/]' and ${t.diskLocation} !~ '(^|/)[.][.](/|$)'`
        ),
        check(
            "results_ai_location_absolute",
            sql`${t.aiLocation} is null or (${t.aiLocation} ~ '^/[^/]' and ${t.aiLocation} !~ '(^|/)[.][.](/|$)')`
        ),
        check(
            "results_ai_copy_complete",
            sql`(${t.aiStatus} = 'succeeded') = (${t.aiLocation} is not null) and (${t.aiStatus} = 'succeeded') = (${t.aiMediaType} is not null) and (${t.aiStatus} = 'succeeded') = (${t.aiByteSize} is not null) and (${t.aiStatus} = 'succeeded') = (${t.aiSha256} is not null)`
        ),
        check(
            "results_ai_error_iff_failed",
            sql`(${t.aiStatus} = 'failed') = (${t.aiError} is not null)`
        ),
        check(
            "results_ai_sha256_hex",
            sql`${t.aiSha256} is null or ${t.aiSha256} ~ '^[0-9a-f]{64}$'`
        ),
        check(
            "results_ai_byte_size_nonnegative",
            sql`${t.aiByteSize} is null or ${t.aiByteSize} >= 0`
        ),
    ]
);

export type RequestRow = typeof requests.$inferSelect;
export type NewRequestRow = typeof requests.$inferInsert;
export type ResultRow = typeof results.$inferSelect;
export type NewResultRow = typeof results.$inferInsert;
