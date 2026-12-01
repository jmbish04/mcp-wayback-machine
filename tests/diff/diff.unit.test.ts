import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { diffTexts, normaliseForDiff } from "../../src/diff/index.ts";
import { compareSnapshots } from "../../src/tools/compare.ts";
import { fakeFetch, testContext } from "../helpers.ts";

describe("normaliseForDiff", () => {
    it("collapses runs of spaces, trailing whitespace and blank lines", () => {
        assert.equal(normaliseForDiff("a  b \n\n\n\nc\t\td  "), "a b\n\nc d\n");
    });
});

describe("diffTexts", () => {
    it("reports identical texts, ignoring whitespace-only edits", () => {
        assert.equal(diffTexts("one\ntwo", "one\ntwo  ").identical, true);
        assert.equal(diffTexts("x", "x").stats?.similarity, 1);
    });

    it("produces unified hunks with counts and context", () => {
        const a = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"].join("\n");
        const b = ["l1", "l2", "l3", "CHANGED", "l5", "l6", "l7", "added"].join(
            "\n"
        );
        const r = diffTexts(a, b, { context: 1 });
        assert.equal(r.identical, false);
        assert.equal(
            r.diff,
            "@@ -3,3 +3,3 @@\n l3\n-l4\n+CHANGED\n l5\n@@ -7,1 +7,2 @@\n l7\n+added"
        );
        assert.deepEqual(r.stats, {
            linesAdded: 2,
            linesRemoved: 1,
            linesUnchanged: 6,
            hunks: 2,
            similarity: 0.75,
        });
    });

    it("truncates on a line boundary at maxBytes", () => {
        const a = Array.from(
            { length: 200 },
            (_, i) => `old ${String(i)}`
        ).join("\n");
        const b = Array.from(
            { length: 200 },
            (_, i) => `new ${String(i)}`
        ).join("\n");
        const r = diffTexts(a, b, { maxBytes: 100 });
        assert.equal(r.truncated, true);
        assert.ok(Buffer.byteLength(r.diff) <= 100);
        assert.ok(!r.diff.endsWith("\n"));
        assert.equal(r.stats?.linesAdded, 200);
    });

    it("reports a timeout instead of hanging on pathological input", () => {
        const a = Array.from(
            { length: 4000 },
            (_, i) => `a${String((i * 7919) % 4001)}`
        ).join("\n");
        const b = Array.from(
            { length: 4000 },
            (_, i) => `b${String((i * 104729) % 4003)}`
        ).join("\n");
        const r = diffTexts(a, b, { timeoutMs: 1 });
        assert.equal(r.timedOut, true);
        assert.equal(r.stats, undefined);
    });
});

describe("compareSnapshots semantic diff", () => {
    const page = (body: string, cls: string) =>
        `<html><head><script>__wm.init("x")</script><link rel="stylesheet" href="/s.${cls}.css"></head>` +
        `<body class="${cls}"><nav>Menu ${cls}</nav><main><h1>Pricing</h1><p>${body}</p>` +
        `<p class="${cls}">Contact us at <a href="https://web.archive.org/web/${cls.startsWith("x") ? "20230101000000" : "20240101000000"}/https://e.com/c">here</a></p></main></body></html>`;

    function ctx(a: string, b: string) {
        return testContext(
            fakeFetch([
                {
                    url: "20230101120000id_",
                    body: a,
                    headers: { "Content-Type": "text/html" },
                },
                {
                    url: "20240101120000id_",
                    body: b,
                    headers: { "Content-Type": "text/html" },
                },
            ])
        );
    }
    const ts = {
        url: "https://e.com",
        timestampA: "20230101120000",
        timestampB: "20240101120000",
    };

    it("ignores markup-only churn", async () => {
        const r = await compareSnapshots(
            ts,
            ctx(page("Plan costs $10", "x1"), page("Plan costs $10", "y2"))
        );
        assert.equal(r.success, true);
        assert.equal(r.identical, true);
        assert.equal(r.diff, "");
        assert.equal(r.contentA, undefined);
    });

    it("reports only the changed readable line", async () => {
        const r = await compareSnapshots(
            ts,
            ctx(page("Plan costs $10", "x1"), page("Plan costs $12", "y2"))
        );
        assert.equal(r.identical, false);
        assert.match(r.diff ?? "", /^-Plan costs \$10$/m);
        assert.match(r.diff ?? "", /^\+Plan costs \$12$/m);
        assert.doesNotMatch(r.diff ?? "", /Menu|__wm|class=/);
        assert.equal(r.diffStats?.linesAdded, 1);
        assert.equal(r.format, "markdown");
    });

    it("diffs raw HTML when asked, so markup changes count", async () => {
        const r = await compareSnapshots(
            { ...ts, format: "raw" },
            ctx(page("same", "x1"), page("same", "y2"))
        );
        assert.equal(r.identical, false);
        assert.match(r.diff ?? "", /class="y2"/);
    });

    it("limits the comparison to a selector", async () => {
        const r = await compareSnapshots(
            { ...ts, selector: "h1" },
            ctx(page("Plan costs $10", "x1"), page("Plan costs $12", "y2"))
        );
        assert.equal(r.identical, true);
    });

    it("returns full contents without a diff in mode full", async () => {
        const r = await compareSnapshots(
            { ...ts, mode: "full" },
            ctx(page("a", "x"), page("b", "y"))
        );
        assert.equal(r.diff, undefined);
        assert.match(r.contentA ?? "", /^# Pricing/);
        assert.match(r.contentB ?? "", /^# Pricing/);
    });

    it("keeps the options when it resolves timestamps from the CDX", async () => {
        const c = testContext(
            fakeFetch([
                {
                    url: "cdx/search/cdx",
                    body: JSON.stringify([
                        ["timestamp", "statuscode"],
                        ["20230101120000", "200"],
                        ["20240101120000", "200"],
                    ]),
                },
                {
                    url: "20230101120000id_",
                    body: page("a", "x"),
                    headers: { "Content-Type": "text/html" },
                },
                {
                    url: "20240101120000id_",
                    body: page("b", "y"),
                    headers: { "Content-Type": "text/html" },
                },
            ])
        );
        const r = await compareSnapshots(
            { url: "https://e.com", mode: "both", format: "text" },
            c
        );
        assert.equal(r.format, "text");
        assert.match(r.contentA ?? "", /^Pricing/);
        assert.ok(r.diff !== undefined);
    });
});
