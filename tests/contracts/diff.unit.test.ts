import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Block, DiffOp } from "../../src/contracts/diff.ts";
import {
    SemanticDiff,
    projectAfter,
    projectBefore,
    projectWords,
    sameBlock,
} from "../../src/contracts/diff.ts";

function p(text: string, section: string[] = []): Block {
    return { kind: "paragraph", text, section };
}

const ops: DiffOp[] = [
    { op: "equal", block: p("same") },
    { op: "delete", block: p("gone") },
    { op: "insert", block: p("new") },
    {
        op: "replace",
        before: p("red car"),
        after: p("blue car"),
        words: [
            { op: "delete", text: "red" },
            { op: "insert", text: "blue" },
            { op: "equal", text: " car" },
        ],
    },
];

describe("diff contract", () => {
    it("projects each side in order", () => {
        assert.deepEqual(
            projectBefore(ops).map((b) => b.text),
            ["same", "gone", "red car"]
        );
        assert.deepEqual(
            projectAfter(ops).map((b) => b.text),
            ["same", "new", "blue car"]
        );
    });

    it("rebuilds both texts from word segments", () => {
        const replace = ops[3];
        assert.ok(replace?.op === "replace");
        assert.equal(projectWords(replace.words, "before"), "red car");
        assert.equal(projectWords(replace.words, "after"), "blue car");
    });

    it("compares kind and text but not section", () => {
        assert.equal(sameBlock(p("a", ["One"]), p("a", ["Two"])), true);
        assert.equal(sameBlock(p("a"), p("b")), false);
        assert.equal(
            sameBlock(p("a"), { kind: "heading", text: "a", section: [] }),
            false
        );
    });

    it("rejects an empty block on the wire", () => {
        const diff = {
            identical: false,
            coarse: false,
            stats: { equal: 0, inserted: 1, deleted: 0, replaced: 0 },
            ops: [{ op: "insert", block: p("x") }],
        };
        assert.equal(SemanticDiff.safeParse(diff).success, true);
        assert.equal(
            SemanticDiff.safeParse({
                ...diff,
                ops: [{ op: "insert", block: p("") }],
            }).success,
            false
        );
    });
});
