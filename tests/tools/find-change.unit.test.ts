import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    FindChangeTimestamp,
    findChangeTimestamp,
} from "../../src/tools/find-change.ts";
import { HttpError } from "../../src/utils/http.ts";
import { testContext } from "../helpers.ts";
import type { ToolContext } from "../../src/tools/context.ts";

const URL = "https://example.com/";

/** n snapshots; the pattern is present from index `flipAt` onward. */
function fixture(n: number, flipAt: number, word = "NEEDLE") {
    const stamps = Array.from(
        { length: n },
        (_, i) => `2020${String(i + 1).padStart(10, "0")}`
    );
    const fetched: string[] = [];
    const fetch: ToolContext["fetch"] = (url) => {
        if (url.includes("/cdx/search/cdx")) {
            fetched.push("cdx");
            const u = new globalThis.URL(url);
            assert.equal(u.searchParams.get("collapse"), "digest");
            assert.equal(u.searchParams.get("filter"), "statuscode:200");
            // Unsorted on purpose: the tool must sort.
            const rows = [
                ["timestamp"],
                ...[...stamps].reverse().map((t) => [t]),
            ];
            return Promise.resolve(new Response(JSON.stringify(rows)));
        }
        const m = /\/web\/(\d{14})id_\//.exec(url);
        assert.ok(m?.[1], `snapshot fetch must use id_: ${url}`);
        const idx = stamps.indexOf(m[1]);
        fetched.push(m[1]);
        return Promise.resolve(
            new Response(
                idx >= flipAt ? `<p>has ${word} here</p>` : "<p>nothing</p>"
            )
        );
    };
    return { ctx: testContext(fetch), stamps, fetched };
}

describe("findChangeTimestamp", () => {
    it("finds the exact adjacent pair where the pattern appeared", async () => {
        const { ctx, stamps } = fixture(100, 37);
        const r = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE", maxProbes: 12 },
            ctx
        );
        assert.equal(r.done, true);
        assert.equal(r.direction, "appeared");
        assert.equal(r.before?.timestamp, stamps[36]);
        assert.equal(r.after?.timestamp, stamps[37]);
        // 2 endpoint probes + ceil(log2(99)) = 7 bisection probes.
        assert.ok((r.probesUsed ?? 99) <= 9);
    });

    it("detects disappearance", async () => {
        const stampsN = 20;
        const { stamps } = fixture(stampsN, 0);
        // Present before index 5, absent from 5 on.
        const fetch: ToolContext["fetch"] = (url) => {
            if (url.includes("/cdx/"))
                return Promise.resolve(
                    new Response(
                        JSON.stringify([
                            ["timestamp"],
                            ...stamps.map((t) => [t]),
                        ])
                    )
                );
            const ts = /\/web\/(\d{14})id_/.exec(url)?.[1] ?? "";
            return Promise.resolve(
                new Response(stamps.indexOf(ts) < 5 ? "NEEDLE" : "gone")
            );
        };
        const r = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE", maxProbes: 12 },
            testContext(fetch)
        );
        assert.equal(r.direction, "disappeared");
        assert.equal(r.before?.timestamp, stamps[4]);
        assert.equal(r.after?.timestamp, stamps[5]);
    });

    it("stops at maxProbes and resumes to the same answer", async () => {
        const { ctx, stamps } = fixture(200, 151);
        const first = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE", maxProbes: 4 },
            ctx
        );
        assert.equal(first.done, false);
        assert.equal(first.probesUsed, 4);
        assert.ok(first.resume);
        let token = first.resume;
        let final = first;
        for (let i = 0; i < 10 && final.done !== true; i++) {
            final = await findChangeTimestamp(
                { url: URL, pattern: "NEEDLE", maxProbes: 3, resume: token },
                ctx
            );
            if (final.resume) token = final.resume;
        }
        assert.equal(final.done, true);
        assert.equal(final.before?.timestamp, stamps[150]);
        assert.equal(final.after?.timestamp, stamps[151]);
    });

    it("reports no change when both endpoints agree, after only two probes", async () => {
        const { ctx, fetched } = fixture(50, 999);
        const r = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE" },
            ctx
        );
        assert.equal(r.direction, "none");
        assert.equal(r.done, true);
        assert.equal(fetched.filter((f) => f !== "cdx").length, 2);
    });

    it("escapes the pattern unless isRegex", async () => {
        const { ctx } = fixture(10, 3, "a.b");
        // "a.b" literal must not match "axb"; with escaping it only matches "a.b".
        const r = await findChangeTimestamp({ url: URL, pattern: "a.b" }, ctx);
        assert.equal(r.direction, "appeared");
        const { ctx: ctx2 } = fixture(10, 3, "axb");
        const literal = await findChangeTimestamp(
            { url: URL, pattern: "a.b" },
            ctx2
        );
        assert.equal(literal.direction, "none");
        const regex = await findChangeTimestamp(
            { url: URL, pattern: "a.b", isRegex: true },
            ctx2
        );
        assert.equal(regex.direction, "appeared");
    });

    it("a 429 mid-search returns the bracket so the caller can resume", async () => {
        const { stamps } = fixture(100, 37);
        let snapshotFetches = 0;
        const fetch: ToolContext["fetch"] = (url) => {
            if (url.includes("/cdx/"))
                return Promise.resolve(
                    new Response(
                        JSON.stringify([
                            ["timestamp"],
                            ...stamps.map((t) => [t]),
                        ])
                    )
                );
            snapshotFetches += 1;
            if (snapshotFetches === 4)
                return Promise.reject(new HttpError("HTTP 429", 429, ""));
            const ts = /\/web\/(\d{14})id_/.exec(url)?.[1] ?? "";
            return Promise.resolve(
                new Response(stamps.indexOf(ts) >= 37 ? "NEEDLE" : "no")
            );
        };
        const r = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE", maxProbes: 12 },
            testContext(fetch)
        );
        assert.equal(r.success, false);
        assert.ok(r.resume, "resume token present after a mid-search 429");
        const lo = stamps.indexOf(r.resume.lo);
        const hi = stamps.indexOf(r.resume.hi);
        assert.ok(lo <= 36 && hi >= 37 && hi - lo < 99);
        const { ctx } = fixture(100, 37);
        const done = await findChangeTimestamp(
            { url: URL, pattern: "NEEDLE", maxProbes: 12, resume: r.resume },
            ctx
        );
        assert.equal(done.before?.timestamp, stamps[36]);
    });

    it("refuses nested-quantifier regexes and blank patterns", async () => {
        const { ctx, fetched } = fixture(10, 3);
        const r = await findChangeTimestamp(
            { url: URL, pattern: "(a+)+$", isRegex: true },
            ctx
        );
        assert.equal(r.success, false);
        assert.match(r.message, /nested quantifiers/);
        assert.equal(fetched.length, 0);
        assert.throws(() =>
            FindChangeTimestamp.parse({ url: URL, pattern: "   " })
        );
    });

    it("rejects an invalid regex without fetching", async () => {
        const { ctx, fetched } = fixture(10, 3);
        const r = await findChangeTimestamp(
            { url: URL, pattern: "(", isRegex: true },
            ctx
        );
        assert.equal(r.success, false);
        assert.match(r.message, /Invalid pattern/);
        assert.equal(fetched.length, 0);
    });

    it("rejects a resume token that no longer fits the snapshot list", async () => {
        const { ctx } = fixture(10, 3);
        const r = await findChangeTimestamp(
            {
                url: URL,
                pattern: "NEEDLE",
                resume: {
                    lo: "19990101000000",
                    hi: "19990102000000",
                    loMatches: false,
                },
            },
            ctx
        );
        assert.equal(r.success, false);
        assert.match(r.message, /Resume token/);
    });

    it("reports an empty snapshot list as a failure", async () => {
        const fetch: ToolContext["fetch"] = () =>
            Promise.resolve(new Response(JSON.stringify([["timestamp"]])));
        const r = await findChangeTimestamp(
            { url: URL, pattern: "x" },
            testContext(fetch)
        );
        assert.equal(r.success, false);
    });
});
