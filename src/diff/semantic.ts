/**
 * DiffBlocks: Myers over blocks, delete/insert runs paired into `replace`,
 * then a word diff inside each replaced pair (contracts.md section 5).
 *
 * Symmetric by construction: the two sides are put in a canonical order
 * before diffing and the result is mirrored back, so swapping the inputs
 * swaps the inserted and deleted counts exactly.
 */

import {
    DEFAULT_DIFF_OPTIONS,
    type Block,
    type DiffBlocks,
    type DiffOp,
    type DiffOptions,
    type SemanticDiff,
    type WordSegment,
} from "../contracts/diff.ts";
import { internKeys, myers } from "./myers.ts";

const blockKey = (b: Block): string => `${b.kind}\u0000${b.text}`;

/** Indexed read that fails loudly instead of yielding undefined. */
function at<T>(list: readonly T[], index: number): T {
    const item = list[index];
    if (item === undefined)
        throw new RangeError(`diff index ${String(index)} out of range`);
    return item;
}

/** Words plus the whitespace between them, so joining rebuilds the text. */
export function tokenizeWords(text: string): string[] {
    return text.match(/\s+|[^\s]+/g) ?? [];
}

/** Dice coefficient over the word multisets of two texts, 0..1. */
export function wordSimilarity(a: string, b: string): number {
    const wa = a.split(/\s+/).filter((w) => w !== "");
    const wb = b.split(/\s+/).filter((w) => w !== "");
    if (wa.length === 0 && wb.length === 0) return 1;
    const counts = new Map<string, number>();
    for (const w of wa) counts.set(w, (counts.get(w) ?? 0) + 1);
    let shared = 0;
    for (const w of wb) {
        const n = counts.get(w) ?? 0;
        if (n > 0) {
            shared++;
            counts.set(w, n - 1);
        }
    }
    return (2 * shared) / (wa.length + wb.length);
}

/** Word-level diff of two texts as merged runs. */
export function diffWords(
    before: string,
    after: string,
    maxEdits: number
): WordSegment[] {
    const ta = tokenizeWords(before);
    const tb = tokenizeWords(after);
    const [ia, ib] = internKeys(ta, tb);
    const { edits } = myers(ia, ib, maxEdits);
    const out: WordSegment[] = [];
    for (const e of edits) {
        const text =
            e.kind === "insert" ? (tb[e.bIndex] ?? "") : (ta[e.aIndex] ?? "");
        if (text === "") continue;
        const last = out[out.length - 1];
        if (last?.op === e.kind) last.text += text;
        else out.push({ op: e.kind, text });
    }
    return out;
}

function compareBlockLists(a: readonly Block[], b: readonly Block[]): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        const ka = blockKey(at(a, i));
        const kb = blockKey(at(b, i));
        if (ka !== kb) return ka < kb ? -1 : 1;
    }
    return a.length - b.length;
}

/**
 * Move each delete ahead of an insert that immediately precedes it. Both
 * projections are unchanged by swapping an adjacent insert/delete pair, and
 * the result reads deletes-first whichever side was diffed.
 */
function deletesFirst<T>(
    items: T[],
    isInsert: (t: T) => boolean,
    isDelete: (t: T) => boolean
): T[] {
    const out = items.slice();
    let swapped = true;
    while (swapped) {
        swapped = false;
        for (let i = 0; i + 1 < out.length; i++) {
            const x = out[i];
            const y = out[i + 1];
            if (
                x !== undefined &&
                y !== undefined &&
                isInsert(x) &&
                isDelete(y)
            ) {
                out[i] = y;
                out[i + 1] = x;
                swapped = true;
            }
        }
    }
    return out;
}

function mergeWords(words: WordSegment[]): WordSegment[] {
    const out: WordSegment[] = [];
    for (const w of words) {
        const last = out[out.length - 1];
        if (last?.op === w.op) last.text += w.text;
        else out.push({ ...w });
    }
    return out;
}

function mirror(diff: SemanticDiff): SemanticDiff {
    const flip = (w: WordSegment): WordSegment =>
        w.op === "equal"
            ? w
            : { op: w.op === "insert" ? "delete" : "insert", text: w.text };
    return {
        identical: diff.identical,
        coarse: diff.coarse,
        stats: {
            equal: diff.stats.equal,
            inserted: diff.stats.deleted,
            deleted: diff.stats.inserted,
            replaced: diff.stats.replaced,
        },
        ops: deletesFirst(
            diff.ops.map((o): DiffOp => {
                switch (o.op) {
                    case "insert":
                        return { op: "delete", block: o.block };
                    case "delete":
                        return { op: "insert", block: o.block };
                    case "replace":
                        return {
                            op: "replace",
                            before: o.after,
                            after: o.before,
                            words: mergeWords(
                                deletesFirst(
                                    o.words.map(flip),
                                    (w) => w.op === "insert",
                                    (w) => w.op === "delete"
                                )
                            ),
                        };
                    default:
                        return o;
                }
            }),
            (o) => o.op === "insert",
            (o) => o.op === "delete"
        ),
    };
}

/**
 * Pair the k-th delete with the k-th insert of a run when kinds match and
 * similarity reaches the threshold. Positional pairing is symmetric and
 * keeps both sides in order.
 */
function pairRun(
    deletes: Block[],
    inserts: Block[],
    options: DiffOptions,
    out: DiffOp[]
): void {
    const pairs = Math.min(deletes.length, inserts.length);
    const paired: boolean[] = [];
    for (let k = 0; k < pairs; k++) {
        const d = at(deletes, k);
        const i = at(inserts, k);
        paired.push(
            d.kind === i.kind &&
                wordSimilarity(d.text, i.text) >= options.replaceThreshold
        );
    }
    // Emit in order: unpaired deletes and inserts around each replace.
    let di = 0;
    let ii = 0;
    for (let k = 0; k < pairs; k++) {
        if (paired[k] !== true) continue;
        for (; di < k; di++) out.push({ op: "delete", block: at(deletes, di) });
        for (; ii < k; ii++) out.push({ op: "insert", block: at(inserts, ii) });
        const before = at(deletes, k);
        const after = at(inserts, k);
        out.push({
            op: "replace",
            before,
            after,
            words: diffWords(before.text, after.text, options.maxEdits),
        });
        di = k + 1;
        ii = k + 1;
    }
    for (; di < deletes.length; di++)
        out.push({ op: "delete", block: at(deletes, di) });
    for (; ii < inserts.length; ii++)
        out.push({ op: "insert", block: at(inserts, ii) });
}

function diffOriented(
    before: readonly Block[],
    after: readonly Block[],
    options: DiffOptions,
    /** Which side an equal op's block is taken from (the caller's `after`). */
    equalFrom: "before" | "after"
): SemanticDiff {
    const [ia, ib] = internKeys(before.map(blockKey), after.map(blockKey));
    const { edits, coarse } = myers(ia, ib, options.maxEdits);

    const ops: DiffOp[] = [];
    let deletes: Block[] = [];
    let inserts: Block[] = [];
    const flush = (): void => {
        if (deletes.length > 0 || inserts.length > 0)
            pairRun(deletes, inserts, options, ops);
        deletes = [];
        inserts = [];
    };
    for (const e of edits) {
        if (e.kind === "equal") {
            flush();
            // An equal op carries the caller's `after` block (its section may differ).
            ops.push({
                op: "equal",
                block:
                    equalFrom === "after"
                        ? at(after, e.bIndex)
                        : at(before, e.aIndex),
            });
        } else if (e.kind === "delete") {
            deletes.push(at(before, e.aIndex));
        } else {
            inserts.push(at(after, e.bIndex));
        }
    }
    flush();

    const stats = { equal: 0, inserted: 0, deleted: 0, replaced: 0 };
    for (const o of ops) {
        if (o.op === "equal") stats.equal++;
        else if (o.op === "insert") stats.inserted++;
        else if (o.op === "delete") stats.deleted++;
        else stats.replaced++;
    }
    return {
        identical: stats.inserted + stats.deleted + stats.replaced === 0,
        stats,
        ops,
        coarse,
    };
}

export const diffBlocks: DiffBlocks = (before, after, options) => {
    const resolved: DiffOptions = { ...DEFAULT_DIFF_OPTIONS, ...options };
    return compareBlockLists(before, after) <= 0
        ? diffOriented(before, after, resolved, "after")
        : mirror(diffOriented(after, before, resolved, "before"));
};
