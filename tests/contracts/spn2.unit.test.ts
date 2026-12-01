import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    MAX_POLL_INTERVAL_SECONDS,
    MIN_POLL_INTERVAL_SECONDS,
    SAVE_JOB_STATES,
    SaveJobView,
    canTransition,
    pollDelaySeconds,
    publicStatus,
} from "../../src/contracts/spn2.ts";
import { TTL } from "../../src/utils/cache.ts";

describe("SPN2 job contract", () => {
    it("allows exactly the documented transitions", () => {
        const legal = SAVE_JOB_STATES.flatMap((from) =>
            SAVE_JOB_STATES.filter((to) => canTransition(from, to)).map(
                (to) => `${from}>${to}`
            )
        );
        assert.deepEqual(legal, [
            "queued>submitting",
            "queued>failed",
            "submitting>queued",
            "submitting>polling",
            "submitting>succeeded",
            "submitting>failed",
            "polling>polling",
            "polling>succeeded",
            "polling>failed",
        ]);
    });

    it("never polls faster than the status cache expires", () => {
        assert.ok(MIN_POLL_INTERVAL_SECONDS * 1000 > TTL.SAVE_STATUS);
        for (const attempts of [-1, 0, 1, 2, 3, 50, 5000]) {
            const delay = pollDelaySeconds(attempts);
            assert.ok(delay >= MIN_POLL_INTERVAL_SECONDS);
            assert.ok(delay <= MAX_POLL_INTERVAL_SECONDS);
        }
        assert.equal(pollDelaySeconds(1), 62);
        assert.equal(pollDelaySeconds(50), MAX_POLL_INTERVAL_SECONDS);
    });

    it("maps every state to a public status", () => {
        assert.deepEqual(SAVE_JOB_STATES.map(publicStatus), [
            "pending",
            "pending",
            "pending",
            "done",
            "failed",
        ]);
    });

    it("refuses a done view without its archived URL", () => {
        const done = {
            status: "done",
            jobId: "7c0d3c0e-54fd-4c8a-9a32-5f2d6f0c1c11",
            url: "https://example.com/",
        };
        assert.equal(SaveJobView.safeParse(done).success, false);
        assert.equal(
            SaveJobView.safeParse({
                ...done,
                archivedUrl: "https://web.archive.org/web/1/x",
            }).success,
            true
        );
    });
});
