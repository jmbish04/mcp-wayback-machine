/**
 * HTTP storage adapter shared by the Proxmox VPC cache LXC and the Rivet
 * OpenOrange Durable Object host. Both serve the same small protocol:
 *
 *   GET    {base}/cache/{key}   -> 200 CachedResponse JSON | 404
 *   PUT    {base}/cache/{key}   <- CachedResponse JSON     -> 204
 *   DELETE {base}/cache/{key}                              -> 204 | 404
 *   DELETE {base}/cache                                    -> 204
 *   GET    {base}/health                                   -> 200
 *
 * Keys are the SHA-256 hex digests CachingFetcher already produces, so they
 * are path-safe. Every request carries `Authorization: Bearer <token>` when a
 * token is configured (WORKER_API_KEY in production).
 *
 * Reads fail soft (a cache miss), matching the disk and Cache API backends:
 * an unreachable cache must never fail a tool call. Health does NOT fail soft;
 * it reports the outage so the health tool can change its verdict.
 */

import * as z from "zod";
import { CachedResponse } from "../cache.ts";

type CachedEntry = z.output<typeof CachedResponse>;
import type {
    Fetcher,
    StorageAdapter,
    StorageHealth,
    StorageKind,
} from "./types.ts";

export interface HttpStorageOptions {
    kind: Extract<StorageKind, "proxmox-vpc" | "openorange">;
    /** Base URL, e.g. "http://cache.lxc" for a binding or "http://192.168.1.x:8790". */
    baseUrl: string;
    /** Binding or fetch wrapper. Defaults to globalThis.fetch. */
    fetcher?: Fetcher;
    token?: string;
    /** Per-request timeout. Cache calls must be fast or they are worthless. */
    timeoutMs?: number;
}

const KEY_PATTERN = /^[a-f0-9]{16,128}$/;

export class HttpStorageAdapter implements StorageAdapter {
    readonly kind: HttpStorageOptions["kind"];
    private readonly base: string;
    private readonly fetcher: Fetcher;
    private readonly token: string | undefined;
    private readonly timeoutMs: number;

    constructor(options: HttpStorageOptions) {
        this.kind = options.kind;
        this.base = options.baseUrl.replace(/\/+$/, "");
        this.fetcher = options.fetcher ?? {
            fetch: (i, init) => fetch(i, init),
        };
        this.token = options.token;
        this.timeoutMs = options.timeoutMs ?? 3_000;
    }

    private async request(
        method: string,
        path: string,
        body?: string
    ): Promise<Response> {
        const headers: Record<string, string> = {};
        if (this.token !== undefined && this.token !== "") {
            headers.Authorization = `Bearer ${this.token}`;
        }
        if (body !== undefined) {
            headers["Content-Type"] = "application/json";
        }
        const init: RequestInit = {
            method,
            headers,
            signal: AbortSignal.timeout(this.timeoutMs),
        };
        if (body !== undefined) {
            init.body = body;
        }
        return this.fetcher.fetch(`${this.base}${path}`, init);
    }

    private static assertKey(key: string): void {
        if (!KEY_PATTERN.test(key)) {
            throw new Error(`Invalid cache key: ${key}`);
        }
    }

    async get(key: string): Promise<CachedEntry | undefined> {
        HttpStorageAdapter.assertKey(key);
        try {
            const res = await this.request("GET", `/cache/${key}`);
            if (res.status !== 200) {
                return undefined;
            }
            const parsed: unknown = await res.json();
            return CachedResponse.parse(parsed);
        } catch {
            return undefined;
        }
    }

    async set(key: string, entry: CachedEntry): Promise<void> {
        HttpStorageAdapter.assertKey(key);
        if (entry.expiry <= Date.now()) {
            return;
        }
        try {
            await this.request("PUT", `/cache/${key}`, JSON.stringify(entry));
        } catch {
            // Cache write failure is non-fatal, as with every other backend.
        }
    }

    async delete(key: string): Promise<void> {
        HttpStorageAdapter.assertKey(key);
        try {
            await this.request("DELETE", `/cache/${key}`);
        } catch {
            // Entry may not exist or the service may be down.
        }
    }

    async clear(): Promise<void> {
        const res = await this.request("DELETE", "/cache");
        if (!res.ok && res.status !== 404) {
            throw new Error(
                `${this.kind} cache clear failed: HTTP ${String(res.status)}`
            );
        }
    }

    async health(): Promise<StorageHealth> {
        const started = Date.now();
        try {
            const res = await this.request("GET", "/health");
            const latencyMs = Date.now() - started;
            return {
                kind: this.kind,
                ok: res.ok,
                latencyMs,
                detail: res.ok
                    ? `${this.base} answered in ${String(latencyMs)}ms`
                    : `${this.base}/health returned HTTP ${String(res.status)}`,
            };
        } catch (error) {
            return {
                kind: this.kind,
                ok: false,
                detail: `${this.base} unreachable: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }
}
