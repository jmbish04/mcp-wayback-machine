/**
 * Myers O(ND) shortest edit script over two integer sequences, with an
 * edit limit.
 *
 * Inputs are integer ids (equal values mean equal items) so comparisons are
 * cheap. Past `maxEdits` the search stops and the caller falls back to a
 * coarse diff: common prefix and suffix kept, the middle emitted as deletes
 * then inserts. That fallback is still a correct edit script, just not a
 * minimal one.
 */

export type EditKind = "equal" | "delete" | "insert";

export interface Edit {
    kind: EditKind;
    /** Index into `a` (equal, delete) or `b` (insert). */
    aIndex: number;
    bIndex: number;
}

export interface EditScript {
    edits: Edit[];
    coarse: boolean;
}

function coarseMiddle(
    out: Edit[],
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number
): void {
    for (let i = aStart; i < aEnd; i++)
        out.push({ kind: "delete", aIndex: i, bIndex: bStart });
    for (let j = bStart; j < bEnd; j++)
        out.push({ kind: "insert", aIndex: aEnd, bIndex: j });
}

/**
 * Compute an edit script turning `a` into `b`.
 * Deletes are preferred over inserts at equal cost, so output is
 * deterministic for a given input order.
 */
export function myers(
    a: readonly number[],
    b: readonly number[],
    maxEdits: number
): EditScript {
    // Trim the common prefix and suffix first: cheap, and usually most of a page.
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start])
        start++;
    let aEnd = a.length;
    let bEnd = b.length;
    while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
        aEnd--;
        bEnd--;
    }

    const edits: Edit[] = [];
    for (let i = 0; i < start; i++)
        edits.push({ kind: "equal", aIndex: i, bIndex: i });

    const n = aEnd - start;
    const m = bEnd - start;
    const suffix = (): void => {
        for (let i = aEnd, j = bEnd; i < a.length; i++, j++) {
            edits.push({ kind: "equal", aIndex: i, bIndex: j });
        }
    };

    if (n === 0 || m === 0) {
        coarseMiddle(edits, start, aEnd, start, bEnd);
        suffix();
        return { edits, coarse: false };
    }

    const limit = Math.min(n + m, Math.max(0, maxEdits));
    const offset = limit + 1;
    // v[k + offset] = furthest x on diagonal k. One snapshot per d for backtracking.
    const v = new Int32Array(2 * limit + 3);
    const trace: Int32Array[] = [];
    let found = -1;

    outer: for (let d = 0; d <= limit; d++) {
        // Keep only diagonals -d..d of the previous round.
        trace.push(v.slice(offset - d - 1, offset + d + 2));
        for (let k = -d; k <= d; k += 2) {
            let x: number;
            const down =
                k === -d ||
                (k !== d &&
                    (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0));
            x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1;
            let y = x - k;
            while (x < n && y < m && a[start + x] === b[start + y]) {
                x++;
                y++;
            }
            v[offset + k] = x;
            if (x >= n && y >= m) {
                found = d;
                break outer;
            }
        }
    }

    if (found < 0) {
        coarseMiddle(edits, start, aEnd, start, bEnd);
        suffix();
        return { edits, coarse: true };
    }

    // Backtrack from (n, m) through the saved snapshots.
    const middle: Edit[] = [];
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
        const snap = trace[d] ?? new Int32Array(0);
        // snap index for diagonal k is k + d + 1 (it covers -d-1 .. d+1).
        const at = (k: number): number => snap[k + d + 1] ?? 0;
        const k = x - y;
        const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
        const prevK = down ? k + 1 : k - 1;
        const prevX = at(prevK);
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
            x--;
            y--;
            middle.push({
                kind: "equal",
                aIndex: start + x,
                bIndex: start + y,
            });
        }
        if (down) {
            y--;
            middle.push({
                kind: "insert",
                aIndex: start + x,
                bIndex: start + y,
            });
        } else {
            x--;
            middle.push({
                kind: "delete",
                aIndex: start + x,
                bIndex: start + y,
            });
        }
    }
    while (x > 0 && y > 0) {
        x--;
        y--;
        middle.push({ kind: "equal", aIndex: start + x, bIndex: start + y });
    }
    middle.reverse();
    edits.push(...middle);
    suffix();
    return { edits, coarse: false };
}

/** Map arbitrary keys to dense integer ids shared across both sequences. */
export function internKeys(
    a: readonly string[],
    b: readonly string[]
): [number[], number[]] {
    const ids = new Map<string, number>();
    const id = (key: string): number => {
        let n = ids.get(key);
        if (n === undefined) {
            n = ids.size;
            ids.set(key, n);
        }
        return n;
    };
    return [a.map(id), b.map(id)];
}
