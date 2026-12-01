import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    purgeExpiredRequests,
    sweepUnreferencedFiles,
} from "../../src/pipeline/retention.ts";
import { PostgresRequestRecorder } from "../../src/db/recorder.ts";
import { getRequestResults } from "../../src/db/queries.ts";
import { DiskResultByteStore } from "../../src/utils/storage/disk-byte-store.ts";
import { freshDb } from "../db/pglite.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const payload = (s: string) => ({
    sourceUrl: "https://e/",
    snapshotTimestamp: null,
    mediaType: "text/html",
    body: enc(s),
});

describe("retention (PGlite + disk)", () => {
    let root: string;
    let ctx: Awaited<ReturnType<typeof freshDb>>;
    let store: DiskResultByteStore;
    let rec: PostgresRequestRecorder;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "wb-ret-"));
        ctx = await freshDb();
        store = new DiskResultByteStore(root);
        rec = new PostgresRequestRecorder(ctx.db, store);
    });
    afterEach(async () => {
        await ctx.client.close();
        await rm(root, { recursive: true, force: true });
    });

    it("purges requests past retention in FK order and keeps recent ones", async () => {
        const oldId = await rec.begin({
            origin: "mcp",
            operation: "old",
            searchTerm: null,
        });
        await rec.addResult(oldId, 0, payload("old"));
        await rec.succeed(oldId);
        const newId = await rec.begin({
            origin: "mcp",
            operation: "new",
            searchTerm: null,
        });
        await rec.addResult(newId, 0, payload("new"));
        await ctx.client.exec(
            `update wayback.requests set ts = now() - interval '400 days' where id = '${oldId}'`
        );
        const oldLoc =
            (await getRequestResults(ctx.db, oldId))?.results[0]
                ?.diskLocation ?? "";

        const r = await purgeExpiredRequests(ctx.db, store);
        assert.deepEqual(r, { results: 1, requests: 1, fileErrors: 0 });
        assert.equal(await getRequestResults(ctx.db, oldId), undefined);
        assert.equal(await store.get(oldLoc), undefined);
        assert.equal(
            (await getRequestResults(ctx.db, newId))?.results.length,
            1
        );
    });

    it("keeps the row when its file cannot be deleted", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "old",
            searchTerm: null,
        });
        await rec.addResult(id, 0, payload("x"));
        await ctx.client.exec(
            `update wayback.requests set ts = now() - interval '400 days' where id = '${id}'`
        );
        const failing = {
            put: store.put.bind(store),
            get: store.get.bind(store),
            delete: () => Promise.reject(new Error("EIO")),
        };
        const r = await purgeExpiredRequests(ctx.db, failing);
        assert.deepEqual(r, { results: 0, requests: 0, fileErrors: 1 });
        assert.equal((await getRequestResults(ctx.db, id))?.results.length, 1);
    });

    it("sweeps only unreferenced files older than 24 h", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "x",
            searchTerm: null,
        });
        await rec.addResult(id, 0, payload("kept"));
        const orphan = await store.put(id, 9, payload("orphan")); // bytes written, row never inserted
        const freshOrphan = await store.put(id, 10, payload("fresh"));
        const t = new Date(Date.now() - 48 * 3_600_000);
        const dir = join(root, id.slice(0, 2), id);
        for (const f of await readdir(dir)) {
            if (!f.startsWith("10-")) await utimes(join(dir, f), t, t);
        }
        const r = await sweepUnreferencedFiles(ctx.db, store);
        assert.equal(r.deleted, 1);
        assert.equal(await store.get(orphan.diskLocation), undefined);
        assert.ok(
            await store.get(freshOrphan.diskLocation),
            "younger than 24 h: left alone"
        );
        const kept =
            (await getRequestResults(ctx.db, id))?.results[0]?.diskLocation ??
            "";
        assert.ok(await store.get(kept), "referenced file kept");
    });

    it("reaches an orphan behind many healthy old files, and removes .tmp leftovers", async () => {
        const id = await rec.begin({
            origin: "mcp",
            operation: "x",
            searchTerm: null,
        });
        for (let i = 0; i < 10; i++)
            await rec.addResult(id, i, payload(`ok${String(i)}`));
        const orphan = await store.put(id, 99, payload("orphan"));
        const dir = join(root, id.slice(0, 2), id);
        const { writeFile } = await import("node:fs/promises");
        await writeFile(join(dir, ".tmp-crashed"), "partial");
        const t = new Date(Date.now() - 48 * 3_600_000);
        for (const f of await readdir(dir)) await utimes(join(dir, f), t, t);

        const r = await sweepUnreferencedFiles(ctx.db, store, { pageSize: 5 });
        assert.equal(r.deleted, 2);
        assert.equal(r.checked, 12);
        assert.equal(r.nextCursor, null);
        assert.equal(await store.get(orphan.diskLocation), undefined);
        assert.ok(!(await readdir(dir)).includes(".tmp-crashed"));
        assert.equal((await readdir(dir)).length, 10);
    });

    it("purge skips rows whose files fail and still reaches the rows behind them", async () => {
        const ids: string[] = [];
        for (let i = 0; i < 3; i++) {
            const id = await rec.begin({
                origin: "mcp",
                operation: `o${String(i)}`,
                searchTerm: null,
            });
            await rec.addResult(id, 0, payload(`b${String(i)}`));
            await ctx.client.exec(
                `update wayback.requests set ts = now() - interval '${String(400 + 10 - i)} days' where id = '${id}'`
            );
            ids.push(id);
        }
        const oldestLoc =
            (await getRequestResults(ctx.db, ids[0] ?? ""))?.results[0]
                ?.diskLocation ?? "";
        const flaky = {
            put: store.put.bind(store),
            get: store.get.bind(store),
            delete: (loc: string) =>
                loc === oldestLoc
                    ? Promise.reject(new Error("EIO"))
                    : store.delete(loc),
        };
        const r = await purgeExpiredRequests(ctx.db, flaky, { limit: 2 });
        assert.deepEqual(r, { results: 1, requests: 1, fileErrors: 1 });
        // The oldest (failing) row survives; the next-oldest was purged despite limit 2.
        assert.equal(
            (await getRequestResults(ctx.db, ids[0] ?? ""))?.results.length,
            1
        );
        assert.equal(await getRequestResults(ctx.db, ids[1] ?? ""), undefined);
    });
});
