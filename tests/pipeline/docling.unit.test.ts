import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    doclingSupports,
    processPendingAi,
    type DoclingClient,
    DoclingFileError,
    HttpDoclingClient,
} from "../../src/pipeline/docling.ts";
import { PostgresRequestRecorder } from "../../src/db/recorder.ts";
import { getRequestResults } from "../../src/db/queries.ts";
import { DiskResultByteStore } from "../../src/utils/storage/disk-byte-store.ts";
import { freshDb } from "../db/pglite.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const SHA = "a".repeat(64);

describe("processPendingAi (PGlite)", () => {
    let root: string;
    let ctx: Awaited<ReturnType<typeof freshDb>>;
    let rec: PostgresRequestRecorder;
    let reqId: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "wb-ai-"));
        ctx = await freshDb();
        rec = new PostgresRequestRecorder(
            ctx.db,
            new DiskResultByteStore(root)
        );
        reqId = await rec.begin({
            origin: "mcp",
            operation: "get_archived_url",
            searchTerm: null,
        });
        await rec.addResult(reqId, 0, {
            sourceUrl: "https://a/",
            snapshotTimestamp: null,
            mediaType: "text/html; charset=utf-8",
            body: enc("<h1>a</h1>"),
        });
        await rec.addResult(reqId, 1, {
            sourceUrl: "https://b/",
            snapshotTimestamp: null,
            mediaType: "application/json",
            body: enc("{}"),
        });
        await rec.addResult(reqId, 2, {
            sourceUrl: "https://c/",
            snapshotTimestamp: null,
            mediaType: "application/pdf",
            body: enc("%PDF"),
        });
    });
    afterEach(async () => {
        await ctx.client.close();
        await rm(root, { recursive: true, force: true });
    });

    it("records ai_location for converted rows, skips unsupported, fails on errors", async () => {
        const seen: string[] = [];
        const client: DoclingClient = {
            convert: (i) => {
                seen.push(i.mediaType);
                if (i.mediaType === "application/pdf")
                    return Promise.reject(
                        new DoclingFileError("docling crashed", 422)
                    );
                return Promise.resolve({
                    aiLocation: i.diskLocation.replace(/\.bin$/, ".ai.md"),
                    aiMediaType: "text/markdown",
                    aiByteSize: 3,
                    aiSha256: SHA,
                });
            },
            health: () => Promise.resolve({ ok: true, detail: "" }),
        };
        const r = await processPendingAi(ctx.db, client);
        assert.deepEqual(r, {
            picked: 3,
            succeeded: 1,
            failed: 1,
            skipped: 1,
            lost: 0,
        });
        assert.deepEqual(seen.sort(), [
            "application/pdf",
            "text/html; charset=utf-8",
        ]);

        const got = await getRequestResults(ctx.db, reqId);
        assert.ok(got);
        const [html, json, pdf] = got.results;
        assert.ok(html && json && pdf);
        assert.equal(html.aiStatus, "succeeded");
        assert.match(html.aiLocation ?? "", /\/0-[0-9a-f-]{36}\.ai\.md$/);
        assert.equal(html.aiSha256, SHA);
        assert.equal(json.aiStatus, "skipped");
        assert.equal(json.aiLocation, null);
        assert.equal(pdf.aiStatus, "failed");
        assert.equal(pdf.aiError, "docling crashed");

        // A second sweep has nothing left to do.
        assert.equal((await processPendingAi(ctx.db, client)).picked, 0);
    });

    it("an outage leaves every row pending and stops the sweep", async () => {
        let calls = 0;
        const down: DoclingClient = {
            convert: () => {
                calls += 1;
                return Promise.reject(new TypeError("fetch failed"));
            },
            health: () => Promise.resolve({ ok: false, detail: "" }),
        };
        const r = await processPendingAi(ctx.db, down);
        assert.equal(r.failed, 0);
        assert.equal(r.succeeded, 0);
        assert.match(r.stoppedEarly ?? "", /fetch failed/);
        assert.equal(
            calls,
            1,
            "stops at the first outage instead of hammering the service"
        );
        const got = await getRequestResults(ctx.db, reqId);
        assert.ok(got);
        const html = got.results.find((x) =>
            x.mediaType.startsWith("text/html")
        );
        assert.equal(html?.aiStatus, "pending");
    });

    it("HttpDoclingClient: 422/415/404 are file errors; 401/503 are outages", async () => {
        for (const [status, isFile] of [
            [422, true],
            [415, true],
            [404, true],
            [401, false],
            [503, false],
            [502, false],
        ] as const) {
            const c = new HttpDoclingClient({
                baseUrl: "http://s",
                fetcher: {
                    fetch: () => Promise.resolve(new Response("x", { status })),
                },
            });
            const err: unknown = await c
                .convert({
                    diskLocation: "/a/0-x.bin",
                    mediaType: "text/html",
                    sourceUrl: "u",
                })
                .then(
                    () => undefined,
                    (e: unknown) => e
                );
            assert.equal(
                err instanceof DoclingFileError,
                isFile,
                String(status)
            );
            assert.ok(err instanceof Error, String(status));
        }
    });

    it("does not overwrite a row another sweep already finished", async () => {
        const client: DoclingClient = {
            convert: async (i) => {
                // Simulate a concurrent sweep finishing this row first.
                await ctx.client.exec(
                    `update wayback.results set ai_status = 'skipped' where disk_location = '${i.diskLocation}'`
                );
                return {
                    aiLocation: `${i.diskLocation}.md`,
                    aiMediaType: "text/markdown",
                    aiByteSize: 1,
                    aiSha256: SHA,
                };
            },
            health: () => Promise.resolve({ ok: true, detail: "" }),
        };
        const r = await processPendingAi(ctx.db, client, { limit: 1 });
        assert.equal(r.lost, 1);
        assert.equal(r.succeeded, 0);
    });

    it("knows which media types docling reads", () => {
        assert.equal(doclingSupports("TEXT/HTML"), true);
        assert.equal(doclingSupports("application/pdf"), true);
        assert.equal(doclingSupports("application/json"), false);
        assert.equal(doclingSupports("text/plain"), false);
    });
});
