import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildStorageServices } from "../../src/utils/storage/services.ts";
import { HttpStorageAdapter } from "../../src/utils/storage/http-adapter.ts";
import { selectStorage } from "../../src/utils/storage/select.ts";
import { HttpResultByteStore } from "../../src/utils/storage/http-byte-store.ts";
import type { CacheBackend } from "../../src/utils/cache.ts";
import type { Fetcher } from "../../src/utils/storage/types.ts";

const memCache = (): CacheBackend => {
    const none = Promise.resolve(undefined);
    return {
        get: () => none,
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        clear: () => Promise.resolve(),
    };
};
const deps = {
    defaultCache: memCache,
    defaultKind: "cloudflare-cache" as const,
};
const sel = {
    defaultBackend: memCache,
    defaultKind: "cloudflare-cache" as const,
};
const KEY = "ab".repeat(32);
const entry = {
    status: 200,
    statusText: "OK",
    headers: {},
    body: "x",
    expiry: Date.now() + 60_000,
};

function recordingFetcher(
    handler: (req: Request) => Response | Promise<Response>
): { f: Fetcher; seen: Request[] } {
    const seen: Request[] = [];
    return {
        seen,
        f: {
            fetch: (input, init) => {
                const req =
                    input instanceof Request ? input : new Request(input, init);
                seen.push(req.clone());
                return Promise.resolve(handler(req));
            },
        },
    };
}

describe("selectStorage", () => {
    it("defaults to the runtime backend and never silently falls back", () => {
        assert.equal(selectStorage({}, sel).kind, "cloudflare-cache");
        assert.throws(
            () => selectStorage({ STORAGE_BACKEND: "proxmox-vpc" }, sel),
            /PROXMOX_VPC/
        );
        assert.throws(
            () => selectStorage({ STORAGE_BACKEND: "openorange" }, sel),
            /OPENORANGE/
        );
        assert.throws(
            () => selectStorage({ STORAGE_BACKEND: "kv" }, sel),
            /Unknown STORAGE_BACKEND/
        );
        assert.equal(
            selectStorage(
                {
                    STORAGE_BACKEND: "proxmox-vpc",
                    PROXMOX_CACHE_URL: "http://10.0.0.1:8790",
                },
                sel
            ).kind,
            "proxmox-vpc"
        );
    });
});

describe("HttpStorageAdapter", () => {
    it("speaks the cache protocol with a bearer token through a binding", async () => {
        const { f, seen } = recordingFetcher((req) =>
            req.method === "GET"
                ? new Response(JSON.stringify(entry))
                : new Response(null, { status: 204 })
        );
        const a = selectStorage(
            {
                STORAGE_BACKEND: "proxmox-vpc",
                PROXMOX_VPC: f,
                STORAGE_TOKEN: "tok",
            },
            sel
        );
        await a.set(KEY, entry);
        assert.deepEqual((await a.get(KEY))?.body, "x");
        const [put] = seen;
        assert.ok(put);
        assert.equal(put.method, "PUT");
        assert.match(put.url, new RegExp(`/cache/${KEY}$`));
        assert.equal(put.headers.get("authorization"), "Bearer tok");
    });

    it("a down cache is a miss for reads, but health reports it down", async () => {
        const f: Fetcher = {
            fetch: () => Promise.reject(new Error("ECONNREFUSED")),
        };
        const a = new HttpStorageAdapter({
            kind: "openorange",
            baseUrl: "http://x",
            fetcher: f,
        });
        assert.equal(await a.get(KEY), undefined);
        await a.set(KEY, entry); // no throw
        const h = await a.health();
        assert.equal(h.ok, false);
    });

    it("refuses non-hex keys (no path tricks)", async () => {
        const a = new HttpStorageAdapter({
            kind: "openorange",
            baseUrl: "http://x",
        });
        await assert.rejects(a.get("../etc"), /Invalid cache key/);
    });
});

describe("HttpResultByteStore", () => {
    it("refuses a store response whose sha256 does not match what was sent", async () => {
        const { f } = recordingFetcher(
            () =>
                new Response(
                    JSON.stringify({
                        diskLocation: "/srv/x/0-a.bin",
                        byteSize: 3,
                        sha256: "0".repeat(64),
                    }),
                    { status: 201 }
                )
        );
        const s = new HttpResultByteStore({ baseUrl: "http://s", fetcher: f });
        await assert.rejects(
            s.put("12345678-1234-4123-8123-123456789abc", 0, {
                sourceUrl: "u",
                snapshotTimestamp: null,
                mediaType: "text/html",
                body: new TextEncoder().encode("abc"),
            }),
            /were sent/
        );
    });
});

describe("buildStorageServices", () => {
    it("everything off by default: no recorder, no jobs, sync saves", () => {
        const s = buildStorageServices({}, deps);
        assert.equal(s.recorder, undefined);
        assert.equal(s.saveJobs, undefined);
        assert.equal(s.server.saveJobs, undefined);
    });

    it("declared features with missing bindings fail at startup", () => {
        assert.throws(
            () => buildStorageServices({ REQUEST_LOG: "postgres" }, deps),
            /storage LXC/
        );
        assert.throws(
            () =>
                buildStorageServices(
                    { REQUEST_LOG: "postgres", STORE_URL: "http://s" },
                    deps
                ),
            /HYPERDRIVE/
        );
        assert.throws(
            () => buildStorageServices({ SAVE_JOBS: "d1" }, deps),
            /D1/
        );
        assert.throws(
            () => buildStorageServices({ REQUEST_LOG: "yes" }, deps),
            /Unknown REQUEST_LOG/
        );
    });

    it("refuses colby-maestro's production Hyperdrive", () => {
        assert.throws(
            () =>
                buildStorageServices(
                    {
                        REQUEST_LOG: "postgres",
                        STORE_URL: "http://s",
                        HYPERDRIVE: {
                            connectionString:
                                "postgres://x@76037228db004897addf4c150279dc37.hyperdrive.local/db",
                        },
                    },
                    deps
                ),
            /colby-maestro/
        );
    });

    it("credential source: caller beats worker beats anonymous", () => {
        assert.equal(
            buildStorageServices({ SAVE_JOBS: "memory" }, deps).server
                .credentialSource,
            "anonymous"
        );
        assert.equal(
            buildStorageServices(
                {
                    SAVE_JOBS: "memory",
                    WAYBACK_ACCESS_KEY: "a",
                    WAYBACK_SECRET_KEY: "s",
                },
                deps
            ).server.credentialSource,
            "worker"
        );
        assert.equal(
            buildStorageServices(
                {
                    SAVE_JOBS: "memory",
                    WAYBACK_ACCESS_KEY: "a",
                    WAYBACK_SECRET_KEY: "s",
                },
                {
                    ...deps,
                    callerCredentials: { accessKey: "c", secretKey: "d" },
                }
            ).server.credentialSource,
            "caller"
        );
    });

    it("refuses SAVE_JOBS=memory in a Worker", () => {
        assert.throws(
            () =>
                buildStorageServices(
                    { SAVE_JOBS: "memory" },
                    { ...deps, runtime: "worker" }
                ),
            /not allowed in a Worker/
        );
    });

    it("health probes D1 and Postgres for real, so an outage changes the verdict", async () => {
        const brokenD1 = {
            prepare: () => ({
                bind: () => {
                    throw new Error("x");
                },
                run: () => Promise.reject(new Error("d1 down")),
                all: () => Promise.reject(new Error("d1 down")),
                first: () => Promise.reject(new Error("d1 down")),
            }),
        };
        const okStore: Fetcher = {
            fetch: () => Promise.resolve(new Response("{}", { status: 200 })),
        };
        const s = buildStorageServices(
            {
                SAVE_JOBS: "d1",
                DB: brokenD1,
                REQUEST_LOG: "postgres",
                STORE: okStore,
                WAYBACK_DATABASE_URL: "postgres://u:p@127.0.0.1:1/none",
            },
            deps
        );
        try {
            const h = await s.health();
            const byName = new Map(h.map((c) => [c.name, c.state]));
            assert.equal(byName.get("save-jobs"), "down");
            assert.equal(byName.get("request-log"), "down");
            assert.equal(byName.get("storage-lxc"), "ok");
        } finally {
            await s.close();
        }
    });

    it("health reports a down LXC cache without failing the verdict's critical path", async () => {
        const f: Fetcher = { fetch: () => Promise.reject(new Error("down")) };
        const s = buildStorageServices(
            { STORAGE_BACKEND: "proxmox-vpc", PROXMOX_VPC: f },
            deps
        );
        assert.deepEqual(await s.health(), [
            {
                name: "cache:proxmox-vpc",
                state: "down",
                severity: "degraded-only",
            },
        ]);
    });
});
