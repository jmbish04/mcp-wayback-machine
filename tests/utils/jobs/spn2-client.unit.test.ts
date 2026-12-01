import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    HttpSpn2Client,
    type RawFetch,
} from "../../../src/utils/jobs/spn2-client.ts";

function client(
    status: number,
    body: string,
    headers: Record<string, string> = {}
) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch: RawFetch = (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(body, { status, headers }));
    };
    return { c: new HttpSpn2Client({ fetch }), calls };
}
const URL = "https://example.com/";
const CREDS = { accessKey: "ak", secretKey: "sk" };

describe("HttpSpn2Client.submit", () => {
    it("accepted: job_id, with LOW auth and form options", async () => {
        const { c, calls } = client(
            200,
            JSON.stringify({ url: URL, job_id: "spn2-abc" })
        );
        assert.deepEqual(
            await c.submit(
                URL,
                { captureScreenshot: true, jsBehaviorTimeout: 5 },
                CREDS
            ),
            { kind: "accepted", spn2JobId: "spn2-abc" }
        );
        const call = calls[0];
        assert.ok(call);
        assert.equal(call.init.method, "POST");
        assert.equal(
            new Headers(call.init.headers).get("authorization"),
            "LOW ak:sk"
        );
        assert.equal(typeof call.init.body, "string");
        const form = new URLSearchParams(
            typeof call.init.body === "string" ? call.init.body : ""
        );
        assert.equal(form.get("url"), URL);
        assert.equal(form.get("capture_screenshot"), "1");
        assert.equal(form.get("js_behavior_timeout"), "5");
    });

    it("already_archived: timestamp and no job_id", async () => {
        const { c } = client(
            200,
            JSON.stringify({
                message: "already captured",
                timestamp: "20260101000000",
                original_url: URL,
            })
        );
        assert.deepEqual(await c.submit(URL, {}, undefined), {
            kind: "already_archived",
            archivedUrl: `https://web.archive.org/web/20260101000000/${URL}`,
            timestamp: "20260101000000",
        });
    });

    it("429 is retryable rate_limited and carries Retry-After", async () => {
        const { c } = client(429, "slow down", { "Retry-After": "120" });
        const r = await c.submit(URL, {}, undefined);
        assert.ok(r.kind === "failure");
        assert.equal(r.code, "rate_limited");
        assert.equal(r.retryable, true);
        assert.equal(r.retryAfterSeconds, 120);
    });

    it("401/403 are non-retryable credentials_unavailable; 5xx retryable; other 4xx capture_failed", async () => {
        for (const [status, code, retryable] of [
            [401, "credentials_unavailable", false],
            [403, "credentials_unavailable", false],
            [502, "upstream_error", true],
            [400, "capture_failed", false],
        ] as const) {
            const r = await client(status, "x").c.submit(URL, {}, CREDS);
            assert.ok(r.kind === "failure", String(status));
            assert.equal(r.code, code, String(status));
            assert.equal(r.retryable, retryable, String(status));
        }
    });

    it("non-JSON 200 is a retryable upstream_error; JSON with neither id nor timestamp is capture_failed", async () => {
        const a = await client(200, "<html>").c.submit(URL, {}, undefined);
        assert.ok(
            a.kind === "failure" && a.code === "upstream_error" && a.retryable
        );
        const b = await client(
            200,
            JSON.stringify({ message: "blocked by robots" })
        ).c.submit(URL, {}, undefined);
        assert.ok(
            b.kind === "failure" && b.code === "capture_failed" && !b.retryable
        );
        assert.equal(b.message, "blocked by robots");
    });

    it("a network error is a retryable upstream_error", async () => {
        const c = new HttpSpn2Client({
            fetch: () => Promise.reject(new Error("ECONNRESET")),
        });
        const r = await c.submit(URL, {}, undefined);
        assert.ok(
            r.kind === "failure" && r.code === "upstream_error" && r.retryable
        );
    });
});

describe("HttpSpn2Client.poll", () => {
    it("pending, captured, error", async () => {
        assert.deepEqual(
            await client(200, JSON.stringify({ status: "pending" })).c.poll(
                "j",
                undefined
            ),
            { kind: "pending" }
        );
        assert.deepEqual(
            await client(
                200,
                JSON.stringify({
                    status: "success",
                    timestamp: "20261201000000",
                    original_url: URL,
                })
            ).c.poll("j", undefined),
            {
                kind: "captured",
                archivedUrl: `https://web.archive.org/web/20261201000000/${URL}`,
                timestamp: "20261201000000",
            }
        );
        const e = await client(
            200,
            JSON.stringify({ status: "error", status_ext: "error:blocked" })
        ).c.poll("j", undefined);
        assert.ok(
            e.kind === "failure" && e.code === "capture_failed" && !e.retryable
        );
    });

    it("success without original_url or timestamp is retryable, not a fake capture", async () => {
        const r = await client(
            200,
            JSON.stringify({ status: "success" })
        ).c.poll("j", undefined);
        assert.ok(r.kind === "failure" && r.retryable);
    });

    it("encodes the job id into the status URL", async () => {
        const { c, calls } = client(200, JSON.stringify({ status: "pending" }));
        await c.poll("a/b", undefined);
        assert.equal(
            calls[0]?.url,
            "https://web.archive.org/save/status/a%2Fb"
        );
    });
});
