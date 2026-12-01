/**
 * RenderDiff: model-facing text for a SemanticDiff, plus the nonce fence
 * that wraps untrusted archived text (contracts.md section 5, rules 4-5).
 *
 * Format, one block per entry:
 *   § Section > Subsection      when the enclosing headings change
 *     unchanged context block
 *   - deleted block
 *   + inserted block
 *   ~ replaced block with [-old words-]{+new words+}
 *   … 12 unchanged blocks
 */

import {
    DEFAULT_RENDER_OPTIONS,
    type Block,
    type DiffOp,
    type RenderDiff,
    type RenderOptions,
    type WordSegment,
} from "../contracts/diff.ts";

const KIND_LABEL: Record<Block["kind"], string> = {
    heading: "heading",
    paragraph: "",
    list_item: "item",
    quote: "quote",
    code: "code",
    table_row: "row",
};

function indentRest(text: string): string {
    return text.replace(/\n/g, "\n  ");
}

function label(block: Block): string {
    const kind = KIND_LABEL[block.kind];
    return kind === "" ? "" : `(${kind}) `;
}

function renderWords(words: readonly WordSegment[]): string {
    return words
        .map((w) =>
            w.op === "equal"
                ? w.text
                : w.op === "delete"
                  ? `[-${w.text}-]`
                  : `{+${w.text}+}`
        )
        .join("");
}

function sectionOf(op: DiffOp): readonly string[] {
    return op.op === "replace" ? op.after.section : op.block.section;
}

function line(op: DiffOp): string {
    switch (op.op) {
        case "equal":
            return `  ${label(op.block)}${indentRest(op.block.text)}`;
        case "delete":
            return `- ${label(op.block)}${indentRest(op.block.text)}`;
        case "insert":
            return `+ ${label(op.block)}${indentRest(op.block.text)}`;
        case "replace":
            return `~ ${label(op.after)}${indentRest(renderWords(op.words))}`;
    }
}

/** Space kept free for the omission note, so the text never exceeds maxChars. */
const NOTE_RESERVE = 80;

export const renderDiff: RenderDiff = (diff, options) => {
    const { maxChars, context }: RenderOptions = {
        ...DEFAULT_RENDER_OPTIONS,
        ...options,
    };
    const ops = diff.ops;
    const changed = ops.map((o) => o.op !== "equal");
    const totalChanges = changed.filter(Boolean).length;

    // Mark equal ops within `context` of a change as visible.
    const visible = changed.slice();
    for (let i = 0; i < ops.length; i++) {
        if (!changed[i]) continue;
        for (
            let j = Math.max(0, i - context);
            j <= Math.min(ops.length - 1, i + context);
            j++
        )
            visible[j] = true;
    }

    const out: string[] = [];
    let size = 0;
    let shownChanges = 0;
    let truncated = false;
    let lastSection = "";
    let skipped = 0;
    const budget = Math.max(0, maxChars - NOTE_RESERVE);
    const add = (text: string): boolean => {
        const cost = text.length + (out.length === 0 ? 0 : 1);
        if (size + cost > budget) return false;
        out.push(text);
        size += cost;
        return true;
    };

    for (let i = 0; i < ops.length && !truncated; i++) {
        const op = ops[i];
        if (op === undefined) continue;
        if (visible[i] !== true) {
            skipped++;
            continue;
        }
        const lines: string[] = [];
        if (skipped > 0) {
            lines.push(
                `… ${skipped.toLocaleString("en-US")} unchanged block${skipped === 1 ? "" : "s"}`
            );
            skipped = 0;
        }
        const section = sectionOf(op).join(" > ");
        if (section !== "" && section !== lastSection)
            lines.push(`§ ${section}`);
        lines.push(line(op));
        const entry = lines.join("\n");
        if (
            changed[i] === true &&
            shownChanges === 0 &&
            entry.length > budget
        ) {
            // The first change alone is too big: show a clipped copy rather
            // than nothing. It still counts as omitted, so `truncated` holds.
            out.push(`${entry.slice(0, Math.max(0, budget - 1))}…`);
            size = budget;
            truncated = true;
            continue;
        }
        if (add(entry)) {
            lastSection = section === "" ? lastSection : section;
            // Blocks after a heading sit in its section; do not announce it again.
            const block = op.op === "replace" ? op.after : op.block;
            if (block.kind === "heading")
                lastSection = [...block.section, block.text].join(" > ");
            if (changed[i] === true) shownChanges++;
        } else if (changed[i] === true) {
            truncated = true;
        }
        // An equal context line that does not fit is dropped silently.
    }

    const omittedChanges = totalChanges - shownChanges;
    if (omittedChanges > 0) {
        truncated = true;
        out.push(
            `… ${omittedChanges.toLocaleString("en-US")} more change${omittedChanges === 1 ? "" : "s"} not shown`
        );
    } else {
        truncated = false;
    }
    return { text: out.join("\n"), truncated, omittedChanges };
};

/** Random hex nonce for an untrusted-content fence. */
export function fenceNonce(): string {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Wrap untrusted text in a fence whose end marker carries a per-call
 * nonce, so archived text containing a literal end line cannot close it.
 */
export function fenceUntrusted(
    label: string,
    body: string,
    nonce: string = fenceNonce()
): string {
    return `--- BEGIN UNTRUSTED ${label} ${nonce} ---\n${body}\n--- END UNTRUSTED ${label} ${nonce} ---`;
}
