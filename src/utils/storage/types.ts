/**
 * Storage adapter contract for the dual-mode cache layer.
 *
 * A StorageAdapter is a CacheBackend (the persistent half of CachingFetcher)
 * that also says which backend it is and can report its own health. Three
 * implementations exist:
 *
 * - "cloudflare-cache": the Workers Cache API (default in the Worker).
 * - "proxmox-vpc": an HTTP cache service on a Proxmox LXC, reached through a
 *   Worker binding (env.PROXMOX_VPC) or a plain URL from Node.
 * - "openorange": the Rivet OpenOrange Durable Object host (Proxmox guest 164),
 *   which speaks the same HTTP protocol.
 *
 * This is a CACHE only. Request logs and result bytes never go through it;
 * those live in Postgres and on LXC disk (see src/db/recorder.ts).
 */

import type { CacheBackend } from "../cache.ts";

export const STORAGE_KINDS = [
    "cloudflare-cache",
    "proxmox-vpc",
    "openorange",
    "disk",
] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

export interface StorageHealth {
    kind: StorageKind;
    ok: boolean;
    /** Round-trip latency of the probe, when one was made. */
    latencyMs?: number;
    detail: string;
}

export interface StorageAdapter extends CacheBackend {
    readonly kind: StorageKind;
    health(): Promise<StorageHealth>;
}

/**
 * Anything that can answer a Request: a Worker service binding, a VPC
 * binding, or globalThis.fetch bound to a base URL.
 */
export interface Fetcher {
    fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}
