/**
 * D1-backed SaveJobStore over the architect's save_jobs table
 * (src/db/d1-schema.ts). Short-lived coordination state only: every row has
 * expires_at and purgeExpired() removes it.
 *
 * leaseDue is ONE statement (UPDATE ... WHERE id IN (SELECT ...) RETURNING),
 * so two drainers can never lease the same job: SQLite serialises writes and
 * the inner SELECT re-checks the lease inside the same statement.
 *
 * Typed against a minimal D1 surface so tests can run it on node:sqlite.
 */

import * as z from "zod";
import {
    canTransition,
    CREDENTIAL_SOURCES,
    SAVE_JOB_ERROR_CODES,
    SAVE_JOB_STATES,
    SaveJobOptions,
    type SaveJob,
    type SaveJobPatch,
    type SaveJobStore,
} from "../../contracts/spn2.ts";

export interface D1PreparedLike {
    bind(...values: unknown[]): D1PreparedLike;
    run(): Promise<{ meta: { changes: number } }>;
    all(): Promise<{ results: unknown[] }>;
    first(): Promise<unknown>;
}

export interface D1Like {
    prepare(sql: string): D1PreparedLike;
}

const NullableText = z.string().trim().nullable();

/** Validates a save_jobs row as D1 returns it. */
const Row = z.object({
    id: z.string().trim(),
    request_id: NullableText,
    url: z.string().trim(),
    options: z.string().trim(),
    credential_source: z.enum(CREDENTIAL_SOURCES),
    state: z.enum(SAVE_JOB_STATES),
    spn2_job_id: NullableText,
    archived_url: NullableText,
    snapshot_timestamp: NullableText,
    error_code: z.enum(SAVE_JOB_ERROR_CODES).nullable(),
    error_message: NullableText,
    attempts: z.coerce.number().int(),
    next_run_at: z.coerce.number().int(),
    lease_until: z.coerce.number().int().nullable(),
    version: z.coerce.number().int(),
    created_at: z.coerce.number().int(),
    updated_at: z.coerce.number().int(),
    expires_at: z.coerce.number().int(),
});

function toJob(raw: unknown): SaveJob {
    const r = Row.parse(raw);
    const options: unknown = JSON.parse(r.options);
    return {
        id: r.id,
        requestId: r.request_id,
        url: r.url,
        options: SaveJobOptions.parse(options),
        credentialSource: r.credential_source,
        state: r.state,
        spn2JobId: r.spn2_job_id,
        archivedUrl: r.archived_url,
        snapshotTimestamp: r.snapshot_timestamp,
        errorCode: r.error_code,
        errorMessage: r.error_message,
        attempts: r.attempts,
        nextRunAt: r.next_run_at,
        leaseUntil: r.lease_until,
        version: r.version,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        expiresAt: r.expires_at,
    };
}

const PATCH_COLUMNS: Record<keyof SaveJobPatch, string> = {
    state: "state",
    spn2JobId: "spn2_job_id",
    archivedUrl: "archived_url",
    snapshotTimestamp: "snapshot_timestamp",
    errorCode: "error_code",
    errorMessage: "error_message",
    attempts: "attempts",
    nextRunAt: "next_run_at",
    leaseUntil: "lease_until",
};

const PATCH_FIELDS: readonly (keyof SaveJobPatch)[] = [
    "state",
    "spn2JobId",
    "archivedUrl",
    "snapshotTimestamp",
    "errorCode",
    "errorMessage",
    "attempts",
    "nextRunAt",
    "leaseUntil",
];

export class D1SaveJobStore implements SaveJobStore {
    private readonly db: D1Like;

    constructor(db: D1Like) {
        this.db = db;
    }

    async create(job: SaveJob): Promise<void> {
        await this.db
            .prepare(
                `INSERT INTO save_jobs (id, request_id, url, options, credential_source, state,
                  spn2_job_id, archived_url, snapshot_timestamp, error_code, error_message,
                  attempts, next_run_at, lease_until, version, created_at, updated_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
                job.id,
                job.requestId,
                job.url,
                JSON.stringify(job.options),
                job.credentialSource,
                job.state,
                job.spn2JobId,
                job.archivedUrl,
                job.snapshotTimestamp,
                job.errorCode,
                job.errorMessage,
                job.attempts,
                job.nextRunAt,
                job.leaseUntil,
                job.version,
                job.createdAt,
                job.updatedAt,
                job.expiresAt
            )
            .run();
    }

    async get(id: string): Promise<SaveJob | undefined> {
        const row = await this.db
            .prepare(`SELECT * FROM save_jobs WHERE id = ?`)
            .bind(id)
            .first();
        return row === null ? undefined : toJob(row);
    }

    async leaseDue(
        now: number,
        limit: number,
        leaseSeconds: number
    ): Promise<readonly SaveJob[]> {
        const { results } = await this.db
            .prepare(
                `UPDATE save_jobs
                    SET lease_until = ?, version = version + 1, updated_at = ?
                  WHERE id IN (
                    SELECT id FROM save_jobs
                     WHERE state IN ('queued', 'submitting', 'polling')
                       AND credential_source <> 'caller'
                       AND next_run_at <= ?
                       AND (lease_until IS NULL OR lease_until <= ?)
                     ORDER BY next_run_at
                     LIMIT ?)
                 RETURNING *`
            )
            .bind(now + leaseSeconds, now, now, now, limit)
            .all();
        return results.map(toJob).sort((a, b) => a.nextRunAt - b.nextRunAt);
    }

    async update(
        id: string,
        expectedVersion: number,
        patch: SaveJobPatch,
        now: number
    ): Promise<boolean> {
        if (patch.state !== undefined) {
            const current = await this.get(id);
            if (current?.version !== expectedVersion) {
                return false;
            }
            // Self-moves are legal only where the table lists them (polling -> polling).
            if (!canTransition(current.state, patch.state)) {
                throw new Error(
                    `Illegal transition ${current.state} -> ${patch.state}`
                );
            }
        }
        const sets: string[] = [];
        const values: unknown[] = [];
        for (const key of PATCH_FIELDS) {
            if (key in patch) {
                sets.push(`${PATCH_COLUMNS[key]} = ?`);
                values.push(patch[key] ?? null);
            }
        }
        sets.push("version = version + 1", "updated_at = ?");
        values.push(now, id, expectedVersion);
        const res = await this.db
            .prepare(
                `UPDATE save_jobs SET ${sets.join(", ")} WHERE id = ? AND version = ?`
            )
            .bind(...values)
            .run();
        return res.meta.changes === 1;
    }

    async purgeExpired(now: number): Promise<number> {
        const res = await this.db
            .prepare(`DELETE FROM save_jobs WHERE expires_at <= ?`)
            .bind(now)
            .run();
        return res.meta.changes;
    }
}
