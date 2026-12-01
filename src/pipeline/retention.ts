/**
 * Retention and cleanup for the request log (contracts section 1, rules 2 and 5).
 *
 * purgeExpiredRequests: requests older than the retention window (365 days)
 * are removed in the only order the foreign key allows: AI file, raw file,
 * results row, then the request row. A file delete that fails leaves its row
 * in place, so the next run retries; a row is never removed while its file
 * may still exist.
 *
 * sweepUnreferencedFiles: files the storage LXC reports as older than 24 h
 * that no results row references (a crash or failed insert between "bytes
 * first" and "row second") are deleted.
 */

import { and, eq, inArray, lt, notExists, or } from "drizzle-orm";
import type { ResultByteStore } from "../contracts/requests.ts";
import type { AnyPgDb } from "../db/recorder.ts";
import { requests, results } from "../db/schema.ts";

export const RETENTION_DAYS = 365;

export interface StaleLister {
    /** Absolute locations of stored files older than the cutoff. */
    listStale(olderThanHours: number, limit: number): Promise<string[]>;
}

export async function purgeExpiredRequests(
    db: AnyPgDb,
    store: ResultByteStore,
    options: { now?: Date; retentionDays?: number; limit?: number } = {}
): Promise<{ results: number; requests: number; fileErrors: number }> {
    const now = options.now ?? new Date();
    const cutoff = new Date(
        now.getTime() - (options.retentionDays ?? RETENTION_DAYS) * 86_400_000
    );
    const limit = options.limit ?? 200;

    const old = await db
        .select({
            id: results.id,
            disk: results.diskLocation,
            ai: results.aiLocation,
        })
        .from(results)
        .innerJoin(requests, eq(results.requestId, requests.id))
        .where(lt(requests.ts, cutoff))
        .limit(limit);

    let removed = 0;
    let fileErrors = 0;
    for (const row of old) {
        try {
            if (row.ai !== null) await store.delete(row.ai);
            await store.delete(row.disk);
        } catch {
            fileErrors += 1;
            continue; // keep the row: it is the only record of where the file is
        }
        await db.delete(results).where(eq(results.id, row.id));
        removed += 1;
    }

    const gone = await db
        .delete(requests)
        .where(
            and(
                lt(requests.ts, cutoff),
                notExists(
                    db
                        .select({ one: results.id })
                        .from(results)
                        .where(eq(results.requestId, requests.id))
                )
            )
        )
        .returning({ id: requests.id });

    return { results: removed, requests: gone.length, fileErrors };
}

export async function sweepUnreferencedFiles(
    db: AnyPgDb,
    store: ResultByteStore & StaleLister,
    options: { olderThanHours?: number; limit?: number } = {}
): Promise<{ checked: number; deleted: number }> {
    const stale = await store.listStale(
        Math.max(24, options.olderThanHours ?? 24),
        options.limit ?? 500
    );
    if (stale.length === 0) return { checked: 0, deleted: 0 };
    const referenced = await db
        .select({ disk: results.diskLocation, ai: results.aiLocation })
        .from(results)
        .where(
            or(
                inArray(results.diskLocation, stale),
                inArray(results.aiLocation, stale)
            )
        );
    const keep = new Set<string>();
    for (const r of referenced) {
        keep.add(r.disk);
        if (r.ai !== null) keep.add(r.ai);
    }
    let deleted = 0;
    for (const loc of stale) {
        if (keep.has(loc)) continue;
        await store.delete(loc);
        deleted += 1;
    }
    return { checked: stale.length, deleted };
}
