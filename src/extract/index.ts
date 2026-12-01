/**
 * Content extraction pipeline for archived snapshots:
 * clean -> (optional CSS selector) -> Markdown/text -> (optional chunking).
 *
 * This is the single entry point tools use; each stage is also exported for
 * direct use and testing.
 */

import type { HTMLElement } from "node-html-parser";
import { cleanArchivedHtml, type CleanStats } from "./clean.ts";
import {
    byteLength,
    chunkText,
    estimateTokens,
    resolveBudget,
} from "./chunk.ts";
import { toMarkdown, toPlainText } from "./markdown.ts";

export { cleanArchivedHtml, unwrapWaybackUrl } from "./clean.ts";
export { chunkText, estimateTokens, byteLength } from "./chunk.ts";
export { toMarkdown, toPlainText } from "./markdown.ts";

export type ExtractFormat = "markdown" | "text" | "html";

export interface Heading {
    level: number;
    text: string;
    id?: string;
}

export interface ExtractOptions {
    format?: ExtractFormat;
    /** CSS selector; only matching elements are kept (in document order). */
    selector?: string;
    /**
     * Keep nav/header/footer/aside instead of stripping them. Defaults to
     * true when a selector is given, false otherwise.
     */
    keepBoilerplate?: boolean;
    /** Emit image references in Markdown. */
    includeImages?: boolean;
    /** Byte budget per chunk. */
    maxBytes?: number;
    /** Estimated-token budget per chunk. */
    maxTokens?: number;
    /** Zero-based chunk to return. Default 0. */
    chunkIndex?: number;
}

export interface ExtractResult {
    format: ExtractFormat;
    title: string | undefined;
    content: string;
    headings: Heading[];
    /** Selector given but matched nothing. Content is then empty. */
    selectorMatched: boolean | undefined;
    chunk: { index: number; total: number } | undefined;
    stats: CleanStats & {
        inputBytes: number;
        /** Bytes of the full extracted output, before chunking. */
        outputBytes: number;
        inputTokensEstimate: number;
        outputTokensEstimate: number;
        /** 1 - output/input, rounded to 3 places. */
        reduction: number;
    };
}

/** Selectors tried, in order, to find the main content when none is given. */
const MAIN_CONTENT_SELECTORS = [
    "#mw-content-text",
    "main",
    "[role=main]",
    "#content",
    ".post-content",
    ".entry-content",
];

function findMain(root: HTMLElement): HTMLElement {
    for (const selector of MAIN_CONTENT_SELECTORS) {
        const found = root.querySelector(selector);
        if (found !== null && found.text.trim().length > 200) {
            return found;
        }
    }
    // A single <article> is the content; several (an index page) are not.
    const articles = root.querySelectorAll("article");
    if (articles.length === 1 && articles[0] !== undefined) {
        return articles[0];
    }
    return root.querySelector("body") ?? root;
}

/** Collect h1-h6 headings in document order. */
export function extractHeadings(root: HTMLElement): Heading[] {
    return root
        .querySelectorAll("h1, h2, h3, h4, h5, h6")
        .map((h) => {
            const id =
                h.getAttribute("id") ??
                h.querySelector("[id]")?.getAttribute("id");
            const heading: Heading = {
                level: Number(h.rawTagName.slice(1)),
                text: h.text
                    .replace(/\s+/g, " ")
                    .replace(/\[edit\]$/i, "")
                    .trim(),
            };
            if (id !== undefined && id !== "") heading.id = id;
            return heading;
        })
        .filter((h) => h.text !== "");
}

/**
 * Wrap selected elements in a synthetic container so the converters treat
 * them as one document.
 */
function selectRoot(
    root: HTMLElement,
    selector: string
): HTMLElement | undefined {
    const matches = root.querySelectorAll(selector);
    if (matches.length === 0) return undefined;
    // Drop matches nested inside another match so content is not duplicated.
    const matched = new Set(matches);
    const top = matches.filter((m) => {
        for (let p = m.parentNode; p !== null; p = p.parentNode) {
            if (matched.has(p)) return false;
        }
        return true;
    });
    const container =
        cleanArchivedHtml("<div></div>").root.querySelector("div");
    if (container === null) return undefined;
    for (const m of top) container.appendChild(m.clone());
    return container;
}

export function extractContent(
    html: string,
    options: ExtractOptions = {}
): ExtractResult {
    const format = options.format ?? "markdown";
    // An explicit selector is a statement of what the caller wants, so chrome
    // is kept for it unless they say otherwise: selector "nav" must match.
    const hasSelector =
        options.selector !== undefined && options.selector.trim() !== "";
    const keepBoilerplate = options.keepBoilerplate ?? hasSelector;
    const cleaned = cleanArchivedHtml(html, { keepBoilerplate });

    let scope: HTMLElement | undefined;
    let selectorMatched: boolean | undefined;
    if (hasSelector && options.selector !== undefined) {
        scope = selectRoot(cleaned.root, options.selector);
        selectorMatched = scope !== undefined;
    } else {
        scope = findMain(cleaned.root);
    }

    let full = "";
    let headings: Heading[] = [];
    if (scope !== undefined) {
        headings = extractHeadings(scope);
        if (format === "html") {
            full = scope.toString();
        } else if (format === "text") {
            full = toPlainText(scope);
        } else {
            full = toMarkdown(
                scope,
                options.includeImages === undefined
                    ? {}
                    : { includeImages: options.includeImages }
            );
        }
    }

    const inputBytes = byteLength(html);
    const outputBytes = byteLength(full);
    let content = full;
    let chunk: ExtractResult["chunk"];
    const budget = resolveBudget({
        ...(options.maxBytes === undefined
            ? {}
            : { maxBytes: options.maxBytes }),
        ...(options.maxTokens === undefined
            ? {}
            : { maxTokens: options.maxTokens }),
    });
    if (budget !== undefined) {
        const chunks = chunkText(full, budget);
        const index = options.chunkIndex ?? 0;
        if (index < 0 || index >= chunks.length) {
            throw new RangeError(
                `chunkIndex ${String(index)} out of range: content has ${String(chunks.length)} chunk(s)`
            );
        }
        content = chunks[index] ?? "";
        chunk = { index, total: chunks.length };
    }

    return {
        format,
        title: cleaned.title,
        content,
        headings,
        selectorMatched,
        chunk,
        stats: {
            ...cleaned.stats,
            inputBytes,
            outputBytes,
            inputTokensEstimate: estimateTokens(html),
            outputTokensEstimate: estimateTokens(full),
            reduction:
                inputBytes === 0
                    ? 0
                    : Math.round((1 - outputBytes / inputBytes) * 1000) / 1000,
        },
    };
}
