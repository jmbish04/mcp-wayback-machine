/**
 * ToBlocks: Markdown (from src/extract) or plain text -> comparable blocks.
 *
 * Normalisation (contracts.md section 5, rule 1): Unicode NFC, whitespace
 * collapsed outside code, tracking parameters and Wayback prefixes removed
 * from link targets, empty blocks dropped. `section` records the enclosing
 * headings for display only.
 */

import type { Block, ToBlocks } from "../contracts/diff.ts";
import { unwrapWaybackUrl } from "../extract/clean.ts";

const TRACKING_PARAM =
    /^(?:utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl|igshid|yclid|ref_src)$/i;

/** Remove the Wayback prefix and tracking parameters from one URL. */
export function normaliseLink(url: string): string {
    const unwrapped = unwrapWaybackUrl(url);
    let parsed: URL;
    try {
        parsed = new URL(unwrapped);
    } catch {
        return unwrapped;
    }
    const keys = [...parsed.searchParams.keys()];
    if (!keys.some((k) => TRACKING_PARAM.test(k))) return unwrapped;
    for (const key of keys) {
        if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
}

/** Normalise inline Markdown text: NFC, links cleaned, whitespace collapsed. */
export function normaliseInline(text: string): string {
    return text
        .normalize("NFC")
        .replace(
            /\]\(([^)\s]+)\)/g,
            (_m, url: string) => `](${normaliseLink(url)})`
        )
        .replace(
            /https?:\/\/web\.archive\.org\/web\/\d{1,14}(?:[a-z]{2}_)?\/\S+/gi,
            (u) => normaliseLink(u)
        )
        .replace(/\s+/g, " ")
        .trim();
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;
const TABLE_ROW = /^\|.*\|\s*$/;
const TABLE_RULE = /^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;
const FENCE = /^(```|~~~)/;

export const toBlocks: ToBlocks = (markdown) => {
    const blocks: Block[] = [];
    const headings: { level: number; text: string }[] = [];
    const lines = markdown.normalize("NFC").replace(/\r\n?/g, "\n").split("\n");
    let paragraph: string[] = [];

    const section = (): string[] => headings.map((h) => h.text);
    const push = (kind: Block["kind"], raw: string, normalise = true): void => {
        const text = normalise ? normaliseInline(raw) : raw;
        if (text.trim() !== "") blocks.push({ kind, text, section: section() });
    };
    const flushParagraph = (): void => {
        if (paragraph.length > 0) push("paragraph", paragraph.join(" "));
        paragraph = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const fence = FENCE.exec(line.trim());
        if (fence !== null) {
            flushParagraph();
            const marker = fence[1] ?? "```";
            const body: string[] = [];
            i++;
            while (
                i < lines.length &&
                !(lines[i] ?? "").trim().startsWith(marker)
            ) {
                body.push(lines[i] ?? "");
                i++;
            }
            // Code keeps its internal whitespace; only trailing space is noise.
            push(
                "code",
                body
                    .map((l) => l.trimEnd())
                    .join("\n")
                    .replace(/^\n+|\n+$/g, ""),
                false
            );
            continue;
        }
        if (line.trim() === "") {
            flushParagraph();
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading !== null) {
            flushParagraph();
            const level = (heading[1] ?? "#").length;
            const text = normaliseInline(heading[2] ?? "");
            // A heading's own section is its parents, so close siblings first.
            while (
                headings.length > 0 &&
                (headings[headings.length - 1]?.level ?? 0) >= level
            )
                headings.pop();
            push("heading", text);
            if (text !== "") headings.push({ level, text });
            continue;
        }
        if (TABLE_ROW.test(line)) {
            flushParagraph();
            if (!TABLE_RULE.test(line)) push("table_row", line.trim());
            continue;
        }
        const quote = QUOTE.exec(line);
        if (quote !== null) {
            flushParagraph();
            push("quote", quote[1] ?? "");
            continue;
        }
        const item = LIST_ITEM.exec(line);
        if (item !== null) {
            flushParagraph();
            push("list_item", item[2] ?? "");
            continue;
        }
        paragraph.push(line);
    }
    flushParagraph();
    return blocks;
};
