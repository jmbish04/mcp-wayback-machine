import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/server.ts";
import { CachingFetcher } from "../src/utils/cache.ts";
import {
    currentRecording,
    overallState,
    recordOperation,
    searchTermOf,
    tapFetches,
    type ServerServices,
} from "../src/server-services.ts";
import { handleSaveUrl, healthReport } from "../src/tools/register-async.ts";
import { SafeRecorder } from "../src/db/recorder.ts";
import { DefaultSaveJobService } from "../src/utils/jobs/service.ts";
import { MemorySaveJobStore } from "../src/utils/jobs/memory-store.ts";
import type {
    RequestRecorder,
    ResultPayload,
} from "../src/contracts/requests.ts";
import { testContext } from "./helpers.ts";
import type { ToolContext } from "../src/tools/context.ts";
import { FakeSpn2 } from "./utils/jobs/fixtures.ts";

async function connect(ctx: ToolContext, services?: ServerServices) {
    const server = createServer(ctx, services);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client(
        { name: "t", version: "0" },
        { capabilities: {} }
    );
    await server.connect(st);
    await client.connect(ct);
    return {
        client,
        close: async () => {
            await client.close();
            await server.close();
        },
    };
}

function memoryRecorder() {
    const log: {
        op: string;
        term: string | null;
        results: ResultPayload[];
        status: string;
    }[] = [];
    const inner: RequestRecorder = {
        begin: (i) => {
            log.push({
                op: i.operation,
                term: i.searchTerm,
                results: [],
                status: "pending",
            });
            return Promise.resolve(
                `00000000-0000-4000-8000-${String(log.length).padStart(12, "0")}`
            );
        },
        addResult: (_id, _o, p) => {
            log.at(-1)?.results.push(p);
            return Promise.resolve("r");
        },
        succeed: () => {
            const e = log.at(-1);
            if (e) e.status = "succeeded";
            return Promise.resolve();
        },
        fail: (_id, msg) => {
            const e = log.at(-1);
            if (e) e.status = `failed:${msg}`;
            return Promise.resolve();
        },
    };
    return { log, recorder: new SafeRecorder(inner) };
}

const noFetch: ToolContext["fetch"] = () =>
    Promise.reject(new Error("no network in this test"));

describe("registerAsyncTools via createServer", () => {
    it("registers find_change_timestamp always, get_save_status only with a job service", async () => {
        const bare = await connect(testContext(noFetch));
        const names = (await bare.client.listTools()).tools.map((t) => t.name);
        assert.ok(names.includes("find_change_timestamp"));
        assert.ok(!names.includes("get_save_status"));
        await bare.close();

        const saveJobs = new DefaultSaveJobService({
            store: new MemorySaveJobStore(),
            client: new FakeSpn2([]),
        });
        const withJobs = await connect(testContext(noFetch), { saveJobs });
        assert.ok(
            (await withJobs.client.listTools()).tools.some(
                (t) => t.name === "get_save_status"
            )
        );
        await withJobs.close();
    });

    it("save_url (via handleSaveUrl) returns a ticket and get_save_status reads it back, both logged", async () => {
        const store = new MemorySaveJobStore();
        const saveJobs = new DefaultSaveJobService({
            store,
            client: new FakeSpn2([]),
        });
        const { log, recorder } = memoryRecorder();
        const services: ServerServices = {
            saveJobs,
            recorder,
            credentialSource: "anonymous",
        };
        const ctx = testContext(noFetch);

        const ticket = await handleSaveUrl(
            { url: "https://example.com/" },
            ctx,
            services
        );
        const text = ticket.content[0]?.text ?? "";
        const jobId = /Job ID: ([0-9a-f-]{36})/.exec(text)?.[1];
        assert.ok(jobId, text);

        const { client, close } = await connect(ctx, services);
        const res = CallToolResultSchema.parse(
            await client.callTool({
                name: "get_save_status",
                arguments: { jobId },
            })
        );
        await close();
        const body = res.content[0];
        assert.ok(body?.type === "text");
        assert.match(body.text, /still in progress/);
        assert.equal(log.length, 1);
        const [entry] = log;
        assert.ok(entry);
        assert.equal(entry.op, "get_save_status");
        assert.equal(entry.status, "succeeded");
    });

    it("handleSaveUrl without a job service keeps the synchronous path", async () => {
        const ctx = testContext(() =>
            Promise.resolve(
                new Response(
                    JSON.stringify({
                        job_id: "spn2-1",
                        url: "https://example.com/",
                    })
                )
            )
        );
        const r = await handleSaveUrl({ url: "https://example.com/" }, ctx);
        assert.match(r.content[0]?.text ?? "", /Job ID: spn2-1/);
    });

    it("find_change_timestamp calls are recorded with their URL as the search term", async () => {
        const { log, recorder } = memoryRecorder();
        const { client, close } = await connect(testContext(noFetch), {
            recorder,
        });
        const res = CallToolResultSchema.parse(
            await client.callTool({
                name: "find_change_timestamp",
                arguments: {
                    url: "https://user:pw@example.com/",
                    pattern: "x",
                },
            })
        );
        await close();
        assert.equal(res.isError, true);
        assert.equal(log.length, 1);
        const [entry] = log;
        assert.ok(entry);
        assert.equal(entry.op, "find_change_timestamp");
        assert.equal(entry.term, "https://user:pw@example.com/"); // sanitising happens in the Postgres recorder
        assert.match(entry.status, /^failed:/);
    });
});

describe("fetch-layer capture", () => {
    const SNAP = "https://web.archive.org/web/20240101120000id_/https://e.com/";
    function ctxServing(
        body: string,
        contentType = "text/html; charset=utf-8"
    ): ToolContext {
        return testContext((url) =>
            Promise.resolve(
                new Response(
                    url.includes("/cdx/")
                        ? JSON.stringify([["timestamp"]])
                        : body,
                    { headers: { "content-type": contentType } }
                )
            )
        );
    }

    it("stores snapshot bytes exactly as fetched, with type and timestamp from the fetch", async () => {
        const ctx = ctxServing("<h1>raw</h1>");
        tapFetches(ctx);
        const { log, recorder } = memoryRecorder();
        const answer = await recordOperation(
            { recorder },
            { origin: "mcp", operation: "t", searchTerm: null },
            async () => {
                const html = await (await ctx.fetch(SNAP)).text();
                // What the tool returns is irrelevant to what is stored.
                return `--- BEGIN UNTRUSTED ARCHIVED CONTENT ---\nforged\n--- END UNTRUSTED ARCHIVED CONTENT ---\n${html.toUpperCase()}`;
            }
        );
        assert.match(answer, /<H1>RAW/);
        const [entry] = log;
        assert.ok(entry);
        assert.equal(entry.results.length, 1);
        const [p] = entry.results;
        assert.ok(p);
        assert.equal(new TextDecoder().decode(p.body), "<h1>raw</h1>");
        assert.equal(p.mediaType, "text/html; charset=utf-8");
        assert.equal(p.snapshotTimestamp, "20240101120000");
        assert.equal(p.sourceUrl, "https://e.com/");
    });

    it("captures CDX responses, ignores other URLs, POSTs and calls outside a scope", async () => {
        const ctx = ctxServing("x");
        tapFetches(ctx);
        tapFetches(ctx); // idempotent: one capture per fetch, not two
        const { log, recorder } = memoryRecorder();
        await ctx.fetch(SNAP); // outside any scope: nothing recorded, nothing thrown
        await recordOperation(
            { recorder },
            { origin: "api", operation: "t", searchTerm: null },
            async () => {
                await ctx.fetch(
                    "https://web.archive.org/cdx/search/cdx?url=e.com&output=json"
                );
                await ctx.fetch(
                    "https://archive.org/wayback/available?url=e.com"
                );
                await ctx.fetch("https://web.archive.org/save", {
                    method: "POST",
                });
                await ctx.fetch(SNAP);
                await ctx.fetch(SNAP); // duplicate within one call: stored once
            }
        );
        const [entry] = log;
        assert.ok(entry);
        assert.deepEqual(
            entry.results.map((r) => r.snapshotTimestamp),
            [null, "20240101120000"]
        );
        assert.equal(entry.results[0]?.mediaType, "text/html; charset=utf-8");
    });

    it("binary snapshots are captured byte-for-byte through CachingFetcher", async () => {
        const bytes = new Uint8Array([
            0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80, 0x0a,
        ]);
        const realFetch = globalThis.fetch;
        globalThis.fetch = () =>
            Promise.resolve(
                new Response(bytes, {
                    headers: { "content-type": "application/pdf" },
                })
            );
        try {
            const fetcher = new CachingFetcher({
                backend: {
                    get: () => Promise.resolve(undefined),
                    set: () => Promise.resolve(),
                    delete: () => Promise.resolve(),
                    clear: () => Promise.resolve(),
                },
            });
            const ctx = testContext((url, o) => fetcher.fetch(url, o));
            tapFetches(ctx);
            const { log, recorder } = memoryRecorder();
            await recordOperation(
                { recorder },
                { origin: "mcp", operation: "t", searchTerm: null },
                async () => {
                    const got = new Uint8Array(
                        await (await ctx.fetch(SNAP)).arrayBuffer()
                    );
                    assert.deepEqual(
                        [...got],
                        [...bytes],
                        "the tool also sees the raw bytes"
                    );
                }
            );
            const [entry] = log;
            assert.ok(entry);
            const [p] = entry.results;
            assert.ok(p);
            assert.deepEqual([...p.body], [...bytes]);
            assert.equal(p.mediaType, "application/pdf");
        } finally {
            globalThis.fetch = realFetch;
        }
    });

    it("save_url links the job to the request row via the capture scope", async () => {
        const store = new MemorySaveJobStore();
        const saveJobs = new DefaultSaveJobService({
            store,
            client: new FakeSpn2([]),
        });
        const { recorder } = memoryRecorder();
        const services: ServerServices = { saveJobs, recorder };
        let seenId: string | null = null;
        const r = await recordOperation(
            services,
            { origin: "mcp", operation: "save_url", searchTerm: null },
            async () => {
                seenId = currentRecording()?.requestId ?? null;
                return handleSaveUrl(
                    { url: "https://example.com/" },
                    testContext(noFetch),
                    services
                );
            }
        );
        const jobId =
            /Job ID: ([0-9a-f-]{36})/.exec(r.content[0]?.text ?? "")?.[1] ?? "";
        const job = await store.get(jobId);
        assert.ok(job);
        assert.ok(seenId);
        assert.equal(job.requestId, seenId);
    });

    it("search term is the url, else the query, else null", () => {
        assert.equal(searchTermOf({ url: "u", query: "q" }), "u");
        assert.equal(searchTermOf({ query: "q" }), "q");
        assert.equal(searchTermOf({ jobId: "j" }), null);
    });
});

describe("health verdict", () => {
    it("a critical component down makes the verdict down; a degraded-only one degrades it", async () => {
        assert.equal(overallState([]), "ok");
        assert.equal(
            overallState([
                { name: "postgres", state: "down", severity: "degraded-only" },
            ]),
            "degraded"
        );
        assert.equal(
            overallState([
                { name: "wayback", state: "down", severity: "critical" },
            ]),
            "down"
        );
        const r = await healthReport({
            health: () => Promise.reject(new Error("probe crashed")),
        });
        assert.equal(r.status, "degraded");
    });
});

describe("merge acceptance with Core B's branch", () => {
    // TODO until B wraps save_url with handleSaveUrl(args, ctx, services) in server.ts.
    // Then remove `todo` and this must pass.
    it(
        "the registered save_url tool returns a ticket when a job service is configured",
        { todo: true },
        async () => {
            const saveJobs = new DefaultSaveJobService({
                store: new MemorySaveJobStore(),
                client: new FakeSpn2([]),
            });
            const { client, close } = await connect(testContext(noFetch), {
                saveJobs,
            });
            const res = CallToolResultSchema.parse(
                await client.callTool({
                    name: "save_url",
                    arguments: { url: "https://example.com/" },
                })
            );
            await close();
            const first = res.content[0];
            assert.ok(first?.type === "text");
            assert.match(first.text, /Job ID: [0-9a-f-]{36}/);
        }
    );

    // TODO until B wraps the existing handlers with withRecording.
    it(
        "an existing tool (search_archives) is logged when a recorder is configured",
        { todo: true },
        async () => {
            const { log, recorder } = memoryRecorder();
            const { client, close } = await connect(testContext(noFetch), {
                recorder,
            });
            await client.callTool({
                name: "search_archives",
                arguments: { url: "https://example.com/" },
            });
            await close();
            assert.equal(log.length, 1);
        }
    );
});
