/**
 * HTTP implementation of the Spn2Client contract (src/contracts/spn2.ts).
 *
 * Talks to SavePageNow directly with an injectable fetch, so credentials are
 * passed per call (never read from ambient state) and drain logic is tested
 * without the network. Uses no response cache: the status endpoint is polled
 * no faster than MIN_POLL_INTERVAL_SECONDS, which is above TTL.SAVE_STATUS.
 */

import * as z from "zod";
import type {
    ArchiveCredentials,
    SaveJobOptions,
    Spn2Client,
    Spn2Failure,
    Spn2PollOutcome,
    Spn2SubmitOutcome,
} from "../../contracts/spn2.ts";

const SAVE_ENDPOINT = "https://web.archive.org/save";
const STATUS_ENDPOINT = "https://web.archive.org/save/status/";

const SubmitBody = z.object({
    url: z.string().trim().optional(),
    job_id: z.string().trim().optional(),
    timestamp: z.string().trim().optional(),
    original_url: z.string().trim().optional(),
    message: z.string().trim().optional(),
    status: z.string().trim().optional(),
    status_ext: z.string().trim().optional(),
});

const StatusBody = z.object({
    status: z.string().trim(),
    timestamp: z.string().trim().optional(),
    original_url: z.string().trim().optional(),
    status_ext: z.string().trim().optional(),
    message: z.string().trim().optional(),
});

export type RawFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpSpn2ClientOptions {
    fetch?: RawFetch;
    userAgent?: string;
    /** SPN2's POST can legitimately take up to a minute. */
    submitTimeoutMs?: number;
    pollTimeoutMs?: number;
}

function authHeader(
    credentials: ArchiveCredentials | undefined
): Record<string, string> {
    return credentials === undefined
        ? {}
        : {
              Authorization: `LOW ${credentials.accessKey}:${credentials.secretKey}`,
          };
}

function parseRetryAfter(value: string | null): number | null {
    if (value === null) return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : null;
}

function httpFailure(res: Response, body: string): Spn2Failure {
    const retryAfterSeconds = parseRetryAfter(res.headers.get("Retry-After"));
    const snippet = body.slice(0, 300);
    if (res.status === 429) {
        return {
            kind: "failure",
            code: "rate_limited",
            message: `SPN2 rate limited the request (HTTP 429)`,
            retryable: true,
            retryAfterSeconds,
        };
    }
    if (res.status === 401 || res.status === 403) {
        return {
            kind: "failure",
            code: "credentials_unavailable",
            message: `SPN2 refused the credentials (HTTP ${String(res.status)}): ${snippet}`,
            retryable: false,
            retryAfterSeconds: null,
        };
    }
    if (res.status >= 500) {
        return {
            kind: "failure",
            code: "upstream_error",
            message: `SPN2 upstream error (HTTP ${String(res.status)})`,
            retryable: true,
            retryAfterSeconds,
        };
    }
    return {
        kind: "failure",
        code: "capture_failed",
        message: `SPN2 rejected the capture (HTTP ${String(res.status)}): ${snippet}`,
        retryable: false,
        retryAfterSeconds: null,
    };
}

function networkFailure(error: unknown): Spn2Failure {
    return {
        kind: "failure",
        code: "upstream_error",
        message: `SPN2 unreachable: ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        retryAfterSeconds: null,
    };
}

function archivedUrlFor(timestamp: string, url: string): string {
    return `https://web.archive.org/web/${timestamp}/${url}`;
}

export class HttpSpn2Client implements Spn2Client {
    private readonly rawFetch: RawFetch;
    private readonly userAgent: string;
    private readonly submitTimeoutMs: number;
    private readonly pollTimeoutMs: number;

    constructor(options: HttpSpn2ClientOptions = {}) {
        this.rawFetch = options.fetch ?? ((u, i) => fetch(u, i));
        this.userAgent = options.userAgent ?? "mcp-wayback-machine";
        this.submitTimeoutMs = options.submitTimeoutMs ?? 60_000;
        this.pollTimeoutMs = options.pollTimeoutMs ?? 15_000;
    }

    async submit(
        url: string,
        options: SaveJobOptions,
        credentials: ArchiveCredentials | undefined
    ): Promise<Spn2SubmitOutcome> {
        const params = new URLSearchParams({ url });
        if (options.captureScreenshot === true)
            params.set("capture_screenshot", "1");
        if (options.captureOutlinks === true)
            params.set("capture_outlinks", "1");
        if (options.ifNotArchivedWithin !== undefined)
            params.set("if_not_archived_within", options.ifNotArchivedWithin);
        if (options.jsBehaviorTimeout !== undefined)
            params.set(
                "js_behavior_timeout",
                String(options.jsBehaviorTimeout)
            );
        if (options.forceGet === true) params.set("force_get", "1");
        if (options.delayWbAvailability === true)
            params.set("delay_wb_availability", "1");

        let res: Response;
        try {
            res = await this.rawFetch(SAVE_ENDPOINT, {
                method: "POST",
                headers: {
                    "User-Agent": this.userAgent,
                    Accept: "application/json",
                    "Content-Type": "application/x-www-form-urlencoded",
                    ...authHeader(credentials),
                },
                body: params.toString(),
                signal: AbortSignal.timeout(this.submitTimeoutMs),
            });
        } catch (error) {
            return networkFailure(error);
        }
        const text = await res.text().catch(() => "");
        if (!res.ok) {
            return httpFailure(res, text);
        }

        let body: z.output<typeof SubmitBody>;
        try {
            body = SubmitBody.parse(JSON.parse(text));
        } catch {
            return {
                kind: "failure",
                code: "upstream_error",
                message: `SPN2 returned a non-JSON response: ${text.slice(0, 200)}`,
                retryable: true,
                retryAfterSeconds: null,
            };
        }

        if (body.job_id !== undefined && body.job_id !== "") {
            return { kind: "accepted", spn2JobId: body.job_id };
        }
        if (body.timestamp !== undefined && /^\d{14}$/.test(body.timestamp)) {
            return {
                kind: "already_archived",
                archivedUrl: archivedUrlFor(
                    body.timestamp,
                    body.original_url ?? body.url ?? url
                ),
                timestamp: body.timestamp,
            };
        }
        return {
            kind: "failure",
            code: "capture_failed",
            message:
                body.message ?? body.status_ext ?? "SPN2 returned no job id",
            retryable: false,
            retryAfterSeconds: null,
        };
    }

    async poll(
        spn2JobId: string,
        credentials: ArchiveCredentials | undefined
    ): Promise<Spn2PollOutcome> {
        let res: Response;
        try {
            res = await this.rawFetch(
                `${STATUS_ENDPOINT}${encodeURIComponent(spn2JobId)}`,
                {
                    method: "GET",
                    headers: {
                        "User-Agent": this.userAgent,
                        Accept: "application/json",
                        ...authHeader(credentials),
                    },
                    signal: AbortSignal.timeout(this.pollTimeoutMs),
                }
            );
        } catch (error) {
            return networkFailure(error);
        }
        const text = await res.text().catch(() => "");
        if (!res.ok) {
            return httpFailure(res, text);
        }

        let body: z.output<typeof StatusBody>;
        try {
            body = StatusBody.parse(JSON.parse(text));
        } catch {
            return {
                kind: "failure",
                code: "upstream_error",
                message: `SPN2 status was not JSON: ${text.slice(0, 200)}`,
                retryable: true,
                retryAfterSeconds: null,
            };
        }

        if (body.status === "success") {
            const ts =
                body.timestamp !== undefined && /^\d{14}$/.test(body.timestamp)
                    ? body.timestamp
                    : null;
            if (ts === null || body.original_url === undefined) {
                return {
                    kind: "failure",
                    code: "upstream_error",
                    message:
                        "SPN2 reported success without a timestamp or original_url",
                    retryable: true,
                    retryAfterSeconds: null,
                };
            }
            return {
                kind: "captured",
                archivedUrl: archivedUrlFor(ts, body.original_url),
                timestamp: ts,
            };
        }
        if (body.status === "error") {
            return {
                kind: "failure",
                code: "capture_failed",
                message:
                    body.message ?? body.status_ext ?? "SPN2 capture failed",
                retryable: false,
                retryAfterSeconds: null,
            };
        }
        return { kind: "pending" };
    }
}
