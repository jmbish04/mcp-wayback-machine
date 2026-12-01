/**
 * Compare tool: semantic diff of two archived snapshots (M3).
 * Extracts readable Markdown from both, diffs it block by block, and also
 * provides the Wayback Changes visual diff URL.
 */

import * as z from "zod";
import { CdxResponse } from "../schemas.ts";
import { HttpError } from "../utils/http.ts";
import { formatTimestamp, HttpUrl, Timestamp } from "../utils/validation.ts";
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
        // If both timestamps provided, fetch both snapshots directly.
        // Both values have been validated against the Timestamp schema
        // (14 digits) so they can be safely interpolated into the URL path.
        if (timestampA !== undefined && timestampB !== undefined) {
            const snapshotAUrl = `https://web.archive.org/web/${timestampA}id_/${url}`;
            const snapshotBUrl = `https://web.archive.org/web/${timestampB}id_/${url}`;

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
            const contentA = renderSnapshot(
                bodyA,
                typeA,
                "id_",
                params
            ).content;
            const contentB = renderSnapshot(
                bodyB,
                typeB,
                "id_",
                params
            ).content;
            const diff =
                mode === "full"
                    ? undefined
                    : diffTexts(
                          contentA,
                          contentB,
                          input.context === undefined
                              ? {}
                              : { render: { context: input.context } }
                      );

            return {
                success: true,
                message: `Comparing snapshots of ${url}`,
                snapshotA: {
                    timestamp: timestampA,
                    date: formatTimestamp(timestampA),
                    url: snapshotAUrl,
                },
                snapshotB: {
                    timestamp: timestampB,
                    date: formatTimestamp(timestampB),
                    url: snapshotBUrl,
                },
                changesUrl: `https://web.archive.org/web/changes/${encodeURIComponent(url)}`,
                format,
                ...(mode === "diff" ? {} : { contentA, contentB }),
                ...(diff === undefined
                    ? {}
                    : {
                          identical: diff.diff.identical,
                          diff: diff.rendered.text,
                          diffTruncated: diff.rendered.truncated,
                          omittedChanges: diff.rendered.omittedChanges,
                          coarse: diff.diff.coarse,
                          diffStats: diff.diff.stats,
                      }),
            };
        }

        // Find available snapshots via CDX API to pick the boundary timestamps
        const cdxUrl = new URL("https://web.archive.org/cdx/search/cdx");
        cdxUrl.searchParams.set("url", url);
        cdxUrl.searchParams.set("output", "json");
        cdxUrl.searchParams.set("fl", "timestamp,statuscode");
        cdxUrl.searchParams.set("filter", "statuscode:200");
        cdxUrl.searchParams.set("limit", "-2");

        const data = await ctx.fetchJSON(cdxUrl.toString(), CdxResponse);

        // First row is headers, need at least 2 data rows
        if (data.length < 3) {
            return {
                success: false,
                message: `Not enough archived snapshots found for ${url} to compare. Need at least 2 snapshots with status 200.`,
            };
        }

        const rows = data.slice(1);
        const oldestTs = rows[0]?.[0];
        const newestTs = rows[rows.length - 1]?.[0];

        if (oldestTs === undefined || newestTs === undefined) {
            return {
                success: false,
                message: `Could not determine snapshot timestamps for ${url}`,
            };
        }

        // Recurse with the resolved timestamps
        return await compareSnapshots(
            { ...input, timestampA: oldestTs, timestampB: newestTs },
            ctx
        );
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
