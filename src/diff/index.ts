/**
 * Semantic diff (M3), implementing src/contracts/diff.ts:
 * toBlocks -> diffBlocks -> renderDiff. Pure and deterministic.
 */

import type {
    DiffOptions,
    RenderOptions,
    RenderedDiff,
    SemanticDiff,
} from "../contracts/diff.ts";
import { toBlocks } from "./blocks.ts";
import { renderDiff } from "./render.ts";
import { diffBlocks } from "./semantic.ts";

export { toBlocks, normaliseInline, normaliseLink } from "./blocks.ts";
export {
    diffBlocks,
    diffWords,
    wordSimilarity,
    tokenizeWords,
} from "./semantic.ts";
export { renderDiff, fenceUntrusted, fenceNonce } from "./render.ts";

export interface TextDiff {
    diff: SemanticDiff;
    rendered: RenderedDiff;
}

/** Diff two Markdown or text documents end to end. */
export function diffTexts(
    before: string,
    after: string,
    options: {
        diff?: Partial<DiffOptions>;
        render?: Partial<RenderOptions>;
    } = {}
): TextDiff {
    const diff = diffBlocks(toBlocks(before), toBlocks(after), options.diff);
    return { diff, rendered: renderDiff(diff, options.render) };
}
