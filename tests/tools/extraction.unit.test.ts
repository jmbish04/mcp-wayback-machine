import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    describeExtraction,
    renderSnapshot,
} from "../../src/tools/extraction.ts";
import { getArchivedUrl } from "../../src/tools/retrieve.ts";
import { fakeFetch, testContext } from "../helpers.ts";

const PAGE = `<html><head><title>T</title><script>__wm.init("x")</script></head><body>
<div id="wm-ipp-base">TOOLBAR</div><nav>NAV</nav>
<main><h1 id="a">Alpha</h1><p>${"word ".repeat(400)}</p><h2>Beta</h2><p>${"more ".repeat(400)}</p></main></body></html>`;

describe("renderSnapshot", () => {
    it("converts HTML to Markdown by default", () => {
        const r = renderSnapshot(PAGE, "text/html; charset=utf-8", "id_", {});
        assert.equal(r.contentType, "text/markdown");
        assert.match(r.content, /^# Alpha/);
        assert.doesNotMatch(r.content, /TOOLBAR|NAV|__wm/);
        assert.equal(r.extraction.format, "markdown");
        assert.equal(r.extraction.title, "T");
        assert.ok((r.extraction.reduction ?? 0) > 0);
    });

    it("returns raw content for format raw, non-id_ modifiers and non-HTML", () => {
        for (const [type, mod, format] of [
            ["text/html", "id_", "raw"],
            ["text/html", "cs_", undefined],
            ["application/javascript", "id_", undefined],
        ] as const) {
            const r = renderSnapshot(
                PAGE,
                type,
                mod,
                format === undefined ? {} : { format }
            );
            assert.equal(r.content, PAGE);
            assert.equal(r.extraction.format, "raw");
        }
    });

    it("returns text and html formats with matching content types", () => {
        assert.equal(
            renderSnapshot(PAGE, "text/html", "id_", { format: "text" })
                .contentType,
            "text/plain"
        );
        const html = renderSnapshot(PAGE, "text/html", "id_", {
            format: "html",
            selector: "h2",
        });
        assert.equal(html.content, "<div><h2>Beta</h2></div>");
        assert.equal(html.contentType, "text/html");
    });

    it("returns a heading outline for headingsOnly, ignoring chunking", () => {
        const r = renderSnapshot(PAGE, "text/html", "id_", {
            headingsOnly: true,
            maxTokens: 50,
            chunkIndex: 5,
        });
        assert.equal(r.content, "- h1: Alpha (#a)\n  - h2: Beta");
        assert.equal(r.extraction.chunk, undefined);
    });

    it("chunks the output and reports the position", () => {
        const r = renderSnapshot(PAGE, "text/html", "id_", {
            maxTokens: 600,
            chunkIndex: 1,
        });
        assert.deepEqual(r.extraction.chunk, { index: 1, total: 2 });
        assert.match(r.content, /^## Beta/);
    });

    it("reports a selector that matched nothing", () => {
        const r = renderSnapshot(PAGE, "text/html", "id_", {
            selector: "table",
        });
        assert.equal(r.extraction.selectorMatched, false);
        assert.equal(r.content, "");
    });
});

describe("describeExtraction", () => {
    it("summarises size, selector and chunk", () => {
        const text = describeExtraction({
            format: "markdown",
            title: "T",
            inputBytes: 10_000,
            outputBytes: 2_000,
            outputTokensEstimate: 500,
            reduction: 0.8,
            selectorMatched: false,
            chunk: { index: 0, total: 3 },
        });
        assert.equal(
            text,
            "Format: markdown\nTitle: T\nSize: 2,000 of 10,000 bytes (~500 tokens, 80% smaller)\nSelector matched nothing\nChunk: 1 of 3 (chunkIndex 0)"
        );
        assert.equal(describeExtraction({ format: "raw" }), "Format: raw");
    });
});

describe("getArchivedUrl extraction", () => {
    const availability = {
        url: "archive.org/wayback/available",
        body: JSON.stringify({
            url: "https://example.com",
            archived_snapshots: {
                closest: {
                    status: "200",
                    available: true,
                    url: "x",
                    timestamp: "20240101120000",
                },
            },
        }),
    };

    it("returns Markdown for an HTML snapshot", async () => {
        const ctx = testContext(
            fakeFetch([
                availability,
                {
                    url: "20240101120000id_",
                    body: PAGE,
                    headers: { "Content-Type": "text/html" },
                },
            ])
        );
        const r = await getArchivedUrl({ url: "https://example.com" }, ctx);
        assert.equal(r.success, true);
        assert.match(r.content ?? "", /^# Alpha/);
        assert.equal(r.extraction?.format, "markdown");
    });

    it("reports an out-of-range chunk as a failure, not a crash", async () => {
        const ctx = testContext(
            fakeFetch([
                availability,
                {
                    url: "20240101120000id_",
                    body: PAGE,
                    headers: { "Content-Type": "text/html" },
                },
            ])
        );
        const r = await getArchivedUrl(
            { url: "https://example.com", maxTokens: 300, chunkIndex: 9 },
            ctx
        );
        assert.equal(r.success, false);
        assert.match(r.message, /out of range/);
    });
});
