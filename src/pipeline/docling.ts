/**
 * Docling AI-optimized copy (M7).
 *
 * Every stored result starts with ai_status = 'pending'. A sweep, run off the
 * request path (Worker cron or the LXC timer), hands each pending raw file to
 * the docling service on the storage LXC, which converts it to Markdown,
 * writes the copy beside the raw file, and answers with its location, size
 * and sha256. The sweep then records that as ai_location.
 *
 * - Never on a user's request path: a docling outage marks rows failed or
 *   leaves them pending; it never fails a tool call (contracts section 1, rule 3).
 * - Media types docling cannot read are marked 'skipped', not failed.
 * - Each row update is guarded by ai_status = 'pending', so two overlapping
 *   sweeps cannot overwrite each other; the loser's conversion is a no-op
 *   write of the same deterministic path.
 */

import { and, asc, eq } from "drizzle-orm";
import * as z from "zod";
import type { AnyPgDb } from "../db/recorder.ts";
import { results } from "../db/schema.ts";
import type { Fetcher } from "../utils/storage/types.ts";

/** What docling accepts. Everything else is 'skipped'. */
const DOCLING_TYPES = [
    /^text\/html\b/,
    /^application\/xhtml\+xml\b/,
    /^application\/pdf\b/,
    /^application\/vnd\.openxmlformats-officedocument\./,
    /^text\/markdown\b/,
    /^text\/csv\b/,
    /^image\/(png|jpeg|tiff|bmp|webp)\b/,
];

export function doclingSupports(mediaType: string): boolean {
    return DOCLING_TYPES.some((re) => re.test(mediaType.toLowerCase()));
}

export const DoclingOutput = z.object({
    aiLocation: z
        .string()
        .trim()
        .regex(/^\/[^/]/),
    aiMediaType: z.string().trim().min(1),
    aiByteSize: z.int().nonnegative(),
    aiSha256: z
        .string()
        .trim()
        .regex(/^[0-9a-f]{64}$/),
});
export type DoclingOutput = z.output<typeof DoclingOutput>;

/**
 * The service converted nothing because THIS FILE cannot be converted
 * (HTTP 422 conversion failed, 415 unsupported, 404 raw file missing).
 * Only this error marks a row failed.
 */
export class DoclingFileError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
        super(message);
        this.name = "DoclingFileError";
        this.status = status;
    }
}

/** HTTP statuses that are about the file, not the service. */
const FILE_STATUSES = new Set([404, 415, 422]);

export interface DoclingClient {
    convert(input: {
        diskLocation: string;
        mediaType: string;
        sourceUrl: string;
    }): Promise<DoclingOutput>;
    health(): Promise<{ ok: boolean; detail: string }>;
}

/** POST {base}/convert on the storage LXC (services/wayback-store). */
export class HttpDoclingClient implements DoclingClient {
    private readonly base: string;
    private readonly fetcher: Fetcher;
    private readonly token: string | undefined;
    private readonly timeoutMs: number;

    constructor(options: {
        baseUrl: string;
        fetcher?: Fetcher;
        token?: string;
        timeoutMs?: number;
    }) {
        this.base = options.baseUrl.replace(/\/+$/, "");
        this.fetcher = options.fetcher ?? {
            fetch: (i, init) => fetch(i, init),
        };
        this.token = options.token;
        // Docling on a large PDF is slow; this is a background sweep, not a request.
        this.timeoutMs = options.timeoutMs ?? 120_000;
    }

    private headers(): Record<string, string> {
        const h: Record<string, string> = {
            "Content-Type": "application/json",
        };
        if (this.token !== undefined && this.token !== "")
            h.Authorization = `Bearer ${this.token}`;
        return h;
    }

    async convert(input: {
        diskLocation: string;
        mediaType: string;
        sourceUrl: string;
    }): Promise<DoclingOutput> {
        const res = await this.fetcher.fetch(`${this.base}/convert`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify(input),
            signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            const message = `docling HTTP ${String(res.status)}: ${text.slice(0, 300)}`;
            // Anything else (401, 403, 429, 5xx) is the service, not the file.
            if (FILE_STATUSES.has(res.status))
                throw new DoclingFileError(message, res.status);
            throw new Error(message);
        }
        const json: unknown = await res.json();
        return DoclingOutput.parse(json);
    }

    async health(): Promise<{ ok: boolean; detail: string }> {
        try {
            const res = await this.fetcher.fetch(`${this.base}/health`, {
                headers: this.headers(),
                signal: AbortSignal.timeout(5_000),
            });
            return {
                ok: res.ok,
                detail: res.ok
                    ? "docling service healthy"
                    : `HTTP ${String(res.status)}`,
            };
        } catch (error) {
            return {
                ok: false,
                detail: `unreachable: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }
}

export interface SweepResult {
    picked: number;
    succeeded: number;
    failed: number;
    skipped: number;
    /** Rows another sweep finished first. */
    lost: number;
    /** Set when the service was unavailable; remaining rows stay pending. */
    stoppedEarly?: string;
}

const MAX_AI_ERROR = 2_000;

export async function processPendingAi(
    db: AnyPgDb,
    client: DoclingClient,
    options: { limit?: number } = {}
): Promise<SweepResult> {
    const pending = await db
        .select({
            id: results.id,
            diskLocation: results.diskLocation,
            mediaType: results.mediaType,
            sourceUrl: results.sourceUrl,
        })
        .from(results)
        .where(eq(results.aiStatus, "pending"))
        .orderBy(asc(results.createdAt))
        .limit(options.limit ?? 20);

    const out: SweepResult = {
        picked: pending.length,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        lost: 0,
    };
    const stillPending = (id: string) =>
        and(eq(results.id, id), eq(results.aiStatus, "pending"));

    for (const row of pending) {
        if (!doclingSupports(row.mediaType)) {
            const done = await db
                .update(results)
                .set({ aiStatus: "skipped" })
                .where(stillPending(row.id))
                .returning({ id: results.id });
            if (done.length === 1) out.skipped += 1;
            else out.lost += 1;
            continue;
        }
        let converted: DoclingOutput;
        try {
            converted = await client.convert(row);
        } catch (error) {
            if (!(error instanceof DoclingFileError)) {
                // Outage (network, timeout, auth, 5xx): leave this row and every
                // later one pending, and stop. The next sweep retries them.
                out.stoppedEarly = (
                    error instanceof Error ? error.message : String(error)
                ).slice(0, 300);
                break;
            }
            const message =
                error.message.slice(0, MAX_AI_ERROR) || "docling failed";
            const done = await db
                .update(results)
                .set({ aiStatus: "failed", aiError: message })
                .where(stillPending(row.id))
                .returning({ id: results.id });
            if (done.length === 1) out.failed += 1;
            else out.lost += 1;
            continue;
        }
        const done = await db
            .update(results)
            .set({ aiStatus: "succeeded", ...converted })
            .where(stillPending(row.id))
            .returning({ id: results.id });
        if (done.length === 1) out.succeeded += 1;
        else out.lost += 1;
    }
    return out;
}
