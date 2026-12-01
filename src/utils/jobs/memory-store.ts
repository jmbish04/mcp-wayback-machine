/**
 * In-memory SaveJobStore for the stdio/CLI process and for tests.
 * Same semantics as the D1 store: CAS on version, transition checks, leases.
 */

import {
    canTransition,
    type SaveJob,
    type SaveJobPatch,
    type SaveJobStore,
} from "../../contracts/spn2.ts";

export class MemorySaveJobStore implements SaveJobStore {
    private readonly jobs = new Map<string, SaveJob>();

    create(job: SaveJob): Promise<void> {
        if (this.jobs.has(job.id)) {
            return Promise.reject(new Error(`Job ${job.id} already exists`));
        }
        this.jobs.set(job.id, { ...job });
        return Promise.resolve();
    }

    get(id: string): Promise<SaveJob | undefined> {
        const job = this.jobs.get(id);
        return Promise.resolve(job === undefined ? undefined : { ...job });
    }

    leaseDue(
        now: number,
        limit: number,
        leaseSeconds: number
    ): Promise<readonly SaveJob[]> {
        const due = [...this.jobs.values()]
            .filter(
                (j) =>
                    j.state !== "succeeded" &&
                    j.state !== "failed" &&
                    j.credentialSource !== "caller" &&
                    j.nextRunAt <= now &&
                    (j.leaseUntil === null || j.leaseUntil <= now)
            )
            .sort((a, b) => a.nextRunAt - b.nextRunAt)
            .slice(0, limit);
        const leased = due.map((j) => {
            const next: SaveJob = {
                ...j,
                leaseUntil: now + leaseSeconds,
                version: j.version + 1,
                updatedAt: now,
            };
            this.jobs.set(j.id, next);
            return { ...next };
        });
        return Promise.resolve(leased);
    }

    update(
        id: string,
        expectedVersion: number,
        patch: SaveJobPatch,
        now: number
    ): Promise<boolean> {
        const job = this.jobs.get(id);
        if (job?.version !== expectedVersion) {
            return Promise.resolve(false);
        }
        // Self-moves are legal only where the table lists them (polling -> polling).
        if (
            patch.state !== undefined &&
            !canTransition(job.state, patch.state)
        ) {
            return Promise.reject(
                new Error(`Illegal transition ${job.state} -> ${patch.state}`)
            );
        }
        this.jobs.set(id, {
            ...job,
            ...patch,
            version: job.version + 1,
            updatedAt: now,
        });
        return Promise.resolve(true);
    }

    purgeExpired(now: number): Promise<number> {
        let n = 0;
        for (const [id, job] of this.jobs) {
            if (job.expiresAt <= now) {
                this.jobs.delete(id);
                n += 1;
            }
        }
        return Promise.resolve(n);
    }
}
