/**
 * ResultByteStore client for the LXC storage service (services/wayback-store).
 * The Worker cannot write to a disk, so it streams bytes to the LXC, which
 * runs DiskResultByteStore semantics and answers with the location it wrote.
 *
 *   PUT    {base}/results/{requestId}/{ordinal}   body = bytes
 *          headers: Content-Type = payload.mediaType
 *          -> 201 { diskLocation, byteSize, sha256 }
 *   GET    {base}/results?location=<abs path>     -> 200 bytes | 404
 *   DELETE {base}/results?location=<abs path>     -> 204
 *
 * The client recomputes sha256 locally and refuses a mismatch, so a
 * truncated upload can never be recorded as complete.
 */

import * as z from "zod";
import type {
    ResultByteStore,
    ResultPayload,
} from "../../contracts/requests.ts";
import type { Fetcher } from "./types.ts";

const StaleResponse = z.object({
    locations: z.array(
        z
            .string()
            .trim()
            .regex(/^\/[^/]/)
    ),
    next: z.string().trim().nullable(),
});

const PutResponse = z.object({
    diskLocation: z
        .string()
        .trim()
        .regex(/^\/[^/]/),
    byteSize: z.int().nonnegative(),
    sha256: z
        .string()
        .trim()
        .regex(/^[0-9a-f]{64}$/),
});

/** Copy into a plain ArrayBuffer-backed view (fetch and subtle reject SharedArrayBuffer views). */
function plain(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", plain(bytes));
    return Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0")
    ).join("");
}

export interface HttpByteStoreOptions {
    baseUrl: string;
    fetcher?: Fetcher;
    token?: string;
    timeoutMs?: number;
}

export class HttpResultByteStore implements ResultByteStore {
    private readonly base: string;
    private readonly fetcher: Fetcher;
    private readonly token: string | undefined;
    private readonly timeoutMs: number;

    constructor(options: HttpByteStoreOptions) {
        this.base = options.baseUrl.replace(/\/+$/, "");
        this.fetcher = options.fetcher ?? {
            fetch: (i, init) => fetch(i, init),
        };
        this.token = options.token;
        this.timeoutMs = options.timeoutMs ?? 15_000;
    }

    private auth(): Record<string, string> {
        return this.token !== undefined && this.token !== ""
            ? { Authorization: `Bearer ${this.token}` }
            : {};
    }

    async put(
        requestId: string,
        ordinal: number,
        payload: ResultPayload
    ): Promise<{
        readonly diskLocation: string;
        readonly byteSize: number;
        readonly sha256: string;
    }> {
        const res = await this.fetcher.fetch(
            `${this.base}/results/${encodeURIComponent(requestId)}/${String(ordinal)}`,
            {
                method: "PUT",
                headers: { ...this.auth(), "Content-Type": payload.mediaType },
                body: plain(payload.body),
                signal: AbortSignal.timeout(this.timeoutMs),
            }
        );
        if (res.status !== 201 && res.status !== 200) {
            const text = await res.text().catch(() => "");
            throw new Error(
                `Byte store refused result: HTTP ${String(res.status)} ${text.slice(0, 200)}`
            );
        }
        const json: unknown = await res.json();
        const stored = PutResponse.parse(json);
        const expected = await sha256Hex(payload.body);
        if (
            stored.sha256 !== expected ||
            stored.byteSize !== payload.body.byteLength
        ) {
            throw new Error(
                `Byte store wrote ${String(stored.byteSize)} bytes (${stored.sha256}) but ${String(payload.body.byteLength)} (${expected}) were sent`
            );
        }
        return stored;
    }

    async get(diskLocation: string): Promise<Uint8Array | undefined> {
        const res = await this.fetcher.fetch(
            `${this.base}/results?location=${encodeURIComponent(diskLocation)}`,
            {
                headers: this.auth(),
                signal: AbortSignal.timeout(this.timeoutMs),
            }
        );
        if (res.status === 404) return undefined;
        if (!res.ok)
            throw new Error(
                `Byte store read failed: HTTP ${String(res.status)}`
            );
        return new Uint8Array(await res.arrayBuffer());
    }

    /** Unreferenced-file sweep support: files older than the cutoff, paged by path. */
    async listStale(
        olderThanHours: number,
        limit: number,
        after?: string
    ): Promise<{ locations: string[]; next: string | null }> {
        const q = new URLSearchParams({
            older_than_hours: String(olderThanHours),
            limit: String(limit),
        });
        if (after !== undefined) q.set("after", after);
        const res = await this.fetcher.fetch(
            `${this.base}/results/stale?${q.toString()}`,
            {
                headers: this.auth(),
                signal: AbortSignal.timeout(this.timeoutMs),
            }
        );
        if (!res.ok)
            throw new Error(
                `Byte store stale listing failed: HTTP ${String(res.status)}`
            );
        const json: unknown = await res.json();
        return StaleResponse.parse(json);
    }

    async delete(diskLocation: string): Promise<void> {
        const res = await this.fetcher.fetch(
            `${this.base}/results?location=${encodeURIComponent(diskLocation)}`,
            {
                method: "DELETE",
                headers: this.auth(),
                signal: AbortSignal.timeout(this.timeoutMs),
            }
        );
        if (!res.ok && res.status !== 404) {
            throw new Error(
                `Byte store delete failed: HTTP ${String(res.status)}`
            );
        }
    }
}
