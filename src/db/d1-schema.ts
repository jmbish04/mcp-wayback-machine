/**
 * D1 schema: short-lived coordination state only.
 *
 * D1 never holds result bytes, request history or credentials. Both tables
 * carry `expires_at` and are purged, so neither grows without bound.
 * Timestamps are unix seconds.
 *
 * Contract: docs/architecture/contracts.md, section 1.
 */

import { sql } from "drizzle-orm";
import {
    check,
    index,
    integer,
    sqliteTable,
    text,
    uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { CREDENTIAL_SOURCES, SAVE_JOB_STATES } from "../contracts/spn2.ts";

/** One asynchronous SavePageNow job. Backs SaveJobStore. */
export const saveJobs = sqliteTable(
    "save_jobs",
    {
        /** Our id, minted before SPN2 is called. */
        id: text("id").primaryKey(),
        /**
         * wayback.requests.id in Postgres. Another database, so no foreign key
         * is possible: write the request row first. NULL when logging is off.
         */
        requestId: text("request_id"),
        url: text("url").notNull(),
        /** JSON of SaveJobOptions. */
        options: text("options").notNull(),
        credentialSource: text("credential_source", {
            enum: CREDENTIAL_SOURCES,
        }).notNull(),
        state: text("state", { enum: SAVE_JOB_STATES }).notNull(),
        spn2JobId: text("spn2_job_id"),
        archivedUrl: text("archived_url"),
        snapshotTimestamp: text("snapshot_timestamp"),
        errorCode: text("error_code"),
        errorMessage: text("error_message"),
        attempts: integer("attempts").notNull().default(0),
        nextRunAt: integer("next_run_at").notNull(),
        /** Set while a drainer holds the job; a lapsed lease is reclaimable. */
        leaseUntil: integer("lease_until"),
        /** Optimistic-concurrency counter, bumped by every write. */
        version: integer("version").notNull().default(0),
        createdAt: integer("created_at").notNull(),
        updatedAt: integer("updated_at").notNull(),
        expiresAt: integer("expires_at").notNull(),
    },
    (t) => [
        index("save_jobs_due_idx").on(t.state, t.nextRunAt),
        index("save_jobs_expires_idx").on(t.expiresAt),
        uniqueIndex("save_jobs_spn2_job_id_uq").on(t.spn2JobId),
        check(
            "save_jobs_succeeded_has_url",
            sql`${t.state} <> 'succeeded' or ${t.archivedUrl} is not null`
        ),
        check(
            "save_jobs_error_iff_failed",
            sql`(${t.state} = 'failed') = (${t.errorCode} is not null)`
        ),
        check(
            "save_jobs_polling_has_spn2_id",
            sql`${t.state} <> 'polling' or ${t.spn2JobId} is not null`
        ),
    ]
);

/** Redeemed OAuth authorization codes. Backs CodeReplayGuard. */
export const oauthConsumedCodes = sqliteTable(
    "oauth_consumed_codes",
    {
        jti: text("jti").primaryKey(),
        expiresAt: integer("expires_at").notNull(),
    },
    (t) => [index("oauth_consumed_codes_expires_idx").on(t.expiresAt)]
);

export type SaveJobRow = typeof saveJobs.$inferSelect;
export type NewSaveJobRow = typeof saveJobs.$inferInsert;
