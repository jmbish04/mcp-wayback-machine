/**
 * Convert a cleaned node-html-parser tree to compact Markdown.
 *
 * Deliberately small: headings, paragraphs, emphasis, code, links, images,
 * lists, blockquotes, tables and horizontal rules. Anything else is reduced
 * to its text. Output is tuned for LLM context, not round-tripping, so
 * whitespace is collapsed aggressively and empty structure is dropped.
 */

import { HTMLElement, NodeType, type Node } from "node-html-parser";
import { tagOf } from "./clean.ts";

export interface MarkdownOptions {
    /** Emit image references as `![alt](src)`. Default false: alt text only. */
    includeImages?: boolean;
    /** Emit link targets. Default true. */
    includeLinks?: boolean;
}

const BLOCK_TAGS = new Set([
    "p",
    "div",
    "section",
    "article",
    "main",
    "header",
    "figure",
    "figcaption",
    "dl",
    "dt",
    "dd",
    "address",
    "details",
    "summary",
    "center",
    "body",
    "html",
]);

const HEADING = /^h([1-6])$/;

function collapse(text: string): string {
    return text.replace(/[ \t\r\n\f\u00a0]+/g, " ");
}

/** Percent-encode characters that would end a Markdown link target early. */
function encodeLinkTarget(href: string): string {
    return href.replace(/[()\s]/g, (c) =>
        c === "(" ? "%28" : c === ")" ? "%29" : "%20"
    );
}

function escapeInline(text: string): string {
    // Escape only characters that would otherwise start Markdown structure.
    return text.replace(/([\\`*_[\]])/g, "\\$1");
}

class Converter {
    private readonly includeImages: boolean;
    private readonly includeLinks: boolean;

    constructor(options: MarkdownOptions) {
        this.includeImages = options.includeImages === true;
        this.includeLinks = options.includeLinks !== false;
    }

    inline(node: Node): string {
        if (node.nodeType === NodeType.TEXT_NODE) {
            return escapeInline(collapse(node.text));
        }
        if (!(node instanceof HTMLElement)) {
            return "";
        }
        const tag = node.rawTagName.toLowerCase();
        const inner = (): string =>
            node.childNodes.map((c) => this.inline(c)).join("");
        switch (tag) {
            case "br":
                return "\n";
            case "strong":
            case "b": {
                const t = inner().trim();
                return t === "" ? "" : `**${t}**`;
            }
            case "em":
            case "i": {
                const t = inner().trim();
                return t === "" ? "" : `*${t}*`;
            }
            case "code":
            case "kbd":
            case "samp": {
                const t = collapse(node.text).trim();
                return t === "" ? "" : `\`${t.replace(/`/g, "ˋ")}\``;
            }
            case "a": {
                const text = inner().trim();
                const href = node.getAttribute("href") ?? "";
                if (
                    !this.includeLinks ||
                    href === "" ||
                    href.startsWith("#") ||
                    /^javascript:/i.test(href)
                ) {
                    return text;
                }
                return text === ""
                    ? ""
                    : `[${text}](${encodeLinkTarget(href)})`;
            }
            case "img": {
                const alt = collapse(node.getAttribute("alt") ?? "").trim();
                if (!this.includeImages) {
                    return alt === "" ? "" : `[image: ${escapeInline(alt)}]`;
                }
                const src = node.getAttribute("src") ?? "";
                return src === "" ? "" : `![${escapeInline(alt)}](${src})`;
            }
            case "sup":
                return `^${inner()}`;
            default:
                return BLOCK_TAGS.has(tag) || HEADING.test(tag)
                    ? ` ${inner()} `
                    : inner();
        }
    }

    /** Render a node as a list of Markdown blocks. */
    blocks(node: Node): string[] {
        if (node.nodeType === NodeType.TEXT_NODE) {
            const t = escapeInline(collapse(node.text)).trim();
            return t === "" ? [] : [t];
        }
        if (!(node instanceof HTMLElement)) {
            return [];
        }
        const tag = tagOf(node);
        const heading = HEADING.exec(tag);
        if (heading?.[1] !== undefined) {
            const text = this.inlineText(node);
            return text === ""
                ? []
                : [`${"#".repeat(Number(heading[1]))} ${text}`];
        }
        switch (tag) {
            case "p":
            case "figcaption":
            case "dt":
            case "dd":
            case "summary": {
                const text = this.inlineText(node);
                return text === "" ? [] : [text];
            }
            case "pre": {
                const code = node.text.replace(/\n+$/, "");
                return code.trim() === "" ? [] : ["```\n" + code + "\n```"];
            }
            case "blockquote": {
                const inner = this.children(node);
                return inner.length === 0
                    ? []
                    : [
                          inner
                              .join("\n\n")
                              .split("\n")
                              .map((l) => `> ${l}`)
                              .join("\n"),
                      ];
            }
            case "ul":
            case "ol":
                return this.list(node, tag === "ol", 0);
            case "table":
                return this.table(node);
            case "hr":
                return ["---"];
            default:
                return this.mixed(node);
        }
    }

    private inlineText(node: HTMLElement): string {
        return node.childNodes
            .map((c) => this.inline(c))
            .join("")
            .split("\n")
            .map((l) => l.replace(/ {2,}/g, " ").trim())
            .join("\n")
            .trim();
    }

    private children(node: HTMLElement): string[] {
        return node.childNodes.flatMap((c) => this.blocks(c));
    }

    /**
     * A container that may hold both inline runs and blocks (e.g. a div with
     * bare text and a nested list). Consecutive inline children are joined
     * into one paragraph.
     */
    private mixed(node: HTMLElement): string[] {
        const out: string[] = [];
        let run = "";
        const flush = (): void => {
            const t = run.replace(/ {2,}/g, " ").trim();
            if (t !== "") out.push(t);
            run = "";
        };
        for (const child of node.childNodes) {
            if (this.isBlock(child)) {
                flush();
                out.push(...this.blocks(child));
            } else {
                run += this.inline(child);
            }
        }
        flush();
        return out;
    }

    private isBlock(node: Node): boolean {
        if (!(node instanceof HTMLElement)) return false;
        const tag = node.rawTagName.toLowerCase();
        return (
            BLOCK_TAGS.has(tag) ||
            HEADING.test(tag) ||
            [
                "pre",
                "blockquote",
                "ul",
                "ol",
                "table",
                "hr",
                "li",
                "nav",
                "footer",
                "aside",
            ].includes(tag)
        );
    }

    private list(node: HTMLElement, ordered: boolean, depth: number): string[] {
        const lines: string[] = [];
        let n = 1;
        for (const li of node.childNodes) {
            if (
                !(li instanceof HTMLElement) ||
                li.rawTagName.toLowerCase() !== "li"
            ) {
                continue;
            }
            const marker = ordered ? `${String(n++)}.` : "-";
            const indent = "  ".repeat(depth);
            let text = "";
            const nested: string[] = [];
            for (const c of li.childNodes) {
                if (
                    c instanceof HTMLElement &&
                    ["ul", "ol"].includes(c.rawTagName.toLowerCase())
                ) {
                    nested.push(
                        ...this.list(
                            c,
                            c.rawTagName.toLowerCase() === "ol",
                            depth + 1
                        )
                    );
                } else {
                    text += this.inline(c);
                }
            }
            text = text.replace(/\s+/g, " ").trim();
            if (text !== "") lines.push(`${indent}${marker} ${text}`);
            lines.push(...nested);
        }
        return depth === 0 && lines.length > 0 ? [lines.join("\n")] : lines;
    }

    private table(node: HTMLElement): string[] {
        const rows = node
            .querySelectorAll("tr")
            .map((tr) =>
                tr
                    .querySelectorAll("th, td")
                    .map((cell) =>
                        this.inlineText(cell)
                            .replace(/\n/g, " ")
                            .replace(/\|/g, "\\|")
                    )
            )
            .filter((cells) => cells.some((c) => c !== ""));
        const width = Math.max(0, ...rows.map((r) => r.length));
        if (rows.length === 0 || width === 0) return [];
        const pad = (r: string[]): string[] => [
            ...r,
            ...Array<string>(width - r.length).fill(""),
        ];
        const [head, ...body] = rows.map(pad);
        const lines = [
            `| ${(head ?? []).join(" | ")} |`,
            `| ${Array<string>(width).fill("---").join(" | ")} |`,
            ...body.map((r) => `| ${r.join(" | ")} |`),
        ];
        return [lines.join("\n")];
    }
}

/** Convert an element (usually the cleaned document) to Markdown. */
export function toMarkdown(
    root: HTMLElement,
    options: MarkdownOptions = {}
): string {
    const blocks = new Converter(options).blocks(root);
    return blocks
        .join("\n\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** Plain text: Markdown with link targets and formatting markers removed. */
export function toPlainText(root: HTMLElement): string {
    return toMarkdown(root, { includeLinks: false })
        .replace(/\\([\\`*_[\]])/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/(^|\s)\*([^*\n]+)\*/g, "$1$2")
        .replace(/^#{1,6} /gm, "")
        .replace(/^```\n?|\n?```$/gm, "");
}
