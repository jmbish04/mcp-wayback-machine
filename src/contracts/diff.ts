/**
 * Semantic diff contract (M3).
 *
 * A pure, deterministic function over normalised text blocks. It does no I/O
 * and never sees raw HTML: M2's extractor produces the Markdown first.
 *
 * Contract: docs/architecture/contracts.md, section 5.
 */

import * as z from "zod";

export const BLOCK_KINDS = [
    "heading",
    "paragraph",
    "list_item",
    "quote",
    "code",
    "table_row",
] as const;

/** One comparable unit. `text` is normalised and never empty. */
export const Block = z.object({
    kind: z.enum(BLOCK_KINDS),
    text: z.string().min(1),
    /** Enclosing headings, outermost first. Display only: not compared. */
    section: z.array(z.string()),
});
export type Block = z.output<typeof Block>;

/** A word run inside a replaced block. */
export const WordSegment = z.object({
    op: z.enum(["equal", "insert", "delete"]),
    text: z.string().min(1),
});
export type WordSegment = z.output<typeof WordSegment>;

export const DiffOp = z.discriminatedUnion("op", [
    z.object({ op: z.literal("equal"), block: Block }),
    z.object({ op: z.literal("insert"), block: Block }),
    z.object({ op: z.literal("delete"), block: Block }),
    z.object({
        op: z.literal("replace"),
        before: Block,
        after: Block,
        words: z.array(WordSegment),
    }),
]);
export type DiffOp = z.output<typeof DiffOp>;

export const DiffStats = z.object({
    equal: z.int().nonnegative(),
    inserted: z.int().nonnegative(),
    deleted: z.int().nonnegative(),
    replaced: z.int().nonnegative(),
});
export type DiffStats = z.output<typeof DiffStats>;

export const SemanticDiff = z.object({
    identical: z.boolean(),
    /** Counts for the whole diff, whatever rendering later drops. */
    stats: DiffStats,
    ops: z.array(DiffOp),
    /** True when the edit limit forced a coarse, still correct, diff. */
    coarse: z.boolean(),
});
export type SemanticDiff = z.output<typeof SemanticDiff>;

export interface DiffOptions {
    /** Edit distance above which the diff goes coarse. */
    readonly maxEdits: number;
    /** Word-level similarity (0 to 1) at which delete+insert pair up. */
    readonly replaceThreshold: number;
}

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
    maxEdits: 2_000,
    replaceThreshold: 0.5,
};

/** Markdown or plain text in, comparable blocks out. */
export type ToBlocks = (markdown: string) => readonly Block[];

export type DiffBlocks = (
    before: readonly Block[],
    after: readonly Block[],
    options?: Partial<DiffOptions>
) => SemanticDiff;

export interface RenderOptions {
    readonly maxChars: number;
    /** Equal blocks kept each side of a change. */
    readonly context: number;
}

export const DEFAULT_RENDER_OPTIONS: RenderOptions = {
    maxChars: 40_000,
    context: 1,
};

export interface RenderedDiff {
    readonly text: string;
    readonly truncated: boolean;
    /** Changed ops left out of `text`. Non-zero exactly when truncated. */
    readonly omittedChanges: number;
}

/** Text for the model, inside the untrusted-content fence. */
export type RenderDiff = (
    diff: SemanticDiff,
    options?: Partial<RenderOptions>
) => RenderedDiff;

/** Two blocks are equal when kind and text match. */
export function sameBlock(a: Block, b: Block): boolean {
    return a.kind === b.kind && a.text === b.text;
}

/** The `before` side of a diff. Must equal the input for every diff. */
export function projectBefore(ops: readonly DiffOp[]): readonly Block[] {
    return ops.flatMap((o) => {
        if (o.op === "insert") return [];
        return [o.op === "replace" ? o.before : o.block];
    });
}

/** The `after` side of a diff. Must equal the input for every diff. */
export function projectAfter(ops: readonly DiffOp[]): readonly Block[] {
    return ops.flatMap((o) => {
        if (o.op === "delete") return [];
        return [o.op === "replace" ? o.after : o.block];
    });
}

/** Join a replace op's word segments back into one side's text. */
export function projectWords(
    words: readonly WordSegment[],
    side: "before" | "after"
): string {
    const dropped = side === "before" ? "insert" : "delete";
    return words
        .filter((w) => w.op !== dropped)
        .map((w) => w.text)
        .join("");
}
