/**
 * Compare tool: semantic diff of two archived snapshots (M3).
 * Extracts readable Markdown from both, diffs it block by block, and also
 * provides the Wayback Changes visual diff URL.
 */

import * as z from "zod";
import { CdxResponse } from "../schemas.ts";
import { HttpError } from "../utils/http.ts";
import {
    capContent,
    formatTimestamp,
    HttpUrl,
    Timestamp,
} from "../utils/validation.ts";
import type { ToolContext } from "./context.ts";
import { diffTexts } from "../diff/index.ts";
import type { DiffStats } from "../contracts/diff.ts";
import { renderSnapshot, type ExtractionParams } from "./extraction.ts";

export const CompareSnapshots = z.object({
    url: HttpUrl.meta({ description: "The URL to compare snapshots for" }),
    timestampA: Timestamp.optional().meta({
        description:
            "First timestamp (YYYYMMDDhhmmss). Defaults to oldest available.",
    }),
    timestampB: Timestamp.optional().meta({
        description:
            "Second timestamp (YYYYMMDDhhmmss). Defaults to newest available.",
    }),
    mode: z.enum(["diff", "full", "both"]).optional().meta({
        description:
            'What to return: "diff" (default; block-level diff of the readable text only), "full" (both snapshots in full), or "both".',
    }),
    format: z.enum(["markdown", "text", "raw"]).optional().meta({
        description:
            'Representation compared and returned: "markdown" (default; Wayback toolbar, scripts and page chrome removed), "text", or "raw" (original HTML, so markup changes count as changes).',
    }),
    selector: z.string().trim().min(1).max(500).optional().meta({
        description:
            'CSS selector to compare only part of the page, e.g. "main", "#pricing table".',
    }),
    keepBoilerplate: z.boolean().optional().meta({
        description:
            "Include navigation, header, footer and sidebar text in the comparison. Default false.",
    }),
    context: z.int().min(0).max(20).optional().meta({
        description:
            "Unchanged blocks shown around each change in the diff. Default 1.",
    }),
});

export type CompareSnapshots = z.output<typeof CompareSnapshots>;

interface SnapshotInfo {
    timestamp: string;
    date: string;
    url: string;
}

interface CompareResult {
    success: boolean;
    message: string;
    snapshotA?: SnapshotInfo;
    snapshotB?: SnapshotInfo;
    changesUrl?: string;
    contentA?: string;
    contentB?: string;
    format?: "markdown" | "text" | "raw";
    identical?: boolean;
    diff?: string;
    diffTruncated?: boolean;
    /** Changes left out of `diff` by the size cap. */
    omittedChanges?: number;
    /** The edit limit forced a coarse (still correct) diff. */
    coarse?: boolean;
    diffStats?: DiffStats;
    /** Per side: false when the selector matched nothing in that snapshot. */
    selectorMatchedA?: boolean;
    selectorMatchedB?: boolean;
    /** Why `identical` is absent although a diff was requested. */
    warning?: string;
}

/** Oldest (limit=1) or newest (limit=-1) capture with status 200. */
async function boundaryCapture(
    url: string,
    which: "oldest" | "newest",
    ctx: ToolContext
): Promise<string | undefined> {
    const cdxUrl = new URL("https://web.archive.org/cdx/search/cdx");
    cdxUrl.searchParams.set("url", url);
    cdxUrl.searchParams.set("output", "json");
    cdxUrl.searchParams.set("fl", "timestamp,statuscode");
    cdxUrl.searchParams.set("filter", "statuscode:200");
    cdxUrl.searchParams.set("limit", which === "oldest" ? "1" : "-1");
    const data = await ctx.fetchJSON(cdxUrl.toString(), CdxResponse);
    // First row is the header.
    return data[1]?.[0];
}

/**
 * Compare two archived snapshots of a URL.
 * Fetches the snapshot content for both timestamps and returns them
 * for comparison. Also provides the Wayback Changes visual diff URL.
 */
export async function compareSnapshots(
    input: CompareSnapshots,
    ctx: ToolContext
): Promise<CompareResult> {
    const { url, timestampA, timestampB } = input;
    const mode = input.mode ?? "diff";
    const format = input.format ?? "markdown";

    try {
        // Resolve whichever timestamp was not given: A defaults to the oldest
        // 200 capture, B to the newest. A given timestamp is always honoured.
        const [resolvedA, resolvedB] = await Promise.all([
            timestampA ?? boundaryCapture(url, "oldest", ctx),
            timestampB ?? boundaryCapture(url, "newest", ctx),
        ]);
        if (resolvedA === undefined || resolvedB === undefined) {
            return {
                success: false,
                message: `Not enough archived snapshots found for ${url} to compare. Need captures with status 200.`,
            };
        }
        if (resolvedA === resolvedB) {
            return {
                success: false,
                message: `Only one snapshot (${formatTimestamp(resolvedA)}) is available for ${url}; nothing to compare.`,
            };
        }

        // Both values are 14-digit timestamps (schema-validated or from the
        // CDX index), so they can be safely interpolated into the URL path.
        const snapshotAUrl = `https://web.archive.org/web/${resolvedA}id_/${url}`;
        const snapshotBUrl = `https://web.archive.org/web/${resolvedB}id_/${url}`;
        const [responseA, responseB] = await Promise.all([
            ctx.fetch(snapshotAUrl),
            ctx.fetch(snapshotBUrl),
        ]);
        const [bodyA, bodyB] = await Promise.all([
            responseA.text(),
            responseB.text(),
        ]);

        const params: ExtractionParams = { format };
        if (input.selector !== undefined) params.selector = input.selector;
        if (input.keepBoilerplate !== undefined)
            params.keepBoilerplate = input.keepBoilerplate;
        const typeA = responseA.headers.get("Content-Type") ?? "text/html";
        const typeB = responseB.headers.get("Content-Type") ?? "text/html";
        // Diff the full text; only the returned contents are capped.
        const renderedA = renderSnapshot(bodyA, typeA, "id_", params, false);
        const renderedB = renderSnapshot(bodyB, typeB, "id_", params, false);
        const contentA = renderedA.content;
        const contentB = renderedB.content;

        const base: CompareResult = {
            success: true,
            message: `Comparing snapshots of ${url}`,
            snapshotA: {
                timestamp: resolvedA,
                date: formatTimestamp(resolvedA),
                url: snapshotAUrl,
            },
            snapshotB: {
                timestamp: resolvedB,
                date: formatTimestamp(resolvedB),
                url: snapshotBUrl,
            },
            changesUrl: `https://web.archive.org/web/changes/${encodeURIComponent(url)}`,
            format,
        };
        const matchedA = renderedA.extraction.selectorMatched;
        const matchedB = renderedB.extraction.selectorMatched;
        if (matchedA !== undefined) base.selectorMatchedA = matchedA;
        if (matchedB !== undefined) base.selectorMatchedB = matchedB;
        if (matchedA === false && matchedB === false) {
            return {
                ...base,
                success: false,
                message: `Selector "${input.selector ?? ""}" matched nothing in either snapshot of ${url}; nothing was compared.`,
            };
        }
        if (mode !== "diff") {
            base.contentA = capContent(contentA);
            base.contentB = capContent(contentB);
        }
        if (mode === "full") return base;

        // Two empty extractions from non-empty pages were never compared.
        if (
            contentA.trim() === "" &&
            contentB.trim() === "" &&
            (bodyA.trim() !== "" || bodyB.trim() !== "")
        ) {
            return {
                ...base,
                warning:
                    'No readable text was extracted from either snapshot, so they were not compared. Try format "raw" or a different selector.',
            };
        }

        const diff = diffTexts(
            contentA,
            contentB,
            input.context === undefined
                ? {}
                : { render: { context: input.context } }
        );
        return {
            ...base,
            identical: diff.diff.identical,
            diff: diff.rendered.text,
            diffTruncated: diff.rendered.truncated,
            omittedChanges: diff.rendered.omittedChanges,
            coarse: diff.diff.coarse,
            diffStats: diff.diff.stats,
        };
    } catch (error) {
        if (error instanceof HttpError) {
            return {
                success: false,
                message: `Failed to compare snapshots: ${error.message}`,
            };
        }

        return {
            success: false,
            message: `Failed to compare snapshots: ${error instanceof Error ? error.message : "Unknown error"}`,
        };
    }
}
