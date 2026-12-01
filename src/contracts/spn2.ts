/**
 * Asynchronous SavePageNow (SPN2) contract (M3).
 *
 * SPN2's own POST can take up to 60 seconds, so `submit` must not await it.
 * It persists a job, returns our id, and a drainer does the upstream work.
 *
 * Contract: docs/architecture/contracts.md, section 4.
 */

import * as z from "zod";
import { HttpUrl, Timestamp } from "../utils/validation.ts";

export const SAVE_JOB_STATES = [
    "queued",
    "submitting",
    "polling",
    "succeeded",
    "failed",
] as const;
export type SaveJobState = (typeof SAVE_JOB_STATES)[number];

/**
 * Where SPN2 credentials come from. Keys themselves are never persisted:
 * - worker: resolved from the Worker's secrets on each drain
 * - caller: per-request headers; only that caller's polls advance the job
 * - anonymous: none
 */
export const CREDENTIAL_SOURCES = ["worker", "caller", "anonymous"] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

export const SAVE_JOB_ERROR_CODES = [
    "rate_limited",
    "upstream_error",
    "capture_failed",
    "credentials_unavailable",
    "timed_out",
] as const;
export type SaveJobErrorCode = (typeof SAVE_JOB_ERROR_CODES)[number];

/** `submit` returns inside this budget. */
export const SUBMIT_BUDGET_MS = 2_000;
/** Must stay above TTL.SAVE_STATUS (30 s), or polls read a cached answer. */
export const MIN_POLL_INTERVAL_SECONDS = 31;
export const MAX_POLL_INTERVAL_SECONDS = 300;
/** A job not terminal this long after creation fails with `timed_out`. */
export const JOB_DEADLINE_SECONDS = 3_600;
export const JOB_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/** Every legal move. A state missing from a list is refused. */
export const SAVE_JOB_TRANSITIONS: Readonly<
    Record<SaveJobState, readonly SaveJobState[]>
> = {
    queued: ["submitting", "failed"],
    // Back to queued on a retryable upstream error or a lapsed lease;
    // straight to succeeded when SPN2 answers with an existing capture.
    submitting: ["queued", "polling", "succeeded", "failed"],
    polling: ["polling", "succeeded", "failed"],
    succeeded: [],
    failed: [],
};

export function canTransition(from: SaveJobState, to: SaveJobState): boolean {
    return SAVE_JOB_TRANSITIONS[from].includes(to);
}

/** Exponential backoff between polls, clamped. `attempts` starts at 0. */
export function pollDelaySeconds(attempts: number): number {
    const delay = MIN_POLL_INTERVAL_SECONDS * 2 ** Math.max(0, attempts);
    return Math.min(delay, MAX_POLL_INTERVAL_SECONDS);
}

export type PublicJobStatus = "pending" | "done" | "failed";

export function publicStatus(state: SaveJobState): PublicJobStatus {
    if (state === "succeeded") return "done";
    if (state === "failed") return "failed";
    return "pending";
}

/** Capture options: the save_url tool input without its URL. */
export const SaveJobOptions = z.object({
    captureScreenshot: z.boolean().optional(),
    captureOutlinks: z.boolean().optional(),
    ifNotArchivedWithin: z.string().trim().optional(),
    jsBehaviorTimeout: z.int().min(0).max(30).optional(),
    forceGet: z.boolean().optional(),
    delayWbAvailability: z.boolean().optional(),
});
export type SaveJobOptions = z.output<typeof SaveJobOptions>;

/** What save_url returns immediately. */
export const SaveJobTicket = z.object({
    jobId: z.uuid(),
    status: z.literal("pending"),
    pollAfterSeconds: z.int().positive(),
});
export type SaveJobTicket = z.output<typeof SaveJobTicket>;

/** What the job-status tool and GET /api/save-jobs/{jobId} return. */
export const SaveJobView = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("pending"),
        jobId: z.uuid(),
        url: HttpUrl,
        pollAfterSeconds: z.int().positive(),
    }),
    z.object({
        status: z.literal("done"),
        jobId: z.uuid(),
        url: HttpUrl,
        archivedUrl: HttpUrl,
        timestamp: Timestamp.optional(),
    }),
    z.object({
        status: z.literal("failed"),
        jobId: z.uuid(),
        url: HttpUrl,
        errorCode: z.enum(SAVE_JOB_ERROR_CODES),
        message: z.string().trim(),
    }),
]);
export type SaveJobView = z.output<typeof SaveJobView>;

export interface ArchiveCredentials {
    readonly accessKey: string;
    readonly secretKey: string;
}

/** Storage-neutral job. Unix seconds throughout. */
export interface SaveJob {
    readonly id: string;
    readonly requestId: string | null;
    readonly url: string;
    readonly options: SaveJobOptions;
    readonly credentialSource: CredentialSource;
    readonly state: SaveJobState;
    readonly spn2JobId: string | null;
    readonly archivedUrl: string | null;
    readonly snapshotTimestamp: string | null;
    readonly errorCode: SaveJobErrorCode | null;
    readonly errorMessage: string | null;
    readonly attempts: number;
    readonly nextRunAt: number;
    readonly leaseUntil: number | null;
    readonly version: number;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly expiresAt: number;
}

export type SaveJobPatch = Partial<
    Pick<
        SaveJob,
        | "state"
        | "spn2JobId"
        | "archivedUrl"
        | "snapshotTimestamp"
        | "errorCode"
        | "errorMessage"
        | "attempts"
        | "nextRunAt"
        | "leaseUntil"
    >
>;

/** Implemented over D1, an OpenOrange object, or memory in tests. */
export interface SaveJobStore {
    create(job: SaveJob): Promise<void>;
    get(id: string): Promise<SaveJob | undefined>;
    /**
     * Atomically lease due, non-terminal jobs. Never returns a job whose
     * lease is live, nor one with credentialSource `caller`.
     */
    leaseDue(
        now: number,
        limit: number,
        leaseSeconds: number
    ): Promise<readonly SaveJob[]>;
    /**
     * Compare-and-set on `version`. False means another writer won: re-read,
     * never overwrite. Throws on a move canTransition refuses.
     */
    update(
        id: string,
        expectedVersion: number,
        patch: SaveJobPatch,
        now: number
    ): Promise<boolean>;
    /** Delete jobs with expiresAt <= now. Returns how many. */
    purgeExpired(now: number): Promise<number>;
}

/** The SPN2 wire, isolated so drain logic is testable without HTTP. */
export interface Spn2Client {
    submit(
        url: string,
        options: SaveJobOptions,
        credentials: ArchiveCredentials | undefined
    ): Promise<Spn2SubmitOutcome>;
    poll(
        spn2JobId: string,
        credentials: ArchiveCredentials | undefined
    ): Promise<Spn2PollOutcome>;
}

export type Spn2SubmitOutcome =
    | { readonly kind: "accepted"; readonly spn2JobId: string }
    | {
          readonly kind: "already_archived";
          readonly archivedUrl: string;
          readonly timestamp: string | null;
      }
    | Spn2Failure;

export type Spn2PollOutcome =
    | { readonly kind: "pending" }
    | {
          readonly kind: "captured";
          readonly archivedUrl: string;
          readonly timestamp: string | null;
      }
    | Spn2Failure;

export interface Spn2Failure {
    readonly kind: "failure";
    readonly code: SaveJobErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    /** Upstream Retry-After, when sent. */
    readonly retryAfterSeconds: number | null;
}

/** What tools, routes and the Worker call. */
export interface SaveJobService {
    /** Persist and return within SUBMIT_BUDGET_MS. Never awaits SPN2. */
    submit(input: {
        readonly url: string;
        readonly options: SaveJobOptions;
        readonly credentialSource: CredentialSource;
        readonly requestId: string | null;
    }): Promise<SaveJobTicket>;
    /**
     * Read a job. With caller credentials and a due `caller` job, makes at
     * most one upstream call first. Undefined means unknown or purged.
     */
    status(
        jobId: string,
        credentials?: ArchiveCredentials
    ): Promise<SaveJobView | undefined>;
    /** Advance due jobs once. Called by the alarm, cron or queue worker. */
    drain(limit: number): Promise<{
        readonly leased: number;
        readonly advanced: number;
        readonly failed: number;
    }>;
}
