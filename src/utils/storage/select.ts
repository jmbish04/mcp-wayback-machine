/**
 * Pick the storage adapter for this runtime from configuration.
 *
 * STORAGE_BACKEND selects it explicitly. There is no silent fallback: if
 * "proxmox-vpc" is requested and neither a binding nor a URL is configured,
 * selection throws, because a missing backend read as "use the default"
 * is exactly how a cache quietly stops being the one you think it is.
 */

import type { CacheBackend } from "../cache.ts";
import { HttpStorageAdapter } from "./http-adapter.ts";
import {
    STORAGE_KINDS,
    type Fetcher,
    type StorageAdapter,
    type StorageHealth,
    type StorageKind,
} from "./types.ts";

export interface StorageEnv {
    STORAGE_BACKEND?: string;
    /** Worker binding to the Proxmox cache LXC (VPC service or core-bridge). */
    PROXMOX_VPC?: Fetcher;
    /** Base URL for the Proxmox cache LXC when no binding is used (Node, tests). */
    PROXMOX_CACHE_URL?: string;
    /** Worker binding to the Rivet OpenOrange DO host (Proxmox guest 164). */
    OPENORANGE?: Fetcher;
    OPENORANGE_URL?: string;
    /** Bearer for the LXC services. Resolved from the Secret Store by the caller. */
    STORAGE_TOKEN?: string;
}

export interface SelectStorageDeps {
    /** Factory for the runtime's default backend (Cache API in the Worker, disk in Node). */
    defaultBackend: () => CacheBackend;
    defaultKind: Extract<StorageKind, "cloudflare-cache" | "disk">;
}

/** Wrap a plain CacheBackend so it satisfies StorageAdapter. */
export function asStorageAdapter(
    backend: CacheBackend,
    kind: StorageKind
): StorageAdapter {
    return {
        kind,
        get: (k) => backend.get(k),
        set: (k, e) => backend.set(k, e),
        delete: (k) => backend.delete(k),
        clear: () => backend.clear(),
        health(): Promise<StorageHealth> {
            return Promise.resolve({
                kind,
                ok: true,
                detail: `${kind} is in-process; no remote probe needed`,
            });
        },
    };
}

const BINDING_BASE = "http://storage.internal";

export function selectStorage(
    env: StorageEnv,
    deps: SelectStorageDeps
): StorageAdapter {
    const requested = (env.STORAGE_BACKEND ?? "").trim();

    if (requested === "" || requested === deps.defaultKind) {
        return asStorageAdapter(deps.defaultBackend(), deps.defaultKind);
    }

    const token = env.STORAGE_TOKEN;

    if (requested === "proxmox-vpc") {
        if (env.PROXMOX_VPC !== undefined) {
            return new HttpStorageAdapter({
                kind: "proxmox-vpc",
                baseUrl: BINDING_BASE,
                fetcher: env.PROXMOX_VPC,
                ...(token !== undefined ? { token } : {}),
            });
        }
        if (
            env.PROXMOX_CACHE_URL !== undefined &&
            env.PROXMOX_CACHE_URL !== ""
        ) {
            return new HttpStorageAdapter({
                kind: "proxmox-vpc",
                baseUrl: env.PROXMOX_CACHE_URL,
                ...(token !== undefined ? { token } : {}),
            });
        }
        throw new Error(
            "STORAGE_BACKEND=proxmox-vpc but neither the PROXMOX_VPC binding nor PROXMOX_CACHE_URL is configured"
        );
    }

    if (requested === "openorange") {
        if (env.OPENORANGE !== undefined) {
            return new HttpStorageAdapter({
                kind: "openorange",
                baseUrl: BINDING_BASE,
                fetcher: env.OPENORANGE,
                ...(token !== undefined ? { token } : {}),
            });
        }
        if (env.OPENORANGE_URL !== undefined && env.OPENORANGE_URL !== "") {
            return new HttpStorageAdapter({
                kind: "openorange",
                baseUrl: env.OPENORANGE_URL,
                ...(token !== undefined ? { token } : {}),
            });
        }
        throw new Error(
            "STORAGE_BACKEND=openorange but neither the OPENORANGE binding nor OPENORANGE_URL is configured"
        );
    }

    throw new Error(
        `Unknown STORAGE_BACKEND "${requested}". Expected one of: ${STORAGE_KINDS.join(", ")}`
    );
}
