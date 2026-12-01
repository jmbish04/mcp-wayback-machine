import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    PostgresRequestRecorder,
    SafeRecorder,
    recordCall,
    sanitizeSearchTerm,
} from "../../src/db/recorder.ts";
import {
    getRequestResults,
    InvalidCursorError,
    listRequests,
} from "../../src/db/queries.ts";
import { DiskResultByteStore } from "../../src/utils/storage/disk-byte-store.ts";
import type {
    RequestRecorder,
    ResultByteStore,
} from "../../src/contracts/requests.ts";
import { freshDb } from "./pglite.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const payload = (s: string) => ({
    sourceUrl: "https://example.com/",
    snapshotTimestamp: "20240101000000",
    mediaType: "text/html",
    body: enc(s),
});

describe("PostgresRequestRecorder + queries (PGlite, real migration)", () => {
    let root: string;
    let ctx: Awaited<ReturnType<typeof freshDb>>;
    let store: DiskResultByteStore;
    let rec: PostgresRequestRecorder;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "wb-store-"));
        ctx = await freshDb();
        store = new DiskResultByteStore(root);
        rec = new PostgresRequestRecorder(ctx.db, store);
    });
    afterEach(async () => {
        await ctx.client.close();
        await rm(root, { recursive: true, force: true });
    });

    it("writes the request, then bytes on disk, then a row pointing at them", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "get_archived_url",
            searchTerm: "https://example.com/",
        });
        await rec.addResult(id, 0, payload("<html>hi</html>"));
        await rec.succeed(id);

        const got = await getRequestResults(ctx.db, id);
        assert.ok(got);
        assert.equal(got.request.status, "succeeded");
        assert.ok(got.request.completedAt);
        assert.equal(got.results.length, 1);
        const r = got.results[0];
        assert.ok(r);
        assert.equal(r.byteSize, 15);
        assert.match(r.diskLocation, new RegExp(`^${root}/`));
        assert.equal(await readFile(r.diskLocation, "utf8"), "<html>hi</html>");
        assert.equal(r.aiStatus, "pending");
        assert.equal(r.aiLocation, null);
    });

    it("fail() records the error and completion time", async () => {
        const id = await rec.begin({
            origin: "api",
            operation: "search_archives",
            searchTerm: null,
        });
        await rec.fail(id, "upstream 503");
        const got = await getRequestResults(ctx.db, id);
        assert.ok(got);
        assert.equal(got.request.status, "failed");
        assert.equal(got.request.error, "upstream 503");
    });

    it("never stores URL userinfo in search_term", async () => {
        assert.equal(
            sanitizeSearchTerm("https://user:secret@example.com/x"),
            "https://example.com/x"
        );
        assert.equal(sanitizeSearchTerm("   "), null);
        const id = await rec.begin({
            origin: "mcp",
            operation: "save_url",
            searchTerm: "https://u:p@example.com/",
        });
        const got = await getRequestResults(ctx.db, id);
        assert.equal(got?.request.searchTerm, "https://example.com/");
    });

    it("a duplicate ordinal never destroys the first recorded file", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "x",
            searchTerm: null,
        });
        await rec.addResult(id, 0, payload("first"));
        await assert.rejects(rec.addResult(id, 0, payload("dup")));
        const got = await getRequestResults(ctx.db, id);
        assert.ok(got);
        assert.equal(got.results.length, 1);
        const only = got.results[0];
        assert.ok(only);
        // The recorded row still resolves to its original bytes.
        assert.equal(await readFile(only.diskLocation, "utf8"), "first");
        // The duplicate's bytes stay on disk, unreferenced, for the sweep.
        const files = await readdir(join(root, id.slice(0, 2), id));
        assert.equal(files.length, 2);
    });

    it("bytes-first: when the store fails, no row is written", async () => {
        const broken: ResultByteStore = {
            put: () => Promise.reject(new Error("disk full")),
            get: () => Promise.resolve(undefined),
            delete: () => Promise.resolve(),
        };
        const r = new PostgresRequestRecorder(ctx.db, broken);
        const id = await r.begin({
            origin: "mcp",
            operation: "x",
            searchTerm: null,
        });
        await assert.rejects(r.addResult(id, 0, payload("x")), /disk full/);
        assert.equal((await getRequestResults(ctx.db, id))?.results.length, 0);
    });

    it("lists newest first with keyset paging and filters", async () => {
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
            ids.push(
                await rec.begin({
                    origin: i % 2 === 0 ? "mcp" : "api",
                    operation: `op${String(i)}`,
                    searchTerm: `t${String(i)}`,
                })
            );
            await ctx.client.exec(
                `update wayback.requests set ts = now() + interval '${String(i)} seconds' where id = '${ids[i] ?? ""}'`
            );
        }
        const p1 = await listRequests(ctx.db, { limit: 2 });
        assert.deepEqual(
            p1.requests.map((r) => r.operation),
            ["op4", "op3"]
        );
        assert.ok(p1.nextCursor);
        const p2 = await listRequests(ctx.db, {
            limit: 2,
            cursor: p1.nextCursor,
        });
        assert.deepEqual(
            p2.requests.map((r) => r.operation),
            ["op2", "op1"]
        );
        const p3 = await listRequests(ctx.db, {
            limit: 2,
            cursor: p2.nextCursor ?? "",
        });
        assert.deepEqual(
            p3.requests.map((r) => r.operation),
            ["op0"]
        );
        assert.equal(p3.nextCursor, null);

        const mcp = await listRequests(ctx.db, { limit: 50, origin: "mcp" });
        assert.deepEqual(
            mcp.requests.map((r) => r.operation),
            ["op4", "op2", "op0"]
        );
        const exact = await listRequests(ctx.db, {
            limit: 50,
            searchTerm: "t3",
        });
        assert.deepEqual(
            exact.requests.map((r) => r.operation),
            ["op3"]
        );
        await assert.rejects(
            listRequests(ctx.db, { limit: 2, cursor: "garbage" }),
            InvalidCursorError
        );
    });

    it("paging returns every row when timestamps are microseconds apart", async () => {
        for (let i = 0; i < 9; i++) {
            const id = await rec.begin({
                origin: "mcp",
                operation: `p${String(i)}`,
                searchTerm: null,
            });
            // 1 microsecond apart: the column stores milliseconds, ties break on id.
            await ctx.client.exec(
                `update wayback.requests set ts = timestamp with time zone '2026-01-01 00:00:00.000001+00' + interval '${String(i)} microseconds' where id = '${id}'`
            );
        }
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 10; page++) {
            const r = await listRequests(ctx.db, {
                limit: 3,
                ...(cursor !== undefined ? { cursor } : {}),
            });
            for (const x of r.requests) seen.add(x.id);
            if (r.nextCursor === null) break;
            cursor = r.nextCursor;
        }
        assert.equal(seen.size, 9);
    });

    it("the FK refuses deleting a request that still has results", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "x",
            searchTerm: null,
        });
        await rec.addResult(id, 0, payload("x"));
        await assert.rejects(
            ctx.client.exec(`delete from wayback.requests where id = '${id}'`)
        );
    });
});

describe("SafeRecorder / recordCall", () => {
    const exploding: RequestRecorder = {
        begin: () => Promise.reject(new Error("db down")),
        addResult: () => Promise.reject(new Error("db down")),
        succeed: () => Promise.reject(new Error("db down")),
        fail: () => Promise.reject(new Error("db down")),
    };

    it("a logging outage never changes the tool's answer, and health goes degraded", async () => {
        const logged: string[] = [];
        const safe = new SafeRecorder(exploding, (m) => logged.push(m));
        assert.equal(safe.health().ok, true);
        const value = await recordCall(
            safe,
            { origin: "mcp", operation: "t", searchTerm: null },
            () => Promise.resolve(42),
            () => ({ ok: true, results: [payload("x")] })
        );
        assert.equal(value, 42);
        assert.equal(safe.health().ok, false);
        assert.equal(safe.health().failures, 1); // begin failed; later calls are no-ops on a null id
        assert.deepEqual(logged, ["request log: begin failed"]);
    });

    it("rethrows the work's own error after recording the failure", async () => {
        const calls: string[] = [];
        const ok: RequestRecorder = {
            begin: () => {
                calls.push("begin");
                return Promise.resolve("00000000-0000-4000-8000-000000000001");
            },
            addResult: () => {
                calls.push("add");
                return Promise.resolve("r");
            },
            succeed: () => {
                calls.push("succeed");
                return Promise.resolve();
            },
            fail: (_id, e) => {
                calls.push(`fail:${e}`);
                return Promise.resolve();
            },
        };
        await assert.rejects(
            recordCall(
                new SafeRecorder(ok),
                { origin: "mcp", operation: "t", searchTerm: null },
                () => Promise.reject(new Error("boom")),
                () => ({ ok: true, results: [] })
            ),
            /boom/
        );
        assert.deepEqual(calls, ["begin", "fail:boom"]);
    });

    it("a throwing collect() never fails the call and records the failure", async () => {
        const calls: string[] = [];
        const ok: RequestRecorder = {
            begin: () =>
                Promise.resolve("00000000-0000-4000-8000-000000000001"),
            addResult: () => {
                calls.push("add");
                return Promise.resolve("r");
            },
            succeed: () => {
                calls.push("succeed");
                return Promise.resolve();
            },
            fail: (_id, e) => {
                calls.push(`fail:${e}`);
                return Promise.resolve();
            },
        };
        const v = await recordCall(
            new SafeRecorder(ok),
            { origin: "mcp", operation: "t", searchTerm: null },
            () => Promise.resolve(7),
            () => {
                throw new Error("bad shape");
            }
        );
        assert.equal(v, 7);
        assert.deepEqual(calls, ["fail:result collection failed: bad shape"]);
    });

    it("with defer, the answer returns before slow result writes finish", async () => {
        let release: () => void = () => undefined;
        const slow = new Promise<void>((r) => {
            release = r;
        });
        const calls: string[] = [];
        const ok: RequestRecorder = {
            begin: () =>
                Promise.resolve("00000000-0000-4000-8000-000000000001"),
            addResult: async () => {
                await slow;
                calls.push("add");
                return "r";
            },
            succeed: () => {
                calls.push("succeed");
                return Promise.resolve();
            },
            fail: () => Promise.resolve(),
        };
        const deferred: Promise<unknown>[] = [];
        const v = await recordCall(
            new SafeRecorder(ok),
            { origin: "mcp", operation: "t", searchTerm: null },
            () => Promise.resolve("v"),
            () => ({ ok: true, results: [payload("a")] }),
            { defer: (p) => deferred.push(p) }
        );
        assert.equal(v, "v");
        assert.deepEqual(calls, []);
        assert.equal(deferred.length, 1);
        release();
        await Promise.all(deferred);
        assert.deepEqual(calls, ["add", "succeed"]);
    });

    it("a hanging database costs begin() at most its timeout", async () => {
        const hang: RequestRecorder = {
            begin: () => new Promise(() => undefined),
            addResult: () => Promise.resolve("r"),
            succeed: () => Promise.resolve(),
            fail: () => Promise.resolve(),
        };
        const safe = new SafeRecorder(hang, () => undefined, 50);
        const started = Date.now();
        const v = await recordCall(
            safe,
            { origin: "mcp", operation: "t", searchTerm: null },
            () => Promise.resolve(1),
            () => ({ ok: true, results: [] })
        );
        assert.equal(v, 1);
        assert.ok(Date.now() - started < 1_000);
        assert.equal(safe.health().ok, false);
    });

    it("records each result in order, then succeed", async () => {
        const calls: string[] = [];
        const ok: RequestRecorder = {
            begin: () =>
                Promise.resolve("00000000-0000-4000-8000-000000000001"),
            addResult: (_id, ord) => {
                calls.push(`add${String(ord)}`);
                return Promise.resolve("r");
            },
            succeed: () => {
                calls.push("succeed");
                return Promise.resolve();
            },
            fail: () => {
                calls.push("fail");
                return Promise.resolve();
            },
        };
        await recordCall(
            new SafeRecorder(ok),
            { origin: "mcp", operation: "t", searchTerm: null },
            () => Promise.resolve("v"),
            () => ({ ok: true, results: [payload("a"), payload("b")] })
        );
        assert.deepEqual(calls, ["add0", "add1", "succeed"]);
    });
});

describe("DiskResultByteStore", () => {
    it("refuses paths outside the root and leaves no temp files", async () => {
        const root = await mkdtemp(join(tmpdir(), "wb-store-"));
        try {
            const s = new DiskResultByteStore(root);
            const id = "12345678-1234-4123-8123-123456789abc";
            const put = await s.put(id, 3, payload("abc"));
            assert.match(
                put.diskLocation,
                new RegExp(`^${join(root, "12", id)}/3-[0-9a-f-]{36}\\.bin$`)
            );
            assert.equal(
                put.sha256,
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            );
            assert.deepEqual(await readdir(join(root, "12", id)), [
                put.diskLocation.split("/").at(-1),
            ]);
            await assert.rejects(
                s.get(`${root}/../etc/passwd`),
                /outside the storage root/
            );
            await assert.rejects(
                s.get("/etc/passwd"),
                /outside the storage root/
            );
            await assert.rejects(
                s.put("../../x", 0, payload("x")),
                /Invalid request id/
            );
            await s.delete(put.diskLocation);
            assert.equal(await s.get(put.diskLocation), undefined);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
