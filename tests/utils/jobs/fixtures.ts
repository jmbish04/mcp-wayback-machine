import { DatabaseSync } from "node:sqlite";
import type {
    D1Like,
    D1PreparedLike,
} from "../../../src/utils/jobs/d1-store.ts";
import type {
    Spn2Client,
    Spn2PollOutcome,
    Spn2SubmitOutcome,
} from "../../../src/contracts/spn2.ts";

/** Mirrors src/db/d1-schema.ts save_jobs, including its CHECKs. */
export const SAVE_JOBS_DDL = `
CREATE TABLE save_jobs (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  url TEXT NOT NULL,
  options TEXT NOT NULL,
  credential_source TEXT NOT NULL,
  state TEXT NOT NULL,
  spn2_job_id TEXT,
  archived_url TEXT,
  snapshot_timestamp TEXT,
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL,
  lease_until INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (state <> 'succeeded' OR archived_url IS NOT NULL),
  CHECK ((state = 'failed') = (error_code IS NOT NULL)),
  CHECK (state <> 'polling' OR spn2_job_id IS NOT NULL)
);
CREATE INDEX save_jobs_due_idx ON save_jobs (state, next_run_at);
CREATE UNIQUE INDEX save_jobs_spn2_job_id_uq ON save_jobs (spn2_job_id);
`;

type SqlValue = string | number | null;

/** Adapts node:sqlite to the D1 surface the store uses. */
export function sqliteD1(): { d1: D1Like; db: DatabaseSync } {
    const db = new DatabaseSync(":memory:");
    db.exec(SAVE_JOBS_DDL);
    const d1: D1Like = {
        prepare(sql: string): D1PreparedLike {
            let bound: SqlValue[] = [];
            const stmt: D1PreparedLike = {
                bind(...values: unknown[]) {
                    bound = values.map((v) =>
                        v === undefined ? null : (v as SqlValue)
                    );
                    return stmt;
                },
                run() {
                    const r = db.prepare(sql).run(...bound);
                    return Promise.resolve({
                        meta: { changes: Number(r.changes) },
                    });
                },
                all() {
                    const rows: unknown[] = db.prepare(sql).all(...bound);
                    return Promise.resolve({ results: rows });
                },
                first() {
                    const row: unknown = db.prepare(sql).get(...bound);
                    return Promise.resolve(row ?? null);
                },
            };
            return stmt;
        },
    };
    return { d1, db };
}

/** Scripted SPN2 client that records every call. */
export class FakeSpn2 implements Spn2Client {
    submits: string[] = [];
    polls: string[] = [];
    submitCreds: (string | undefined)[] = [];
    submitQueue: Spn2SubmitOutcome[];
    pollQueue: Spn2PollOutcome[];
    constructor(
        submitQueue: Spn2SubmitOutcome[],
        pollQueue: Spn2PollOutcome[] = []
    ) {
        this.submitQueue = submitQueue;
        this.pollQueue = pollQueue;
    }
    submit(
        url: string,
        _o: unknown,
        creds: { accessKey: string } | undefined
    ): Promise<Spn2SubmitOutcome> {
        this.submits.push(url);
        this.submitCreds.push(creds?.accessKey);
        const next = this.submitQueue.shift();
        if (next === undefined) throw new Error("unexpected submit");
        return Promise.resolve(next);
    }
    poll(id: string): Promise<Spn2PollOutcome> {
        this.polls.push(id);
        const next = this.pollQueue.shift();
        if (next === undefined) throw new Error("unexpected poll");
        return Promise.resolve(next);
    }
}

export class Clock {
    t: number;
    constructor(t = 1_800_000_000) {
        this.t = t;
    }
    now = (): number => this.t;
    advance(s: number): void {
        this.t += s;
    }
}
