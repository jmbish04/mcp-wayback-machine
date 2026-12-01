import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    discoverSiteStructure,
    formatDiscovery,
    groupKey,
    isMalformedPath,
    parseTarget,
} from "../../src/tools/discover.ts";
import { HttpError } from "../../src/utils/http.ts";
import { fakeFetch, testContext } from "../helpers.ts";
import type { ToolContext } from "../../src/tools/context.ts";

const HEADER = ["original", "timestamp", "mimetype"];

function cdx(rows: string[][]): string {
    return JSON.stringify([HEADER, ...rows]);
}

/** Context that records requested URLs and options. */
function recording(body: string) {
    const calls: { url: string; timeout: number | undefined }[] = [];
    const base = testContext(fakeFetch([{ url: "cdx/search/cdx", body }]));
    const ctx: ToolContext = {
        ...base,
        fetch(url, options) {
            calls.push({ url, timeout: options?.timeout });
            return base.fetch(url, options);
        },
    };
    return { ctx, calls };
}

const ROWS = [
    ["https://example.com/", "20200101000000", "text/html"],
    ["http://www.example.com/blog/", "20200201000000", "text/html"],
    [
        "https://example.com/blog/2021/post-a.html",
        "20210301000000",
        "text/html",
    ],
    ["https://example.com/blog/2021/post-b", "20210401000000", "text/html"],
    [
        "https://example.com/blog/2022/post-c/",
        "20220501000000",
        "text/html; charset=utf-8",
    ],
    ["https://example.com/docs/api/intro", "20230101000000", "text/html"],
    ["https://example.com/docs/api/intro)", "20230101000000", "text/html"],
    ["https://example.com/docs/api%5C", "20230101000000", "text/html"],
    ["http://example.com/blog/2021/post-a.html", "20190101000000", "text/html"],
];

describe("parseTarget", () => {
    it("accepts bare hosts, URLs and wildcards", () => {
        assert.deepEqual(parseTarget("example.com"), {
            host: "example.com",
            pathPrefix: "/",
        });
        assert.deepEqual(parseTarget("https://www.Example.com/docs/*"), {
            host: "example.com",
            pathPrefix: "/docs/",
        });
    });

    it("rejects non-http schemes and hosts without a dot", () => {
        assert.throws(() => parseTarget("ftp://example.com"), /http or https/);
        assert.throws(() => parseTarget("localhost"), /public host/);
    });
});

describe("groupKey", () => {
    it("groups by directory segments up to depth", () => {
        assert.equal(groupKey("/", 2), "/");
        assert.equal(groupKey("/about", 2), "/");
        assert.equal(groupKey("/blog/", 2), "/blog/");
        assert.equal(groupKey("/blog/2021/post.html", 2), "/blog/2021/");
        assert.equal(groupKey("/blog/2021/post.html", 1), "/blog/");
        assert.equal(groupKey("/a/b/c/d/", 3), "/a/b/c/");
    });
});

describe("isMalformedPath", () => {
    it("flags broken-link artefacts and keeps normal paths", () => {
        for (const bad of [
            "/x)",
            "/x%0A",
            "/x%5C",
            "/%29abc",
            "/x):",
            "/x&",
            "/%EF%BC%89",
        ]) {
            assert.equal(isMalformedPath(bad), true, bad);
        }
        for (const good of [
            "/",
            "/blog/post-1",
            "/a_b.html",
            "/2024-01-01/x",
        ]) {
            assert.equal(isMalformedPath(good), false, good);
        }
    });
});

describe("discoverSiteStructure", () => {
    it("builds one prefix CDX query with collapse, filters and a timeout", async () => {
        const { ctx, calls } = recording(cdx(ROWS));
        await discoverSiteStructure(
            { url: "example.com/blog/", from: "2020-01-01", to: "2021" },
            ctx
        );
        assert.equal(calls.length, 1);
        const q = new URL(calls[0]?.url ?? "");
        assert.equal(q.searchParams.get("url"), "example.com/blog/");
        assert.equal(q.searchParams.get("matchType"), "prefix");
        assert.equal(q.searchParams.get("collapse"), "urlkey");
        assert.equal(q.searchParams.get("limit"), "2000");
        assert.equal(q.searchParams.get("from"), "20200101");
        assert.equal(q.searchParams.get("to"), "2021");
        assert.deepEqual(q.searchParams.getAll("filter"), [
            "statuscode:200",
            "mimetype:text/html",
        ]);
        assert.equal(calls[0]?.timeout, 20_000);
    });

    it("uses matchType=domain and drops filters on request", async () => {
        const { ctx, calls } = recording(cdx(ROWS));
        await discoverSiteStructure(
            {
                url: "https://example.com/blog",
                includeSubdomains: true,
                htmlOnly: false,
                successOnly: false,
                limit: 500,
            },
            ctx
        );
        const q = new URL(calls[0]?.url ?? "");
        assert.equal(q.searchParams.get("url"), "example.com");
        assert.equal(q.searchParams.get("matchType"), "domain");
        assert.deepEqual(q.searchParams.getAll("filter"), []);
        assert.equal(q.searchParams.get("limit"), "500");
    });

    it("groups distinct URLs, merging http/https and www, skipping malformed ones", async () => {
        const { ctx } = recording(cdx(ROWS));
        const r = await discoverSiteStructure({ url: "example.com" }, ctx);
        assert.equal(r.success, true);
        assert.equal(r.urlsScanned, 6);
        assert.equal(r.malformedSkipped, 2);
        assert.deepEqual(
            r.groups?.map((g) => [g.path, g.urls]),
            [
                ["/blog/2021/", 2],
                ["/", 1],
                ["/blog/", 1],
                ["/blog/2022/", 1],
                ["/docs/api/", 1],
            ]
        );
        const g2021 = r.groups[0];
        assert.ok(g2021 !== undefined);
        // The http:// duplicate of post-a (2019) widens the range but is not counted twice.
        assert.equal(g2021.firstCapture, "20190101000000");
        assert.equal(g2021.lastCapture, "20210401000000");
        assert.deepEqual(r.mimeTypes, { "text/html": 6 });
        assert.equal(r.truncated, false);
    });

    it("keeps malformed URLs when asked and prefixes groups with the host for subdomains", async () => {
        const rows = [
            ["https://docs.example.com/a/b", "20200101000000", "text/html"],
            ["https://example.com/a/x)", "20200101000000", "text/html"],
        ];
        const { ctx } = recording(cdx(rows));
        const r = await discoverSiteStructure(
            {
                url: "example.com",
                includeSubdomains: true,
                skipMalformed: false,
                depth: 1,
            },
            ctx
        );
        assert.deepEqual(r.groups?.map((g) => g.path).sort(), [
            "docs.example.com/a/",
            "example.com/a/",
        ]);
        assert.deepEqual(r.hosts, { "docs.example.com": 1, "example.com": 1 });
        assert.match(formatDiscovery(r), /Hosts:\n {2}docs\.example\.com: 1/);
    });

    it("limits groups and reports the rest", async () => {
        const rows = Array.from({ length: 5 }, (_, i) => [
            `https://e.com/s${String(i)}/x`,
            "20200101000000",
            "text/html",
        ]);
        const { ctx } = recording(cdx(rows));
        const r = await discoverSiteStructure(
            { url: "e.com", maxGroups: 2 },
            ctx
        );
        assert.equal(r.groups?.length, 2);
        assert.equal(r.groupsOmitted, 3);
        assert.match(formatDiscovery(r), /3 smaller groups not shown/);
    });

    it("flags a scan that hit the limit", async () => {
        const rows = Array.from({ length: 100 }, (_, i) => [
            `https://e.com/p${String(i)}`,
            "20200101000000",
            "text/html",
        ]);
        const { ctx } = recording(cdx(rows));
        const r = await discoverSiteStructure(
            { url: "e.com", limit: 100 },
            ctx
        );
        assert.equal(r.truncated, true);
        assert.match(formatDiscovery(r), /counts are a lower bound/);
    });

    it("reports an empty index as success with no groups", async () => {
        const { ctx } = recording(JSON.stringify([]));
        const r = await discoverSiteStructure({ url: "nothing.example" }, ctx);
        assert.equal(r.success, true);
        assert.equal(r.urlsScanned, 0);
        assert.match(
            r.message,
            /No archived URLs found under nothing\.example\//
        );
    });

    it("explains a CDX timeout and passes other errors through", async () => {
        const timeoutCtx = testContext(() =>
            Promise.reject(new HttpError("Request timeout after 20000ms"))
        );
        const r = await discoverSiteStructure({ url: "e.com" }, timeoutCtx);
        assert.equal(r.success, false);
        assert.match(
            r.message,
            /did not answer within 20 seconds. Narrow the path/
        );

        const errCtx = testContext(
            fakeFetch([{ url: "cdx", status: 503, body: "down" }])
        );
        const r2 = await discoverSiteStructure({ url: "e.com" }, errCtx);
        assert.match(r2.message, /Failed to query the CDX index: HTTP 503/);
    });

    it("rejects an invalid target without calling the CDX", async () => {
        const { ctx, calls } = recording(cdx(ROWS));
        const r = await discoverSiteStructure({ url: "localhost" }, ctx);
        assert.equal(r.success, false);
        assert.equal(calls.length, 0);
    });
});
