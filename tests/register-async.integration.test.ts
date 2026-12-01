import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/server.ts";
import {
    collectToolResults,
    overallState,
    searchTermOf,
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

describe("collectToolResults", () => {
    it("extracts each untrusted content block with the declared type and timestamp", () => {
        const text =
            "ok\n\nArchived URL: x\nTimestamp: 20240101120000\n\nContent-Type: text/html; charset=utf-8\n\n--- BEGIN UNTRUSTED ARCHIVED CONTENT ---\n<h1>hi</h1>\n--- END UNTRUSTED ARCHIVED CONTENT ---";
        const r = collectToolResults(
            { url: "https://e.com/" },
            { content: [{ type: "text", text }] }
        );
        assert.equal(r.ok, true);
        assert.equal(r.results.length, 1);
        const [first] = r.results;
        assert.ok(first);
        assert.equal(first.mediaType, "text/html; charset=utf-8");
        assert.equal(first.snapshotTimestamp, "20240101120000");
        assert.equal(new TextDecoder().decode(first.body), "<h1>hi</h1>");
    });

    it("compare output yields two results; plain answers yield one text/plain result", () => {
        const two =
            "--- BEGIN UNTRUSTED SNAPSHOT A CONTENT ---\na\n--- END UNTRUSTED SNAPSHOT A CONTENT ---\n--- BEGIN UNTRUSTED SNAPSHOT B CONTENT ---\nb\n--- END UNTRUSTED SNAPSHOT B CONTENT ---";
        assert.equal(
            collectToolResults({}, { content: [{ type: "text", text: two }] })
                .results.length,
            2
        );
        const plain = collectToolResults(
            { query: "q" },
            { content: [{ type: "text", text: "nothing" }], isError: true }
        );
        assert.equal(plain.ok, false);
        assert.equal(plain.results[0]?.mediaType, "text/plain; charset=utf-8");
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
