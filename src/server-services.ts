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
import { recordCall, type Defer, type SafeRecorder } from "./db/recorder.ts";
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

const BLOCK =
    /--- BEGIN UNTRUSTED [A-Z ]*CONTENT ---\n([\s\S]*?)\n--- END UNTRUSTED [A-Z ]*CONTENT ---/g;

/**
 * Turn a tool's text answer into result payloads. Archived content blocks
 * (the BEGIN/END UNTRUSTED markers every content tool emits) become one
 * result each, typed from the answer's Content-Type line; an answer with no
 * archived content is kept as one text/plain result.
 */
export function collectToolResults(
    args: Record<string, unknown>,
    result: ToolText
): {
    ok: boolean;
    error?: string;
    results: ResultPayload[];
} {
    const text = result.content.map((c) => c.text ?? "").join("\n");
    const sourceUrl = typeof args.url === "string" ? args.url : "";
    const ts = /Timestamp: (\d{14})/.exec(text)?.[1] ?? null;
    const declared = /Content-Type: ([^\n]+)/.exec(text)?.[1]?.trim();
    const mediaType =
        declared !== undefined && declared !== "unknown"
            ? declared
            : "text/html";
    const enc = new TextEncoder();
    const blocks = [...text.matchAll(BLOCK)].map((m) => m[1] ?? "");
    const results: ResultPayload[] =
        blocks.length > 0
            ? blocks.map((b) => ({
                  sourceUrl,
                  snapshotTimestamp: ts,
                  mediaType,
                  body: enc.encode(b),
              }))
            : [
                  {
                      sourceUrl,
                      snapshotTimestamp: ts,
                      mediaType: "text/plain; charset=utf-8",
                      body: enc.encode(text),
                  },
              ];
    return result.isError === true
        ? {
              ok: false,
              error: text.slice(0, 500) || "tool reported failure",
              results,
          }
        : { ok: true, results };
}

/** The search term a call is about: its URL, else its query. Never anything else. */
export function searchTermOf(args: Record<string, unknown>): string | null {
    for (const key of ["url", "query"] as const) {
        const v = args[key];
        if (typeof v === "string" && v.trim() !== "") return v;
    }
    return null;
}

/** Wrap a tool handler so every call is logged. A no-op without a recorder. */
export function withRecording<
    A extends Record<string, unknown>,
    R extends ToolText,
>(
    services: ServerServices | undefined,
    operation: string,
    handler: (args: A) => Promise<R> | R
): (args: A) => Promise<R> {
    return async (args: A) => {
        if (services?.recorder === undefined) return handler(args);
        return recordCall(
            services.recorder,
            {
                origin: services.origin ?? "mcp",
                operation,
                searchTerm: searchTermOf(args),
            },
            () => Promise.resolve(handler(args)),
            (r) => collectToolResults(args, r),
            services.defer === undefined ? {} : { defer: services.defer }
        );
    };
}
