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

import {
    and,
    asc,
    eq,
    inArray,
    lt,
    notExists,
    notInArray,
    or,
} from "drizzle-orm";
import type { ResultByteStore } from "../contracts/requests.ts";
import type { AnyPgDb } from "../db/recorder.ts";
import { requests, results } from "../db/schema.ts";

export const RETENTION_DAYS = 365;

export interface StaleLister {
    /** Stored files older than the cutoff, in path order after `after`. */
    listStale(
        olderThanHours: number,
        limit: number,
        after?: string
    ): Promise<{ locations: string[]; next: string | null }>;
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

    let removed = 0;
    let fileErrors = 0;
    const failed: string[] = [];
    // Oldest first. A row whose file cannot be deleted is skipped for the
    // rest of this run, so it never blocks the rows behind it.
    while (removed + fileErrors < limit) {
        const batch = await db
            .select({
                id: results.id,
                disk: results.diskLocation,
                ai: results.aiLocation,
            })
            .from(results)
            .innerJoin(requests, eq(results.requestId, requests.id))
            .where(
                failed.length > 0
                    ? and(
                          lt(requests.ts, cutoff),
                          notInArray(results.id, failed)
                      )
                    : lt(requests.ts, cutoff)
            )
            .orderBy(asc(requests.ts), asc(results.id))
            .limit(Math.min(100, limit - removed - fileErrors));
        if (batch.length === 0) break;
        for (const row of batch) {
            try {
                if (row.ai !== null) await store.delete(row.ai);
                await store.delete(row.disk);
            } catch {
                fileErrors += 1;
                failed.push(row.id);
                continue; // keep the row: it is the only record of where the file is
            }
            await db.delete(results).where(eq(results.id, row.id));
            removed += 1;
        }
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
    options: {
        olderThanHours?: number;
        pageSize?: number;
        maxPages?: number;
        after?: string;
    } = {}
): Promise<{ checked: number; deleted: number; nextCursor: string | null }> {
    const hours = Math.max(24, options.olderThanHours ?? 24);
    const pageSize = options.pageSize ?? 500;
    let cursor: string | undefined = options.after;
    let checked = 0;
    let deleted = 0;
    // Page through every stale file so healthy old files can never hide an orphan.
    for (let page = 0; page < (options.maxPages ?? 50); page++) {
        const { locations, next } = await store.listStale(
            hours,
            pageSize,
            cursor
        );
        if (locations.length > 0) {
            const referenced = await db
                .select({ disk: results.diskLocation, ai: results.aiLocation })
                .from(results)
                .where(
                    or(
                        inArray(results.diskLocation, locations),
                        inArray(results.aiLocation, locations)
                    )
                );
            const keep = new Set<string>();
            for (const r of referenced) {
                keep.add(r.disk);
                if (r.ai !== null) keep.add(r.ai);
            }
            for (const loc of locations) {
                checked += 1;
                if (keep.has(loc)) continue;
                await store.delete(loc);
                deleted += 1;
            }
        }
        if (next === null) return { checked, deleted, nextCursor: null };
        cursor = next;
    }
    // Budget spent: pass nextCursor as `after` on the next run.
    return { checked, deleted, nextCursor: cursor ?? null };
}
