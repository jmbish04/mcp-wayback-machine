/**
 * discover_site_structure: map what the Wayback Machine holds for a site.
 *
 * One CDX query with a wildcard (prefix/host/domain match) and
 * collapse=urlkey returns each distinct archived URL once. The URLs are then
 * grouped by host and by the first N path segments, so a model sees the
 * shape of a site ("/blog/ 1,204 URLs, /docs/api/ 310 URLs") instead of a
 * flat list of thousands of captures.
 */

import * as z from "zod";
import { CdxResponse } from "../schemas.ts";
import { HttpError } from "../utils/http.ts";
import { formatTimestamp } from "../utils/validation.ts";
import type { ToolContext } from "./context.ts";

const DateParam = z
    .string()
    .trim()
    .regex(
        /^\d{4}(?:-?\d{2}(?:-?\d{2})?)?$/,
        "Use YYYY, YYYYMM or YYYYMMDD (dashes allowed)"
    );

export const DiscoverSiteStructure = z.object({
    url: z.string().trim().min(3).max(2_000).meta({
        description:
            'Site or path to map: "example.com", "https://example.com/docs/" or "example.com/blog/*". The scheme is optional; a trailing /* is implied.',
    }),
    includeSubdomains: z.boolean().optional().meta({
        description:
            "Also map subdomains (CDX matchType=domain). Default false.",
    }),
    depth: z.int().min(1).max(6).optional().meta({
        description:
            "Path segments to group by, e.g. 1 groups /blog/..., 2 groups /blog/2023/.... Default 2.",
    }),
    from: DateParam.optional().meta({
        description: "Only captures from this date (YYYYMMDD).",
    }),
    to: DateParam.optional().meta({
        description: "Only captures up to this date (YYYYMMDD).",
    }),
    htmlOnly: z.boolean().optional().meta({
        description:
            "Only count HTML pages, not images, scripts or styles. Default true.",
    }),
    successOnly: z.boolean().optional().meta({
        description: "Only count captures with HTTP status 200. Default true.",
    }),
    limit: z.int().min(100).max(50_000).optional().meta({
        description:
            "Maximum distinct URLs to scan. Default 2,000. The CDX index answers slowly for large sites, so raise this only for a narrow path.",
    }),
    skipMalformed: z.boolean().optional().meta({
        description:
            "Skip URLs that are artefacts of broken links (trailing punctuation, encoded newlines or backslashes). Default true.",
    }),
    maxGroups: z.int().min(1).max(500).optional().meta({
        description: "Maximum groups returned, largest first. Default 100.",
    }),
});

export type DiscoverSiteStructure = z.output<typeof DiscoverSiteStructure>;

/**
 * The CDX index can take a minute on large sites. Stay under the Worker's
 * 25-second request budget and say how to narrow the query instead.
 */
export const CDX_TIMEOUT_MS = 20_000;

export interface PathGroup {
    /** "host/path/prefix/" when subdomains are included, else "/path/prefix/". */
    path: string;
    urls: number;
    /** Earliest and latest first-capture timestamps among the group's URLs. */
    firstCapture: string;
    lastCapture: string;
    samples: string[];
}

export interface DiscoverResult {
    success: boolean;
    message: string;
    query?: string;
    urlsScanned?: number;
    /** The scan hit `limit`; the site holds more URLs than were counted. */
    truncated?: boolean;
    hosts?: Record<string, number>;
    mimeTypes?: Record<string, number>;
    groups?: PathGroup[];
    groupsOmitted?: number;
    /** URLs skipped as broken-link artefacts. */
    malformedSkipped?: number;
}

/** Split the user's input into a CDX query target. */
export function parseTarget(raw: string): { host: string; pathPrefix: string } {
    let text = raw.trim().replace(/\*+$/, "");
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
    let parsed: URL;
    try {
        parsed = new URL(text);
    } catch {
        throw new Error(`Not a site or URL: ${raw}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("URL must use http or https");
    }
    if (!parsed.hostname.includes(".")) {
        throw new Error(`Not a public host name: ${parsed.hostname}`);
    }
    return {
        host: parsed.hostname.toLowerCase().replace(/^www\./, ""),
        pathPrefix: parsed.pathname,
    };
}

/**
 * Paths captured from broken links: a trailing ")" or "):" from Markdown,
 * encoded newlines, quotes, backslashes or full-width parentheses.
 */
const MALFORMED_PATH =
    /(?:%0[ad]|%09|%2[89]|%5[bcd]|%22|%27|%3e|%3c|%ef%bc%8[89]|[\\[\]()])|[>,;:'"&]+$/i;

export function isMalformedPath(path: string): boolean {
    return MALFORMED_PATH.test(path);
}

/** Group key for one URL: the first `depth` directory segments. */
export function groupKey(path: string, depth: number): string {
    const segments = path.split("/").filter((s) => s !== "");
    const isDir = path.endsWith("/");
    // The last segment of a file path ("/blog/post.html") is not a directory.
    const dirs = isDir ? segments : segments.slice(0, -1);
    const kept = dirs.slice(0, depth);
    return kept.length === 0 ? "/" : `/${kept.join("/")}/`;
}

function bump(map: Map<string, number>, key: string): void {
    map.set(key, (map.get(key) ?? 0) + 1);
}

export async function discoverSiteStructure(
    input: DiscoverSiteStructure,
    ctx: ToolContext
): Promise<DiscoverResult> {
    const depth = input.depth ?? 2;
    const limit = input.limit ?? 2_000;
    const skipMalformed = input.skipMalformed !== false;
    const maxGroups = input.maxGroups ?? 100;
    const includeSubdomains = input.includeSubdomains === true;

    let target: { host: string; pathPrefix: string };
    try {
        target = parseTarget(input.url);
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Invalid URL",
        };
    }

    const cdx = new URL("https://web.archive.org/cdx/search/cdx");
    if (includeSubdomains) {
        cdx.searchParams.set("url", target.host);
        cdx.searchParams.set("matchType", "domain");
    } else {
        cdx.searchParams.set("url", `${target.host}${target.pathPrefix}`);
        cdx.searchParams.set("matchType", "prefix");
    }
    cdx.searchParams.set("output", "json");
    cdx.searchParams.set("fl", "original,timestamp,mimetype");
    cdx.searchParams.set("collapse", "urlkey");
    cdx.searchParams.set("limit", String(limit));
    if (input.from !== undefined)
        cdx.searchParams.set("from", input.from.replace(/-/g, ""));
    if (input.to !== undefined)
        cdx.searchParams.set("to", input.to.replace(/-/g, ""));
    if (input.successOnly !== false)
        cdx.searchParams.append("filter", "statuscode:200");
    if (input.htmlOnly !== false)
        cdx.searchParams.append("filter", "mimetype:text/html");
    const query = cdx.toString();

    let rows: CdxResponse;
    try {
        const response = await ctx.fetch(query, { timeout: CDX_TIMEOUT_MS });
        rows = CdxResponse.parse(JSON.parse(await response.text()));
    } catch (error) {
        const reason =
            error instanceof HttpError || error instanceof Error
                ? error.message
                : "Unknown error";
        const slow = /timeout|timed out|abort/i.test(reason);
        return {
            success: false,
            message: slow
                ? `The CDX index did not answer within ${String(CDX_TIMEOUT_MS / 1000)} seconds. Narrow the path (e.g. example.com/blog/), add from/to dates, or lower limit.`
                : `Failed to query the CDX index: ${reason}`,
            query,
        };
    }

    const header = rows[0] ?? [];
    const col = (name: string): number => header.indexOf(name);
    const iOriginal = col("original");
    const iTimestamp = col("timestamp");
    const iMime = col("mimetype");
    const data = rows.slice(1);
    if (data.length === 0 || iOriginal < 0 || iTimestamp < 0) {
        return {
            success: true,
            message: `No archived URLs found under ${includeSubdomains ? `*.${target.host}` : `${target.host}${target.pathPrefix}`}`,
            query,
            urlsScanned: 0,
            truncated: false,
            groups: [],
        };
    }

    const hosts = new Map<string, number>();
    const mimes = new Map<string, number>();
    const groups = new Map<string, PathGroup>();
    const seen = new Set<string>();
    let malformedSkipped = 0;
    for (const row of data) {
        const original = row[iOriginal] ?? "";
        const ts = row[iTimestamp] ?? "";
        let url: URL;
        try {
            url = new URL(
                /^https?:\/\//i.test(original) ? original : `http://${original}`
            );
        } catch {
            continue;
        }
        if (skipMalformed && isMalformedPath(url.pathname)) {
            malformedSkipped++;
            continue;
        }
        const host = url.hostname.toLowerCase().replace(/^www\./, "");
        // collapse=urlkey dedupes per scheme; this also merges http/https and www,
        // while still widening the group's capture range with every duplicate.
        const identity = `${host}${url.pathname}`;
        const key =
            (includeSubdomains ? host : "") + groupKey(url.pathname, depth);
        const group = groups.get(key);
        if (group !== undefined) {
            if (ts < group.firstCapture) group.firstCapture = ts;
            if (ts > group.lastCapture) group.lastCapture = ts;
        }
        if (seen.has(identity)) continue;
        seen.add(identity);
        bump(hosts, host);
        if (iMime >= 0)
            bump(mimes, (row[iMime] ?? "unknown").split(";")[0] ?? "unknown");

        if (group === undefined) {
            groups.set(key, {
                path: key,
                urls: 1,
                firstCapture: ts,
                lastCapture: ts,
                samples: [identity],
            });
        } else {
            group.urls++;
            if (group.samples.length < 3) group.samples.push(identity);
        }
    }

    const sorted = [...groups.values()].sort(
        (a, b) => b.urls - a.urls || a.path.localeCompare(b.path)
    );
    const truncated = data.length >= limit;
    return {
        success: true,
        message: `Mapped ${seen.size.toLocaleString("en-US")} archived URLs into ${sorted.length.toLocaleString("en-US")} groups`,
        query,
        urlsScanned: seen.size,
        truncated,
        hosts: Object.fromEntries([...hosts].sort((a, b) => b[1] - a[1])),
        mimeTypes: Object.fromEntries([...mimes].sort((a, b) => b[1] - a[1])),
        groups: sorted.slice(0, maxGroups),
        groupsOmitted: Math.max(0, sorted.length - maxGroups),
        malformedSkipped,
    };
}

/** Text rendering for the MCP tool result. */
export function formatDiscovery(result: DiscoverResult): string {
    let text = result.message;
    if (result.truncated === true) {
        text +=
            "\nThe scan hit its URL limit, so counts are a lower bound. Raise limit or narrow the path.";
    }
    if ((result.malformedSkipped ?? 0) > 0) {
        text += `\n${(result.malformedSkipped ?? 0).toLocaleString("en-US")} malformed URLs (broken-link artefacts) skipped.`;
    }
    if (result.hosts !== undefined && Object.keys(result.hosts).length > 1) {
        text += "\n\nHosts:";
        for (const [host, n] of Object.entries(result.hosts).slice(0, 20)) {
            text += `\n  ${host}: ${n.toLocaleString("en-US")}`;
        }
    }
    if (result.groups !== undefined && result.groups.length > 0) {
        text += "\n\nPaths (URLs, first capture range):";
        for (const g of result.groups) {
            text += `\n  ${g.path}  ${g.urls.toLocaleString("en-US")}  ${formatTimestamp(g.firstCapture).slice(0, 10)} to ${formatTimestamp(g.lastCapture).slice(0, 10)}`;
            text += `\n    e.g. ${g.samples.join(", ")}`;
        }
        if ((result.groupsOmitted ?? 0) > 0) {
            text += `\n  ... ${String(result.groupsOmitted)} smaller groups not shown`;
        }
    }
    return text;
}
