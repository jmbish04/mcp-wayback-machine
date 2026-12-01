/**
 * Semantic diff of two snapshot texts (normally the Markdown produced by
 * src/extract), returned as compact unified-diff hunks plus summary stats.
 *
 * Comparing Markdown instead of raw HTML means markup churn (class names,
 * script hashes, Wayback rewrite timestamps) does not show up as change.
 * Only lines whose readable text changed are reported.
 */

import { diffLines, structuredPatch } from "diff";
import { byteLength } from "../extract/chunk.ts";

export interface DiffOptions {
    /** Unchanged lines shown around each change. Default 2. */
    context?: number;
    /** Cap on the rendered diff, in UTF-8 bytes. Default 60,000. */
    maxBytes?: number;
    /** Give up on pathological inputs after this many ms. Default 3,000. */
    timeoutMs?: number;
}

export interface DiffStats {
    linesAdded: number;
    linesRemoved: number;
    linesUnchanged: number;
    hunks: number;
    /** Share of lines unchanged, 0..1, rounded to 3 places. */
    similarity: number;
}

export interface DiffResult {
    identical: boolean;
    /** Unified-diff hunks (`@@ -a,b +c,d @@` headers, `+`/`-`/` ` lines). */
    diff: string;
    truncated: boolean;
    /** The diff could not be computed in time; stats are absent. */
    timedOut: boolean;
    stats: DiffStats | undefined;
}

export const DEFAULT_DIFF_BYTES = 60_000;

/** Normalise text so whitespace-only edits are not reported as change. */
export function normaliseForDiff(text: string): string {
    return text
        .split("\n")
        .map((l) => l.replace(/[ \t]+/g, " ").trimEnd())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .concat("\n");
}

function countLines(value: string): number {
    if (value === "") return 0;
    return value.endsWith("\n")
        ? value.split("\n").length - 1
        : value.split("\n").length;
}

function truncateToBytes(
    text: string,
    maxBytes: number
): { text: string; truncated: boolean } {
    if (byteLength(text) <= maxBytes) return { text, truncated: false };
    const lines = text.split("\n");
    const kept: string[] = [];
    let size = 0;
    for (const line of lines) {
        const n = byteLength(line) + 1;
        if (size + n > maxBytes) break;
        kept.push(line);
        size += n;
    }
    return { text: kept.join("\n"), truncated: true };
}

export function diffTexts(
    a: string,
    b: string,
    options: DiffOptions = {}
): DiffResult {
    const context = options.context ?? 2;
    const maxBytes = options.maxBytes ?? DEFAULT_DIFF_BYTES;
    const timeout = options.timeoutMs ?? 3_000;
    const left = normaliseForDiff(a);
    const right = normaliseForDiff(b);

    if (left === right) {
        const lines = countLines(left);
        return {
            identical: true,
            diff: "",
            truncated: false,
            timedOut: false,
            stats: {
                linesAdded: 0,
                linesRemoved: 0,
                linesUnchanged: lines,
                hunks: 0,
                similarity: 1,
            },
        };
    }

    const changes = diffLines(left, right, { timeout });
    const patch = structuredPatch("a", "b", left, right, undefined, undefined, {
        context,
        timeout,
    });
    if (changes === undefined || patch === undefined) {
        return {
            identical: false,
            diff: "",
            truncated: false,
            timedOut: true,
            stats: undefined,
        };
    }

    let linesAdded = 0;
    let linesRemoved = 0;
    let linesUnchanged = 0;
    for (const change of changes) {
        const n = change.count;
        if (change.added) linesAdded += n;
        else if (change.removed) linesRemoved += n;
        else linesUnchanged += n;
    }
    const total = linesUnchanged + Math.max(linesAdded, linesRemoved);

    const rendered = patch.hunks
        .map((h) =>
            [
                `@@ -${String(h.oldStart)},${String(h.oldLines)} +${String(h.newStart)},${String(h.newLines)} @@`,
                ...h.lines.filter((l) => !l.startsWith("\\")),
            ].join("\n")
        )
        .join("\n");
    const { text, truncated } = truncateToBytes(rendered, maxBytes);

    return {
        identical: false,
        diff: text,
        truncated,
        timedOut: false,
        stats: {
            linesAdded,
            linesRemoved,
            linesUnchanged,
            hunks: patch.hunks.length,
            similarity:
                total === 0
                    ? 1
                    : Math.round((linesUnchanged / total) * 1000) / 1000,
        },
    };
}
