/**
 * Split extracted text into bounded chunks so a large snapshot can be read
 * page by page instead of being truncated.
 *
 * Token counts are an estimate (UTF-8 bytes / 4), stated as such in every
 * response. Chunks break on paragraph boundaries, then line boundaries, and
 * only split inside a line when a single line exceeds the budget.
 */

const encoder = new TextEncoder();

/** Bytes per estimated token. The usual heuristic for English text. */
export const BYTES_PER_TOKEN = 4;

export function byteLength(text: string): number {
    return encoder.encode(text).length;
}

export function estimateTokens(text: string): number {
    return Math.ceil(byteLength(text) / BYTES_PER_TOKEN);
}

export interface ChunkOptions {
    /** Maximum UTF-8 bytes per chunk. */
    maxBytes?: number;
    /** Maximum estimated tokens per chunk (converted to bytes). */
    maxTokens?: number;
}

/** Resolve the byte budget; the smaller limit wins when both are given. */
export function resolveBudget(options: ChunkOptions): number | undefined {
    const limits: number[] = [];
    if (options.maxBytes !== undefined) limits.push(options.maxBytes);
    if (options.maxTokens !== undefined)
        limits.push(options.maxTokens * BYTES_PER_TOKEN);
    return limits.length === 0 ? undefined : Math.min(...limits);
}

/** Hard-split one oversized piece at code-point boundaries. */
function splitOversized(piece: string, budget: number): string[] {
    const out: string[] = [];
    let current = "";
    let size = 0;
    for (const ch of piece) {
        const n = byteLength(ch);
        if (size + n > budget && current !== "") {
            out.push(current);
            current = "";
            size = 0;
        }
        current += ch;
        size += n;
    }
    if (current !== "") out.push(current);
    return out;
}

/**
 * Split text into chunks no larger than `budget` bytes. Returns the input as
 * one chunk when it already fits.
 */
export function chunkText(text: string, budget: number): string[] {
    if (budget <= 0) {
        throw new RangeError("chunk budget must be positive");
    }
    if (byteLength(text) <= budget) {
        return [text];
    }
    const units = text
        .split(/\n{2,}/)
        .flatMap((para) =>
            byteLength(para) <= budget
                ? [para]
                : para
                      .split("\n")
                      .flatMap((line) =>
                          byteLength(line) <= budget
                              ? [line]
                              : splitOversized(line, budget)
                      )
        );

    // Keep a heading with the block that follows it, so a chunk never ends
    // on an orphaned heading.
    const merged: string[] = [];
    for (let i = 0; i < units.length; i++) {
        const unit = units[i] ?? "";
        const next = units[i + 1];
        if (
            /^#{1,6} /.test(unit) &&
            next !== undefined &&
            byteLength(`${unit}\n\n${next}`) <= budget
        ) {
            merged.push(`${unit}\n\n${next}`);
            i++;
        } else {
            merged.push(unit);
        }
    }

    const chunks: string[] = [];
    let current = "";
    for (const unit of merged) {
        const candidate = current === "" ? unit : `${current}\n\n${unit}`;
        if (byteLength(candidate) <= budget) {
            current = candidate;
        } else {
            if (current !== "") chunks.push(current);
            current = unit;
        }
    }
    if (current !== "") chunks.push(current);
    return chunks;
}
