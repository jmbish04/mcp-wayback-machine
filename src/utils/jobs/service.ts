/**
 * SaveJobService implementation (contract: src/contracts/spn2.ts).
 *
 * submit() only persists; it never calls SPN2. drain() leases due jobs and
 * advances each by exactly one upstream call. Every write is a compare-and-set
 * on the job's version, so two drainers racing on one job cannot both win:
 * the loser skips the job instead of overwriting.
 */

import {
    JOB_DEADLINE_SECONDS,
    JOB_RETENTION_SECONDS,
    MIN_POLL_INTERVAL_SECONDS,
    pollDelaySeconds,
    publicStatus,
    type ArchiveCredentials,
    type CredentialSource,
    type SaveJob,
    type SaveJobOptions,
    type SaveJobPatch,
    type SaveJobService,
    type SaveJobStore,
    type SaveJobTicket,
    type SaveJobView,
    type Spn2Client,
    type Spn2Failure,
} from "../../contracts/spn2.ts";

export interface SaveJobServiceDeps {
    store: SaveJobStore;
    client: Spn2Client;
    /** Worker-held credentials, resolved fresh on each drain. Never persisted. */
    workerCredentials?: () => Promise<ArchiveCredentials | undefined>;
    /** Unix seconds. */
    now?: () => number;
    newId?: () => string;
    /** How long a drainer holds a job. Must exceed the SPN2 submit timeout. */
    leaseSeconds?: number;
}

type Outcome = "advanced" | "failed" | "skipped";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DefaultSaveJobService implements SaveJobService {
    private readonly store: SaveJobStore;
    private readonly client: Spn2Client;
    private readonly workerCredentials: () => Promise<
        ArchiveCredentials | undefined
    >;
    private readonly now: () => number;
    private readonly newId: () => string;
    private readonly leaseSeconds: number;

    constructor(deps: SaveJobServiceDeps) {
        this.store = deps.store;
        this.client = deps.client;
        this.workerCredentials =
            deps.workerCredentials ?? (() => Promise.resolve(undefined));
        this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
        this.newId = deps.newId ?? (() => crypto.randomUUID());
        this.leaseSeconds = deps.leaseSeconds ?? 90;
    }

    async submit(input: {
        readonly url: string;
        readonly options: SaveJobOptions;
        readonly credentialSource: CredentialSource;
        readonly requestId: string | null;
    }): Promise<SaveJobTicket> {
        const now = this.now();
        const job: SaveJob = {
            id: this.newId(),
            requestId: input.requestId,
            url: input.url,
            options: input.options,
            credentialSource: input.credentialSource,
            state: "queued",
            spn2JobId: null,
            archivedUrl: null,
            snapshotTimestamp: null,
            errorCode: null,
            errorMessage: null,
            attempts: 0,
            nextRunAt: now,
            leaseUntil: null,
            version: 0,
            createdAt: now,
            updatedAt: now,
            expiresAt: now + JOB_RETENTION_SECONDS,
        };
        await this.store.create(job);
        return {
            jobId: job.id,
            status: "pending",
            pollAfterSeconds: MIN_POLL_INTERVAL_SECONDS,
        };
    }

    async status(
        jobId: string,
        credentials?: ArchiveCredentials
    ): Promise<SaveJobView | undefined> {
        if (!UUID.test(jobId)) {
            return undefined;
        }
        let job = await this.store.get(jobId);
        if (job === undefined) {
            return undefined;
        }

        const now = this.now();
        const terminal = job.state === "succeeded" || job.state === "failed";
        const leaseLive = job.leaseUntil !== null && job.leaseUntil > now;

        if (!terminal && !leaseLive) {
            if (this.pastDeadline(job, now)) {
                await this.fail(job, {
                    kind: "failure",
                    code: "timed_out",
                    message: `Job not finished within ${String(JOB_DEADLINE_SECONDS)}s`,
                    retryable: false,
                    retryAfterSeconds: null,
                });
            } else if (
                job.credentialSource === "caller" &&
                credentials !== undefined &&
                job.nextRunAt <= now
            ) {
                // At most one upstream call, on the caller's own credentials.
                await this.advance(job, credentials);
            }
            job = (await this.store.get(jobId)) ?? job;
        }
        return this.view(job);
    }

    async drain(limit: number): Promise<{
        readonly leased: number;
        readonly advanced: number;
        readonly failed: number;
    }> {
        // Contract section 4, rule 8: purge expired jobs in the drain.
        await this.store.purgeExpired(this.now());
        const jobs = await this.store.leaseDue(
            this.now(),
            limit,
            this.leaseSeconds
        );
        let advanced = 0;
        let failed = 0;
        const creds = jobs.some((j) => j.credentialSource === "worker")
            ? await this.workerCredentials()
            : undefined;
        for (const job of jobs) {
            // One job's store or client error must not abandon the rest of the batch.
            try {
                const outcome = await this.advance(
                    job,
                    job.credentialSource === "worker" ? creds : undefined
                );
                if (outcome === "advanced") advanced += 1;
                if (outcome === "failed") failed += 1;
            } catch (error) {
                console.error(`save job ${job.id}: drain step failed`, error);
            }
        }
        return { leased: jobs.length, advanced, failed };
    }

    private pastDeadline(job: SaveJob, now: number): boolean {
        return now >= job.createdAt + JOB_DEADLINE_SECONDS;
    }

    /** CAS write; returns the job as written, or undefined when another writer won. */
    private async write(
        job: SaveJob,
        patch: SaveJobPatch
    ): Promise<SaveJob | undefined> {
        const now = this.now();
        const ok = await this.store.update(job.id, job.version, patch, now);
        if (!ok) return undefined;
        return { ...job, ...patch, version: job.version + 1, updatedAt: now };
    }

    private async fail(job: SaveJob, failure: Spn2Failure): Promise<Outcome> {
        const written = await this.write(job, {
            state: "failed",
            errorCode: failure.code,
            errorMessage: failure.message,
            leaseUntil: null,
        });
        return written === undefined ? "skipped" : "failed";
    }

    private async retry(job: SaveJob, failure: Spn2Failure): Promise<Outcome> {
        const attempts = job.attempts + 1;
        const delay = Math.max(
            failure.retryAfterSeconds ?? 0,
            pollDelaySeconds(attempts)
        );
        const written = await this.write(job, {
            // A failed submit goes back to the queue; a failed poll keeps polling.
            state: job.state === "polling" ? "polling" : "queued",
            attempts,
            nextRunAt: this.now() + delay,
            leaseUntil: null,
        });
        return written === undefined ? "skipped" : "advanced";
    }

    private async advance(
        job: SaveJob,
        credentials: ArchiveCredentials | undefined
    ): Promise<Outcome> {
        if (this.pastDeadline(job, this.now())) {
            return this.fail(job, {
                kind: "failure",
                code: "timed_out",
                message: `Job not finished within ${String(JOB_DEADLINE_SECONDS)}s`,
                retryable: false,
                retryAfterSeconds: null,
            });
        }
        if (job.credentialSource !== "anonymous" && credentials === undefined) {
            return this.fail(job, {
                kind: "failure",
                code: "credentials_unavailable",
                message: `Job needs ${job.credentialSource} credentials and none were available`,
                retryable: false,
                retryAfterSeconds: null,
            });
        }

        if (job.state === "queued" || job.state === "submitting") {
            // Take (or renew) a lease in the same CAS that precedes the upstream
            // call: a concurrent status() or drainer then sees a live lease and
            // skips, so one job is never POSTed twice. Renewing per job also keeps
            // a long batch from outliving the lease taken by leaseDue().
            const current = await this.write(
                job,
                job.state === "queued"
                    ? {
                          state: "submitting",
                          leaseUntil: this.now() + this.leaseSeconds,
                      }
                    : { leaseUntil: this.now() + this.leaseSeconds }
            );
            if (current === undefined) return "skipped";
            const outcome = await this.client.submit(
                current.url,
                current.options,
                credentials
            );
            switch (outcome.kind) {
                case "accepted": {
                    const w = await this.write(current, {
                        state: "polling",
                        spn2JobId: outcome.spn2JobId,
                        attempts: 0,
                        nextRunAt: this.now() + pollDelaySeconds(0),
                        leaseUntil: null,
                    });
                    return w === undefined ? "skipped" : "advanced";
                }
                case "already_archived": {
                    const w = await this.write(current, {
                        state: "succeeded",
                        archivedUrl: outcome.archivedUrl,
                        snapshotTimestamp: outcome.timestamp,
                        leaseUntil: null,
                    });
                    return w === undefined ? "skipped" : "advanced";
                }
                case "failure":
                    return outcome.retryable
                        ? this.retry(current, outcome)
                        : this.fail(current, outcome);
            }
        }

        if (job.state === "polling") {
            if (job.spn2JobId === null) {
                return this.fail(job, {
                    kind: "failure",
                    code: "upstream_error",
                    message: "Polling job has no SPN2 job id",
                    retryable: false,
                    retryAfterSeconds: null,
                });
            }
            const leased = await this.write(job, {
                leaseUntil: this.now() + this.leaseSeconds,
            });
            if (leased === undefined) return "skipped";
            const outcome = await this.client.poll(job.spn2JobId, credentials);
            switch (outcome.kind) {
                case "pending": {
                    const attempts = leased.attempts + 1;
                    const w = await this.write(leased, {
                        state: "polling",
                        attempts,
                        nextRunAt: this.now() + pollDelaySeconds(attempts),
                        leaseUntil: null,
                    });
                    return w === undefined ? "skipped" : "advanced";
                }
                case "captured": {
                    const w = await this.write(leased, {
                        state: "succeeded",
                        archivedUrl: outcome.archivedUrl,
                        snapshotTimestamp: outcome.timestamp,
                        leaseUntil: null,
                    });
                    return w === undefined ? "skipped" : "advanced";
                }
                case "failure":
                    return outcome.retryable
                        ? this.retry(leased, outcome)
                        : this.fail(leased, outcome);
            }
        }
        return "skipped";
    }

    private view(job: SaveJob): SaveJobView {
        const status = publicStatus(job.state);
        if (status === "done" && job.archivedUrl !== null) {
            return {
                status: "done",
                jobId: job.id,
                url: job.url,
                archivedUrl: job.archivedUrl,
                ...(job.snapshotTimestamp !== null
                    ? { timestamp: job.snapshotTimestamp }
                    : {}),
            };
        }
        if (status === "failed") {
            return {
                status: "failed",
                jobId: job.id,
                url: job.url,
                errorCode: job.errorCode ?? "upstream_error",
                message: job.errorMessage ?? "Job failed",
            };
        }
        return {
            status: "pending",
            jobId: job.id,
            url: job.url,
            pollAfterSeconds: Math.max(
                MIN_POLL_INTERVAL_SECONDS,
                job.nextRunAt - this.now()
            ),
        };
    }
}
