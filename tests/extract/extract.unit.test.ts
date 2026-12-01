import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    byteLength,
    chunkText,
    cleanArchivedHtml,
    estimateTokens,
    extractContent,
    extractHeadings,
    toMarkdown,
    toPlainText,
    unwrapWaybackUrl,
} from "../../src/extract/index.ts";
import { resolveBudget } from "../../src/extract/chunk.ts";

/** Real archived page: blog.cloudflare.com captured 2023-12-01 (Wayback playback, with injected scripts). */
const BLOG = readFileSync(
    new URL("../fixtures/archived-blog-index.html", import.meta.url),
    "utf8"
);

/** The Wayback toolbar as served to browsers, plus injected playback scripts and trailer comments. */
const TOOLBAR_PAGE = `<!DOCTYPE html><html><head>
<script src="https://web-static.archive.org/_static/js/bundle-playback.js"></script>
<script>__wm.init("https://web.archive.org/web");</script>
<link rel="stylesheet" href="https://web-static.archive.org/_static/css/banner-styles.css">
<title> Example Page </title></head><body>
<!-- BEGIN WAYBACK TOOLBAR INSERT -->
<div id="wm-ipp-base"><div id="wm-ipp">WAYBACK TOOLBAR TEXT 1,234 captures</div></div>
<div id="donato">Donate to the Internet Archive</div>
<!-- END WAYBACK TOOLBAR INSERT -->
<nav class="site-nav"><a href="/web/20240101000000/https://example.com/">Home NAV TEXT</a></nav>
<div class="cookie-banner">We use cookies</div>
<main>
<h1 id="top">Main Title</h1>
<p>First paragraph with <strong>bold</strong> and <em>italic</em> and a
<a href="https://web.archive.org/web/20240101000000/https://example.com/about">link</a>.</p>
<p style="display:none">HIDDEN TEXT</p>
<h2>Section <span>Two</span></h2>
<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>
<ol><li>first</li><li>second</li></ol>
<pre>const x = 1;
const y = 2;</pre>
<blockquote><p>Quoted</p></blockquote>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2 | 3</td></tr></table>
<p>Inline <code>code()</code> and <img src="https://web.archive.org/web/20240101000000im_/https://example.com/x.png" alt="pic"></p>
<hr>
<div class="post-body">Body text in a div<p>and a paragraph</p></div>
</main>
<footer>FOOTER TEXT</footer>
<script>var tracking = 1;</script>
</body></html>
<!--
     FILE ARCHIVED ON 00:00:00 Jan 01, 2024 AND RETRIEVED FROM THE
     INTERNET ARCHIVE ON 00:00:00 Dec 01, 2026.
-->`;

describe("unwrapWaybackUrl", () => {
    it("strips the playback prefix from absolute, modified and relative URLs", () => {
        assert.equal(
            unwrapWaybackUrl(
                "https://web.archive.org/web/20240101000000/https://example.com/a?b=1"
            ),
            "https://example.com/a?b=1"
        );
        assert.equal(
            unwrapWaybackUrl(
                "https://web.archive.org/web/20240101000000im_/https://example.com/x.png"
            ),
            "https://example.com/x.png"
        );
        assert.equal(
            unwrapWaybackUrl("/web/20240101000000/https://example.com/"),
            "https://example.com/"
        );
        assert.equal(
            unwrapWaybackUrl("//web.archive.org/web/2024/http:/example.com/"),
            "http://example.com/"
        );
    });

    it("leaves non-Wayback URLs unchanged", () => {
        assert.equal(
            unwrapWaybackUrl("https://example.com/web/123/x"),
            "https://example.com/web/123/x"
        );
        assert.equal(unwrapWaybackUrl("#anchor"), "#anchor");
    });
});

describe("cleanArchivedHtml", () => {
    it("removes the Wayback toolbar, playback scripts and trailer comments", () => {
        const { root, title, stats } = cleanArchivedHtml(TOOLBAR_PAGE);
        const html = root.toString();
        assert.equal(title, "Example Page");
        assert.doesNotMatch(
            html,
            /WAYBACK TOOLBAR TEXT|Donate to the Internet Archive/
        );
        assert.doesNotMatch(
            html,
            /bundle-playback|__wm\.|banner-styles|FILE ARCHIVED ON/
        );
        assert.doesNotMatch(html, /<!doctype/i);
        assert.ok(
            stats.waybackNodesRemoved >= 4,
            `removed ${String(stats.waybackNodesRemoved)}`
        );
    });

    it("removes boilerplate, hidden elements and scripts but keeps content", () => {
        const html = cleanArchivedHtml(TOOLBAR_PAGE).root.toString();
        assert.doesNotMatch(
            html,
            /NAV TEXT|We use cookies|FOOTER TEXT|HIDDEN TEXT|tracking/
        );
        assert.match(html, /Main Title/);
        assert.match(html, /Body text in a div/);
    });

    it("keeps chrome when keepBoilerplate is set, but never the Wayback toolbar", () => {
        const html = cleanArchivedHtml(TOOLBAR_PAGE, {
            keepBoilerplate: true,
        }).root.toString();
        assert.match(html, /NAV TEXT/);
        assert.match(html, /FOOTER TEXT/);
        assert.doesNotMatch(html, /WAYBACK TOOLBAR TEXT/);
    });

    it("unwraps rewritten links and image sources", () => {
        const { root, stats } = cleanArchivedHtml(TOOLBAR_PAGE, {
            keepBoilerplate: true,
        });
        const html = root.toString();
        assert.match(html, /href="https:\/\/example\.com\/about"/);
        assert.match(html, /src="https:\/\/example\.com\/x\.png"/);
        assert.doesNotMatch(html, /web\.archive\.org\/web\//);
        assert.ok(stats.urlsUnwrapped >= 3);
    });

    it("does not treat a class merely containing a chrome word as chrome", () => {
        const html = cleanArchivedHtml(
            '<html class="vector-feature-main-menu-pinned"><body><div class="sharepoint-docs">KEEP</div><div class="site-menu">DROP</div></body></html>'
        ).root.toString();
        assert.match(html, /KEEP/);
        assert.doesNotMatch(html, /DROP/);
    });

    it("keeps an article header but drops a page header", () => {
        const html = cleanArchivedHtml(
            "<body><header>SITE CHROME</header><article><header><h1>Article Title</h1></header><p>x</p></article></body>"
        ).root.toString();
        assert.doesNotMatch(html, /SITE CHROME/);
        assert.match(html, /Article Title/);
    });
});

describe("toMarkdown", () => {
    const md = extractContent(TOOLBAR_PAGE).content;

    it("renders headings, emphasis and links", () => {
        assert.match(md, /^# Main Title$/m);
        assert.match(md, /^## Section Two$/m);
        assert.match(md, /\*\*bold\*\* and \*italic\*/);
        assert.match(md, /\[link\]\(https:\/\/example\.com\/about\)/);
    });

    it("renders lists with nesting and numbering", () => {
        assert.match(md, /^- one\n- two\n {2}- nested$/m);
        assert.match(md, /^1\. first\n2\. second$/m);
    });

    it("renders code blocks, inline code, quotes, tables and rules", () => {
        assert.match(md, /```\nconst x = 1;\nconst y = 2;\n```/);
        assert.match(md, /`code\(\)`/);
        assert.match(md, /^> Quoted$/m);
        assert.match(
            md,
            /^\| A \| B \|\n\| --- \| --- \|\n\| 1 \| 2 \\\| 3 \|$/m
        );
        assert.match(md, /^---$/m);
    });

    it("renders image alt text by default and full images on request", () => {
        assert.match(md, /\[image: pic\]/);
        const withImages = extractContent(TOOLBAR_PAGE, {
            includeImages: true,
        }).content;
        assert.match(withImages, /!\[pic\]\(https:\/\/example\.com\/x\.png\)/);
    });

    it("joins inline text and nested blocks in a div", () => {
        assert.match(md, /^Body text in a div$/m);
        assert.match(md, /^and a paragraph$/m);
    });

    it("encodes parentheses in link targets and escapes Markdown characters", () => {
        const { root } = cleanArchivedHtml(
            '<p><a href="https://e.com/a_(b) c">x*y</a> [z]</p>'
        );
        assert.equal(
            toMarkdown(root),
            "[x\\*y](https://e.com/a_%28b%29%20c) \\[z\\]"
        );
    });

    it("drops anchor and javascript links but keeps their text", () => {
        const { root } = cleanArchivedHtml(
            '<p><a href="#s">jump</a> <a href="javascript:void(0)">js</a></p>'
        );
        assert.equal(toMarkdown(root), "jump js");
    });
});

describe("toPlainText", () => {
    it("removes Markdown markers and link targets", () => {
        const { root } = cleanArchivedHtml(
            '<h2>Head</h2><p><strong>bold</strong> <em>it</em> <a href="https://e.com">link</a></p>'
        );
        assert.equal(toPlainText(root), "Head\n\nbold it link");
    });
});

describe("extractHeadings", () => {
    it("lists headings in order with level and id", () => {
        const { root } = cleanArchivedHtml(TOOLBAR_PAGE);
        assert.deepEqual(extractHeadings(root), [
            { level: 1, text: "Main Title", id: "top" },
            { level: 2, text: "Section Two" },
        ]);
    });
});

describe("extractContent selectors", () => {
    it("returns only elements matching the CSS selector", () => {
        const r = extractContent(TOOLBAR_PAGE, {
            selector: "blockquote, table",
        });
        assert.equal(r.selectorMatched, true);
        assert.match(r.content, /^> Quoted/);
        assert.match(r.content, /\| A \| B \|/);
        assert.doesNotMatch(r.content, /Main Title/);
    });

    it("does not duplicate content when matches nest", () => {
        const r = extractContent("<div class=a><div class=a>once</div></div>", {
            selector: ".a",
        });
        assert.equal(r.content, "once");
    });

    it("reports a selector that matched nothing", () => {
        const r = extractContent(TOOLBAR_PAGE, { selector: "#missing" });
        assert.equal(r.selectorMatched, false);
        assert.equal(r.content, "");
        assert.deepEqual(r.headings, []);
    });

    it("can return cleaned HTML", () => {
        const r = extractContent(TOOLBAR_PAGE, {
            format: "html",
            selector: "h1",
        });
        assert.equal(r.content, '<div><h1 id="top">Main Title</h1></div>');
    });
});

describe("extractContent on a real archived page", () => {
    const r = extractContent(BLOG);

    it("cuts more than 70% of the bytes", () => {
        assert.ok(
            r.stats.reduction > 0.7,
            `reduction was ${String(r.stats.reduction)}`
        );
        assert.equal(r.stats.inputBytes, byteLength(BLOG));
        assert.ok(
            r.stats.outputTokensEstimate < r.stats.inputTokensEstimate * 0.3
        );
    });

    it("removes the Wayback playback injection and rewrites links", () => {
        assert.ok(r.stats.waybackNodesRemoved >= 1);
        assert.ok(r.stats.urlsUnwrapped > 100);
        assert.doesNotMatch(
            r.content,
            /web\.archive\.org\/web\/|__wm|wombat|<script/
        );
    });

    it("keeps every post title on the index page", () => {
        assert.match(
            r.content,
            /Cyber Week: Analyzing Internet traffic and e-commerce trends/
        );
        assert.match(
            r.content,
            /Better debugging for Cloudflare Workers, now with breakpoints/
        );
        assert.equal(r.title, "The Cloudflare Blog");
        assert.ok(r.headings.length > 5);
    });
});

describe("chunking", () => {
    it("returns the whole text when it fits", () => {
        assert.deepEqual(chunkText("abc", 10), ["abc"]);
    });

    it("splits on paragraphs and never exceeds the budget", () => {
        const text = ["a".repeat(30), "b".repeat(30), "c".repeat(30)].join(
            "\n\n"
        );
        const chunks = chunkText(text, 64);
        assert.deepEqual(chunks, [
            `${"a".repeat(30)}\n\n${"b".repeat(30)}`,
            "c".repeat(30),
        ]);
    });

    it("splits long lines, then oversized lines at code-point boundaries", () => {
        const chunks = chunkText(`${"x".repeat(10)}\n${"é".repeat(10)}`, 8);
        for (const c of chunks)
            assert.ok(byteLength(c) <= 8, JSON.stringify(c));
        assert.equal(
            chunks.join("").replace(/\n/g, ""),
            `${"x".repeat(10)}${"é".repeat(10)}`
        );
    });

    it("rejects a non-positive budget", () => {
        assert.throws(() => chunkText("x", 0), RangeError);
    });

    it("resolves the smaller of byte and token budgets", () => {
        assert.equal(resolveBudget({}), undefined);
        assert.equal(resolveBudget({ maxBytes: 100 }), 100);
        assert.equal(resolveBudget({ maxTokens: 10 }), 40);
        assert.equal(resolveBudget({ maxBytes: 100, maxTokens: 10 }), 40);
    });

    it("estimates tokens as bytes / 4, rounded up", () => {
        assert.equal(estimateTokens("abcde"), 2);
    });

    it("pages through a real document chunk by chunk", () => {
        const first = extractContent(BLOG, { maxTokens: 500 });
        assert.ok(first.chunk !== undefined && first.chunk.total > 1);
        const total = first.chunk.total;
        const all = Array.from({ length: total }, (_, i) =>
            extractContent(BLOG, { maxTokens: 500, chunkIndex: i })
        );
        for (const part of all) assert.ok(byteLength(part.content) <= 2000);
        assert.equal(
            all.map((p) => p.content).join("\n\n").length,
            extractContent(BLOG).content.length
        );
    });

    it("rejects an out-of-range chunk index", () => {
        assert.throws(
            () => extractContent(BLOG, { maxTokens: 500, chunkIndex: 999 }),
            /out of range/
        );
    });
});
