/**
 * Optional services createServer() can use. Every field is optional: with
 * none, the server behaves exactly as before (stdio mode, tests).
 *
 * Built per runtime by buildStorageServices() (src/utils/storage/services.ts).
 */

import type {
    ArchiveCredentials,
    CredentialSource,
    SaveJobService,
} from "./contracts/spn2.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { recordCall, type Defer, type SafeRecorder } from "./db/recorder.ts";
import type { ToolContext } from "./tools/context.ts";
import type { ResultPayload } from "./contracts/requests.ts";

export type ComponentState = "ok" | "degraded" | "down";

export interface ComponentHealth {
    /** Component name only: /health is public, so no hostnames, paths or error text. */
    name: string;
    state: ComponentState;
    /** critical: down => overall down. degraded-only: down => overall degraded. */
    severity: "critical" | "degraded-only";
}

export interface ServerServices {
    /** Async SPN2. When present, save_url returns a job ticket. */
    saveJobs?: SaveJobService;
    /** Where this server's SPN2 credentials come from (never persisted). */
    credentialSource?: CredentialSource;
    /** The caller's own IA keys when credentialSource is "caller". */
    callerCredentials?: ArchiveCredentials;
    /** Request/result log. */
    recorder?: SafeRecorder;
    origin?: "api" | "mcp";
    /** Worker ctx.waitUntil; post-response work goes here. */
    defer?: Defer;
    /** Public origin for absolute URLs (serverInfo icons). Owned by the HTTP layer. */
    publicOrigin?: string;
    /** Component probes reported by the health tool. */
    health?: () => Promise<ComponentHealth[]>;
}

/** Overall verdict: any critical component down => down; anything else not ok => degraded. */
export function overallState(components: ComponentHealth[]): ComponentState {
    if (components.some((c) => c.severity === "critical" && c.state === "down"))
        return "down";
    if (components.some((c) => c.state !== "ok")) return "degraded";
    return "ok";
}

interface ToolText {
    content: { type: string; text?: string }[];
    isError?: boolean;
}

/** Per-call capture scope: what this call fetched, and its request id. */
export interface Recording {
    readonly requestId: string | null;
    readonly payloads: readonly ResultPayload[];
    /** Add a result that did not come from a snapshot or CDX fetch. */
    add(payload: ResultPayload): void;
}

class RecordingScope implements Recording {
    requestId: string | null = null;
    readonly payloads: ResultPayload[] = [];
    private readonly seen = new Set<string>();
    add(payload: ResultPayload): void {
        const key = `${payload.sourceUrl}|${payload.snapshotTimestamp ?? ""}|${String(payload.body.byteLength)}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        this.payloads.push(payload);
    }
}

const scope = new AsyncLocalStorage<RecordingScope>();

/** The capture scope of the call in progress, if any. */
export function currentRecording(): Recording | undefined {
    return scope.getStore();
}

/** A Wayback snapshot as fetched: /web/{ts}{modifier}/{original}. */
const SNAPSHOT_URL =
    /^https?:\/\/web\.archive\.org\/web\/(\d{14})(?:[a-z]{2}_)?\/(.+)$/;
const CDX_URL = /^https?:\/\/web\.archive\.org\/cdx\/search\/cdx\?/;
const tapped = new WeakSet<ToolContext>();

/**
 * Tee every snapshot and CDX response a tool fetches into the current call's
 * capture scope. Bytes are recorded exactly as fetched, so nothing the tool
 * later does to its answer (capping, fencing, Markdown) changes what is
 * stored, and archived text cannot forge a result. Idempotent; wraps in place
 * so handlers that already hold ctx see it.
 */
export function tapFetches(ctx: ToolContext): void {
    if (tapped.has(ctx)) return;
    tapped.add(ctx);
    const original = ctx.fetch;
    ctx.fetch = async (url, options) => {
        const response = await original(url, options);
        const rec = scope.getStore();
        const method = (options?.method ?? "GET").toUpperCase();
        if (rec === undefined || method !== "GET") return response;
        const snap = SNAPSHOT_URL.exec(url);
        if (snap === null && !CDX_URL.test(url)) return response;
        try {
            const body = new Uint8Array(await response.clone().arrayBuffer());
            rec.add({
                sourceUrl: snap?.[2] ?? url,
                snapshotTimestamp: snap?.[1] ?? null,
                mediaType:
                    response.headers.get("content-type") ??
                    (snap === null
                        ? "application/json"
                        : "application/octet-stream"),
                body,
            });
        } catch {
            // Capture is best effort; the tool's own read of the response is unaffected.
        }
        return response;
    };
}

/** The search term a call is about: its URL, else its query. Never anything else. */
export function searchTermOf(args: Record<string, unknown>): string | null {
    for (const key of ["url", "query"] as const) {
        const v = args[key];
        if (typeof v === "string" && v.trim() !== "") return v;
    }
    return null;
}

/**
 * Run one API or MCP operation under the request log and a capture scope.
 * The single entry point for logging; withRecording is the MCP-handler form.
 */
export async function recordOperation<T>(
    services: ServerServices | undefined,
    meta: {
        origin: "api" | "mcp";
        operation: string;
        searchTerm: string | null;
    },
    work: () => Promise<T>,
    outcome: (value: T) => { ok: boolean; error?: string } = () => ({
        ok: true,
    })
): Promise<T> {
    const rec = new RecordingScope();
    const recorder = services?.recorder;
    if (recorder === undefined) return scope.run(rec, work);
    return recordCall(
        recorder,
        meta,
        () => scope.run(rec, work),
        (value) => ({ ...outcome(value), results: rec.payloads }),
        {
            onBegin: (id) => {
                rec.requestId = id;
            },
            ...(services?.defer !== undefined ? { defer: services.defer } : {}),
        }
    );
}

function toolOutcome(r: ToolText): { ok: boolean; error?: string } {
    if (r.isError !== true) return { ok: true };
    const text = r.content
        .map((c) => c.text ?? "")
        .join("\n")
        .slice(0, 500);
    return { ok: false, error: text === "" ? "tool reported failure" : text };
}

/** Wrap an MCP tool handler so every call is logged and its fetches captured. */
export function withRecording<
    A extends Record<string, unknown>,
    R extends ToolText,
>(
    services: ServerServices | undefined,
    operation: string,
    handler: (args: A) => Promise<R> | R
): (args: A) => Promise<R> {
    return (args: A) =>
        recordOperation(
            services,
            {
                origin: services?.origin ?? "mcp",
                operation,
                searchTerm: searchTermOf(args),
            },
            () => Promise.resolve(handler(args)),
            toolOutcome
        );
}
