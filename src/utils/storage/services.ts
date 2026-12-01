/**
 * One wiring function for Core B's Worker (and the Node entry point):
 *
 *   const s = buildStorageServices(env, { defaultCache, defaultKind, waitUntil });
 *   createContext(... s.cache ...); createServer(ctx, s.server);
 *
 * Every feature is DECLARED, never inferred from what happens to be bound:
 *   STORAGE_BACKEND   cloudflare-cache (default) | disk | proxmox-vpc | openorange
 *   REQUEST_LOG       off (default) | postgres
 *   SAVE_JOBS         off (default, sync save_url) | d1 | memory
 * A declared feature whose binding is missing throws at startup, so a
 * misconfigured deploy fails loudly instead of silently logging nothing.
 */

import { sql } from "drizzle-orm";
import { connectDb, type DbHandle } from "../../db/client.ts";
import { SafeRecorder, PostgresRequestRecorder } from "../../db/recorder.ts";
import {
    HttpDoclingClient,
    type DoclingClient,
} from "../../pipeline/docling.ts";
import type {
    ArchiveCredentials,
    SaveJobService,
} from "../../contracts/spn2.ts";
import type { ResultByteStore } from "../../contracts/requests.ts";
import type { ComponentHealth, ServerServices } from "../../server-services.ts";
import type { CacheBackend } from "../cache.ts";
import { D1SaveJobStore, type D1Like } from "../jobs/d1-store.ts";
import { MemorySaveJobStore } from "../jobs/memory-store.ts";
import { DefaultSaveJobService } from "../jobs/service.ts";
import { HttpSpn2Client } from "../jobs/spn2-client.ts";
import { HttpResultByteStore } from "./http-byte-store.ts";
import { selectStorage, type StorageEnv } from "./select.ts";
import type { Fetcher, StorageAdapter } from "./types.ts";

export interface StorageServicesEnv extends StorageEnv {
    REQUEST_LOG?: string;
    SAVE_JOBS?: string;
    /** Hyperdrive binding for this project's own Postgres (never colby-maestro's). */
    HYPERDRIVE?: { connectionString: string };
    /** Node: direct connection string instead of Hyperdrive. */
    WAYBACK_DATABASE_URL?: string;
    /** Storage LXC service (byte store + docling): a binding or a URL. */
    STORE?: Fetcher;
    STORE_URL?: string;
    /** D1 for save_jobs. */
    DB?: D1Like;
    WAYBACK_ACCESS_KEY?: string;
    WAYBACK_SECRET_KEY?: string;
}

export interface BuildOptions {
    defaultCache: () => CacheBackend;
    defaultKind: "cloudflare-cache" | "disk";
    /** "worker" refuses SAVE_JOBS=memory (state does not survive the request). */
    runtime?: "worker" | "node";
    waitUntil?: (p: Promise<unknown>) => void;
    origin?: "api" | "mcp";
    /** Per-request IA keys from headers; makes saves "caller" jobs. */
    callerCredentials?: ArchiveCredentials;
}

export interface StorageServices {
    cache: StorageAdapter;
    byteStore?: ResultByteStore;
    recorder?: SafeRecorder;
    saveJobs?: SaveJobService;
    docling?: DoclingClient;
    db?: DbHandle;
    /** Pass straight to createServer(ctx, services.server). */
    server: ServerServices;
    health(): Promise<ComponentHealth[]>;
    close(): Promise<void>;
}

const STORE_BASE = "http://store.internal";

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_r, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`timed out after ${String(ms)}ms`));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function storeTarget(
    env: StorageServicesEnv
): { baseUrl: string; fetcher?: Fetcher } | undefined {
    if (env.STORE !== undefined)
        return { baseUrl: STORE_BASE, fetcher: env.STORE };
    if (env.STORE_URL !== undefined && env.STORE_URL !== "")
        return { baseUrl: env.STORE_URL };
    return undefined;
}

export function buildStorageServices(
    env: StorageServicesEnv,
    options: BuildOptions
): StorageServices {
    const cache = selectStorage(env, {
        defaultBackend: options.defaultCache,
        defaultKind: options.defaultKind,
    });
    const token = env.STORAGE_TOKEN;
    const target = storeTarget(env);
    const withToken = token !== undefined && token !== "" ? { token } : {};

    let byteStore: ResultByteStore | undefined;
    let recorder: SafeRecorder | undefined;
    let docling: DoclingClient | undefined;
    let db: DbHandle | undefined;

    const requestLog = (env.REQUEST_LOG ?? "off").trim();
    if (requestLog === "postgres") {
        if (target === undefined) {
            throw new Error(
                "REQUEST_LOG=postgres needs the storage LXC: bind STORE or set STORE_URL (result bytes never go to Cloudflare)"
            );
        }
        const conn =
            env.HYPERDRIVE?.connectionString ?? env.WAYBACK_DATABASE_URL;
        if (conn === undefined || conn === "") {
            throw new Error(
                "REQUEST_LOG=postgres needs this project's HYPERDRIVE binding or WAYBACK_DATABASE_URL"
            );
        }
        db = connectDb(conn, { max: env.HYPERDRIVE !== undefined ? 1 : 5 });
        byteStore = new HttpResultByteStore({ ...target, ...withToken });
        recorder = new SafeRecorder(
            new PostgresRequestRecorder(db.db, byteStore)
        );
        docling = new HttpDoclingClient({ ...target, ...withToken });
    } else if (requestLog !== "off") {
        throw new Error(
            `Unknown REQUEST_LOG "${requestLog}". Expected off or postgres`
        );
    }

    const workerCredentials: ArchiveCredentials | undefined =
        env.WAYBACK_ACCESS_KEY !== undefined &&
        env.WAYBACK_SECRET_KEY !== undefined
            ? {
                  accessKey: env.WAYBACK_ACCESS_KEY,
                  secretKey: env.WAYBACK_SECRET_KEY,
              }
            : undefined;

    let saveJobs: SaveJobService | undefined;
    const jobsMode = (env.SAVE_JOBS ?? "off").trim();
    if (jobsMode === "memory" && options.runtime === "worker") {
        // A Worker isolate does not outlive the request; memory jobs would vanish.
        throw new Error("SAVE_JOBS=memory is not allowed in a Worker; use d1");
    }
    if (jobsMode === "d1" || jobsMode === "memory") {
        if (jobsMode === "d1" && env.DB === undefined) {
            throw new Error("SAVE_JOBS=d1 needs the DB (D1) binding");
        }
        saveJobs = new DefaultSaveJobService({
            store:
                jobsMode === "d1" && env.DB !== undefined
                    ? new D1SaveJobStore(env.DB)
                    : new MemorySaveJobStore(),
            client: new HttpSpn2Client(),
            workerCredentials: () => Promise.resolve(workerCredentials),
        });
    } else if (jobsMode !== "off") {
        throw new Error(
            `Unknown SAVE_JOBS "${jobsMode}". Expected off, d1 or memory`
        );
    }

    const credentialSource =
        options.callerCredentials !== undefined
            ? "caller"
            : workerCredentials !== undefined
              ? "worker"
              : "anonymous";

    async function health(): Promise<ComponentHealth[]> {
        const out: ComponentHealth[] = [];
        if (cache.kind !== "cloudflare-cache" && cache.kind !== "disk") {
            const h = await cache.health();
            // A cache outage costs latency, not correctness.
            out.push({
                name: `cache:${cache.kind}`,
                state: h.ok ? "ok" : "down",
                severity: "degraded-only",
            });
        }
        if (db !== undefined) {
            // Probe the database itself: the recorder's counter is per request
            // and starts at zero, so on its own it can never report an outage.

            let ok = recorder?.health().ok ?? true;
            try {
                await withTimeout(db.db.execute(sql`select 1`), 2_000);
            } catch {
                ok = false;
            }
            out.push({
                name: "request-log",
                state: ok ? "ok" : "down",
                severity: "degraded-only",
            });
        }
        if (env.DB !== undefined && jobsMode === "d1") {
            let ok = true;
            try {
                await withTimeout(
                    env.DB.prepare("SELECT 1 FROM save_jobs LIMIT 1").all(),
                    2_000
                );
            } catch {
                ok = false;
            }
            out.push({
                name: "save-jobs",
                state: ok ? "ok" : "down",
                severity: "degraded-only",
            });
        }
        if (docling !== undefined) {
            const h = await docling.health();
            out.push({
                name: "storage-lxc",
                state: h.ok ? "ok" : "down",
                severity: "degraded-only",
            });
        }
        return out;
    }

    const server: ServerServices = {
        origin: options.origin ?? "mcp",
        credentialSource,
        health,
        ...(saveJobs !== undefined ? { saveJobs } : {}),
        ...(recorder !== undefined ? { recorder } : {}),
        ...(options.waitUntil !== undefined
            ? { defer: options.waitUntil }
            : {}),
        ...(options.callerCredentials !== undefined
            ? { callerCredentials: options.callerCredentials }
            : {}),
    };

    return {
        cache,
        server,
        health,
        ...(byteStore !== undefined ? { byteStore } : {}),
        ...(recorder !== undefined ? { recorder } : {}),
        ...(saveJobs !== undefined ? { saveJobs } : {}),
        ...(docling !== undefined ? { docling } : {}),
        ...(db !== undefined ? { db } : {}),
        close: async () => {
            if (db !== undefined) await db.close();
        },
    };
}
