/**
 * Shared snapshot-rendering parameters and logic for tools that return
 * archived page content (get_archived_url, compare_snapshots).
 *
 * HTML snapshots fetched with the id_ modifier are converted to Markdown by
 * default, which removes the Wayback toolbar, scripts and page chrome. Pass
 * format "raw" for the untouched body.
 */

import * as z from "zod";
import { extractContent, type ExtractOptions } from "../extract/index.ts";
import { capContent } from "../utils/validation.ts";

export const SnapshotFormat = z.enum(["markdown", "text", "html", "raw"]);
export type SnapshotFormat = z.output<typeof SnapshotFormat>;

export const ExtractionParams = z.object({
    format: SnapshotFormat.optional().meta({
        description:
            'Output format for HTML snapshots: "markdown" (default; toolbar, scripts and page chrome removed), "text", "html" (cleaned HTML) or "raw" (unmodified body). Non-HTML content is always raw.',
    }),
    selector: z.string().trim().min(1).max(500).optional().meta({
        description:
            'CSS selector; only matching elements are returned, e.g. "article", "#content p", "table.data". Ignored for format "raw".',
    }),
    headingsOnly: z.boolean().optional().meta({
        description:
            "Return only the heading outline (h1-h6) instead of the content. Useful to plan a selector before fetching the body.",
    }),
    keepBoilerplate: z.boolean().optional().meta({
        description:
            "Keep navigation, header, footer and sidebar content. Default false.",
    }),
    includeImages: z.boolean().optional().meta({
        description:
            "Include image references as Markdown images. Default false (alt text only).",
    }),
    maxTokens: z.int().min(50).max(200_000).optional().meta({
        description:
            "Split the output into chunks of about this many tokens (estimated as UTF-8 bytes / 4) and return one chunk.",
    }),
    maxBytes: z.int().min(200).max(1_000_000).optional().meta({
        description:
            "Split the output into chunks of at most this many UTF-8 bytes and return one chunk.",
    }),
    chunkIndex: z.int().min(0).optional().meta({
        description:
            "Zero-based chunk to return when maxTokens or maxBytes is set. Default 0.",
    }),
});

export type ExtractionParams = z.output<typeof ExtractionParams>;

export interface ExtractionSummary {
    format: SnapshotFormat;
    title?: string;
    headings?: { level: number; text: string; id?: string }[];
    selectorMatched?: boolean;
    chunk?: { index: number; total: number };
    inputBytes?: number;
    outputBytes?: number;
    outputTokensEstimate?: number;
    reduction?: number;
}

export interface RenderedSnapshot {
    content: string;
    contentType: string;
    extraction: ExtractionSummary;
}

function isHtml(contentType: string): boolean {
    return /text\/html|application\/xhtml/i.test(contentType);
}

/** Render a fetched snapshot body according to the extraction params. */
export function renderSnapshot(
    body: string,
    contentType: string,
    modifier: string,
    params: ExtractionParams,
    /** Apply the 200,000-character output cap. Off for diff inputs. */
    cap = true
): RenderedSnapshot {
    const limit = (text: string): string => (cap ? capContent(text) : text);
    const requested = params.format ?? "markdown";
    if (requested === "raw" || modifier !== "id_" || !isHtml(contentType)) {
        return {
            content: limit(body),
            contentType,
            extraction: { format: "raw" },
        };
    }

    const options: ExtractOptions = { format: requested };
    if (params.selector !== undefined) options.selector = params.selector;
    if (params.keepBoilerplate !== undefined)
        options.keepBoilerplate = params.keepBoilerplate;
    if (params.includeImages !== undefined)
        options.includeImages = params.includeImages;
    if (params.headingsOnly !== true) {
        if (params.maxTokens !== undefined)
            options.maxTokens = params.maxTokens;
        if (params.maxBytes !== undefined) options.maxBytes = params.maxBytes;
        if (params.chunkIndex !== undefined)
            options.chunkIndex = params.chunkIndex;
    }

    const result = extractContent(body, options);
    const extraction: ExtractionSummary = {
        format: requested,
        headings: result.headings,
        inputBytes: result.stats.inputBytes,
        outputBytes: result.stats.outputBytes,
        outputTokensEstimate: result.stats.outputTokensEstimate,
        reduction: result.stats.reduction,
    };
    if (result.title !== undefined) extraction.title = result.title;
    if (result.selectorMatched !== undefined)
        extraction.selectorMatched = result.selectorMatched;
    if (result.chunk !== undefined) extraction.chunk = result.chunk;

    let content: string;
    if (params.headingsOnly === true) {
        content = result.headings
            .map(
                (h) =>
                    `${"  ".repeat(h.level - 1)}- h${String(h.level)}: ${h.text}${h.id === undefined ? "" : ` (#${h.id})`}`
            )
            .join("\n");
    } else {
        content =
            result.chunk === undefined ? limit(result.content) : result.content;
    }
    const outType =
        requested === "html"
            ? "text/html"
            : requested === "markdown"
              ? "text/markdown"
              : "text/plain";
    return { content, contentType: outType, extraction };
}

/** One-line human summary of an extraction, for tool text output. */
export function describeExtraction(e: ExtractionSummary): string {
    if (e.format === "raw") return "Format: raw";
    const parts = [`Format: ${e.format}`];
    if (e.title !== undefined) parts.push(`Title: ${e.title}`);
    if (e.inputBytes !== undefined && e.outputBytes !== undefined) {
        parts.push(
            `Size: ${e.outputBytes.toLocaleString("en-US")} of ${e.inputBytes.toLocaleString("en-US")} bytes (~${(e.outputTokensEstimate ?? 0).toLocaleString("en-US")} tokens, ${String(Math.round((e.reduction ?? 0) * 100))}% smaller)`
        );
    }
    if (e.selectorMatched === false) parts.push("Selector matched nothing");
    if (e.chunk !== undefined) {
        parts.push(
            `Chunk: ${String(e.chunk.index + 1)} of ${String(e.chunk.total)} (chunkIndex ${String(e.chunk.index)})`
        );
    }
    return parts.join("\n");
}
