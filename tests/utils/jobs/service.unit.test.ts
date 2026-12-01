import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DefaultSaveJobService } from "../../../src/utils/jobs/service.ts";
import { MemorySaveJobStore } from "../../../src/utils/jobs/memory-store.ts";
import { D1SaveJobStore } from "../../../src/utils/jobs/d1-store.ts";
import {
    JOB_DEADLINE_SECONDS,
    MIN_POLL_INTERVAL_SECONDS,
    type SaveJobStore,
} from "../../../src/contracts/spn2.ts";
import { Clock, FakeSpn2, sqliteD1 } from "./fixtures.ts";

const CREDS = { accessKey: "ak", secretKey: "sk" };
const URL = "https://example.com/page";

const stores: [string, () => SaveJobStore][] = [
    ["memory", () => new MemorySaveJobStore()],
    ["d1 (node:sqlite)", () => new D1SaveJobStore(sqliteD1().d1)],
];

for (const [name, makeStore] of stores) {
    describe(`DefaultSaveJobService over ${name} store`, () => {
        function setup(client: FakeSpn2, creds: typeof CREDS | null = CREDS) {
            const clock = new Clock();
            const store = makeStore();
            let n = 0;
            const service = new DefaultSaveJobService({
                store,
                client,
                now: clock.now,
                newId: () =>
                    `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
                workerCredentials: () => Promise.resolve(creds ?? undefined),
            });
            return { clock, store, service };
        }

        it("submit persists a queued job and never calls SPN2", async () => {
            const client = new FakeSpn2([]);
            const { service } = setup(client);
            const ticket = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            assert.equal(ticket.status, "pending");
            assert.equal(ticket.pollAfterSeconds, MIN_POLL_INTERVAL_SECONDS);
            assert.equal(client.submits.length, 0);
            const view = await service.status(ticket.jobId);
            assert.equal(view?.status, "pending");
        });

        it("drains queued -> polling -> done across two drains", async () => {
            const client = new FakeSpn2(
                [{ kind: "accepted", spn2JobId: "spn2-abc" }],
                [
                    {
                        kind: "captured",
                        archivedUrl: `https://web.archive.org/web/20261201000000/${URL}`,
                        timestamp: "20261201000000",
                    },
                ]
            );
            const { service, clock } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });

            assert.deepEqual(await service.drain(10), {
                leased: 1,
                advanced: 1,
                failed: 0,
            });
            assert.deepEqual(client.submitCreds, ["ak"]);

            // Not due yet: polls are spaced at least MIN_POLL_INTERVAL_SECONDS apart.
            assert.deepEqual(await service.drain(10), {
                leased: 0,
                advanced: 0,
                failed: 0,
            });
            clock.advance(MIN_POLL_INTERVAL_SECONDS);
            assert.deepEqual(await service.drain(10), {
                leased: 1,
                advanced: 1,
                failed: 0,
            });
            assert.deepEqual(client.polls, ["spn2-abc"]);

            const view = await service.status(jobId);
            assert.ok(view !== undefined);
            assert.deepEqual(view, {
                status: "done",
                jobId,
                url: URL,
                archivedUrl: `https://web.archive.org/web/20261201000000/${URL}`,
                timestamp: "20261201000000",
            });
        });

        it("already_archived succeeds without polling", async () => {
            const client = new FakeSpn2([
                {
                    kind: "already_archived",
                    archivedUrl: `https://web.archive.org/web/20260101000000/${URL}`,
                    timestamp: "20260101000000",
                },
            ]);
            const { service } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            await service.drain(10);
            assert.equal((await service.status(jobId))?.status, "done");
            assert.equal(client.polls.length, 0);
        });

        it("retryable 429 requeues with Retry-After honoured, then succeeds", async () => {
            const client = new FakeSpn2([
                {
                    kind: "failure",
                    code: "rate_limited",
                    message: "429",
                    retryable: true,
                    retryAfterSeconds: 600,
                },
                { kind: "accepted", spn2JobId: "spn2-x" },
            ]);
            const { service, clock, store } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            await service.drain(10);
            const job = await store.get(jobId);
            assert.ok(job !== undefined);
            assert.equal(job.state, "queued");
            assert.equal(job.attempts, 1);
            assert.equal(job.nextRunAt, clock.t + 600);
            clock.advance(599);
            assert.equal((await service.drain(10)).leased, 0);
            clock.advance(1);
            await service.drain(10);
            assert.equal((await store.get(jobId))?.state, "polling");
        });

        it("non-retryable failure is terminal with its error code", async () => {
            const client = new FakeSpn2([
                {
                    kind: "failure",
                    code: "capture_failed",
                    message: "blocked",
                    retryable: false,
                    retryAfterSeconds: null,
                },
            ]);
            const { service } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            assert.deepEqual(await service.drain(10), {
                leased: 1,
                advanced: 0,
                failed: 1,
            });
            const view = await service.status(jobId);
            assert.ok(
                view?.status === "failed" && view.errorCode === "capture_failed"
            );
        });

        it("worker job with no worker credentials fails credentials_unavailable without calling SPN2", async () => {
            const client = new FakeSpn2([]);
            const { service } = setup(client, null);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            await service.drain(10);
            const view = await service.status(jobId);
            assert.ok(
                view?.status === "failed" &&
                    view.errorCode === "credentials_unavailable"
            );
            assert.equal(client.submits.length, 0);
        });

        it("caller jobs are never drained, only advanced by status() with caller creds", async () => {
            const client = new FakeSpn2([
                { kind: "accepted", spn2JobId: "spn2-c" },
            ]);
            const { service } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "caller",
                requestId: null,
            });
            assert.equal((await service.drain(10)).leased, 0);
            await service.status(jobId); // no creds: no upstream call
            assert.equal(client.submits.length, 0);
            await service.status(jobId, {
                accessKey: "caller-ak",
                secretKey: "s",
            });
            assert.deepEqual(client.submitCreds, ["caller-ak"]);
        });

        it("a job past its deadline fails timed_out", async () => {
            const client = new FakeSpn2([]);
            const { service, clock } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "anonymous",
                requestId: null,
            });
            clock.advance(JOB_DEADLINE_SECONDS);
            const view = await service.status(jobId);
            assert.ok(
                view?.status === "failed" && view.errorCode === "timed_out"
            );
        });

        it("a live lease blocks a second drainer", async () => {
            const client = new FakeSpn2([
                { kind: "accepted", spn2JobId: "s1" },
            ]);
            const { store, clock, service } = setup(client);
            await service.submit({
                url: URL,
                options: {},
                credentialSource: "anonymous",
                requestId: null,
            });
            const first = await store.leaseDue(clock.t, 10, 90);
            const second = await store.leaseDue(clock.t, 10, 90);
            assert.equal(first.length, 1);
            assert.equal(second.length, 0);
            clock.advance(90);
            assert.equal((await store.leaseDue(clock.t, 10, 90)).length, 1);
        });

        it("a stale version loses the compare-and-set", async () => {
            const { store, service } = setup(new FakeSpn2([]));
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "anonymous",
                requestId: null,
            });
            assert.equal(
                await store.update(jobId, 0, { state: "submitting" }, 1),
                true
            );
            assert.equal(
                await store.update(
                    jobId,
                    0,
                    {
                        state: "failed",
                        errorCode: "timed_out",
                        errorMessage: "x",
                    },
                    2
                ),
                false
            );
            assert.equal((await store.get(jobId))?.state, "submitting");
        });

        it("refuses an illegal transition", async () => {
            const { store, service } = setup(new FakeSpn2([]));
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "anonymous",
                requestId: null,
            });
            await assert.rejects(
                store.update(
                    jobId,
                    0,
                    { state: "succeeded", archivedUrl: "x" },
                    1
                ),
                /Illegal transition/
            );
        });

        it("purgeExpired removes only expired jobs", async () => {
            const { store, service, clock } = setup(new FakeSpn2([]));
            await service.submit({
                url: URL,
                options: {},
                credentialSource: "anonymous",
                requestId: null,
            });
            assert.equal(await store.purgeExpired(clock.t), 0);
            assert.equal(await store.purgeExpired(clock.t + 7 * 24 * 3600), 1);
        });

        it("two concurrent status() calls on a caller job POST to SPN2 once", async () => {
            let release: () => void = () => undefined;
            const gate = new Promise<void>((r) => {
                release = r;
            });
            const client = new FakeSpn2([
                { kind: "accepted", spn2JobId: "spn2-once" },
            ]);
            const realSubmit = client.submit.bind(client);
            client.submit = async (...args) => {
                await gate;
                return realSubmit(...args);
            };
            const { service } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "caller",
                requestId: null,
            });
            const creds = { accessKey: "c", secretKey: "s" };
            const a = service.status(jobId, creds);
            // Let the first call reach the upstream POST before the second reads the job.
            await new Promise((r) => setTimeout(r, 5));
            const b = service.status(jobId, creds);
            await new Promise((r) => setTimeout(r, 5));
            release();
            await Promise.all([a, b]);
            assert.equal(client.submits.length, 1);
        });

        it("two concurrent status() calls on a polling caller job poll SPN2 once", async () => {
            let release: () => void = () => undefined;
            const gate = new Promise<void>((r) => {
                release = r;
            });
            const client = new FakeSpn2(
                [{ kind: "accepted", spn2JobId: "spn2-p" }],
                [{ kind: "pending" }]
            );
            const realPoll = client.poll.bind(client);
            client.poll = async (id) => {
                await gate;
                return realPoll(id);
            };
            const { service, clock } = setup(client);
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "caller",
                requestId: null,
            });
            const creds = { accessKey: "c", secretKey: "s" };
            await service.status(jobId, creds); // submit -> polling
            clock.advance(MIN_POLL_INTERVAL_SECONDS);
            const a = service.status(jobId, creds);
            await new Promise((r) => setTimeout(r, 5));
            const b = service.status(jobId, creds);
            await new Promise((r) => setTimeout(r, 5));
            release();
            await Promise.all([a, b]);
            assert.equal(client.polls.length, 1);
        });

        it("renews the lease immediately before each upstream call", async () => {
            const { store, clock, service } = setup(new FakeSpn2([]));
            const seen: (number | null)[] = [];
            const client = new FakeSpn2([{ kind: "accepted", spn2JobId: "s" }]);
            const svc = new DefaultSaveJobService({
                store,
                client,
                now: clock.now,
                workerCredentials: () => Promise.resolve(CREDS),
            });
            const { jobId } = await svc.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            const realSubmit = client.submit.bind(client);
            client.submit = async (...args) => {
                seen.push((await store.get(jobId))?.leaseUntil ?? null);
                return realSubmit(...args);
            };
            await store.leaseDue(clock.t, 10, 90); // a stale lease from an earlier batch
            clock.advance(80); // nearly lapsed
            // Force due by drain's own lease path: release and re-drain.
            await svc.drain(10).catch(() => undefined);
            clock.advance(20);
            await svc.drain(10);
            assert.equal(seen.length, 1);
            assert.ok(
                (seen[0] ?? 0) >= clock.t + 60,
                "lease renewed to a fresh window before submit"
            );
            void service;
        });

        it("one job's store error does not abandon the rest of the batch", async () => {
            const inner = makeStore();
            let thrown = false;
            const flaky: SaveJobStore = {
                create: (j) => inner.create(j),
                get: (id) => inner.get(id),
                leaseDue: (n, l, s) => inner.leaseDue(n, l, s),
                purgeExpired: (n) => inner.purgeExpired(n),
                update: (id, v, p, n) => {
                    if (!thrown) {
                        thrown = true;
                        return Promise.reject(new Error("db blip"));
                    }
                    return inner.update(id, v, p, n);
                },
            };
            const clock = new Clock();
            const client = new FakeSpn2([
                { kind: "accepted", spn2JobId: "j2" },
            ]);
            const svc = new DefaultSaveJobService({
                store: flaky,
                client,
                now: clock.now,
                workerCredentials: () => Promise.resolve(CREDS),
            });
            const origError = console.error;
            console.error = () => undefined;
            try {
                await svc.submit({
                    url: URL,
                    options: {},
                    credentialSource: "worker",
                    requestId: null,
                });
                clock.advance(1);
                await svc.submit({
                    url: `${URL}2`,
                    options: {},
                    credentialSource: "worker",
                    requestId: null,
                });
                const r = await svc.drain(10);
                assert.equal(r.leased, 2);
                assert.equal(r.advanced, 1);
                assert.deepEqual(client.submits, [`${URL}2`]);
            } finally {
                console.error = origError;
            }
        });

        it("drain purges expired jobs", async () => {
            const { service, clock } = setup(
                new FakeSpn2([
                    {
                        kind: "already_archived",
                        archivedUrl: `https://web.archive.org/web/20260101000000/${URL}`,
                        timestamp: "20260101000000",
                    },
                ])
            );
            const { jobId } = await service.submit({
                url: URL,
                options: {},
                credentialSource: "worker",
                requestId: null,
            });
            await service.drain(10);
            assert.equal((await service.status(jobId))?.status, "done");
            clock.advance(7 * 24 * 3600);
            await service.drain(10);
            assert.equal(await service.status(jobId), undefined);
        });

        it("status of an unknown or malformed id is undefined", async () => {
            const { service } = setup(new FakeSpn2([]));
            assert.equal(await service.status("not-a-uuid"), undefined);
            assert.equal(
                await service.status("00000000-0000-4000-8000-999999999999"),
                undefined
            );
        });
    });
}
