/**
 * Cloudflare Worker entry point for the MCP Wayback Machine server.
 *
 * Thin wiring: builds dependencies from the Worker env and delegates to the
 * Hono app in src/http/app.ts (MCP on /mcp and POST /, REST tool routes,
 * /openapi.json, /scalar, /swagger, OAuth 2.1, /health).
 *
 * Authentication fails closed: WORKER_API_KEY (Secret Store binding) or the
 * legacy MCP_AUTH_TOKEN must resolve, or every gated path answers 503.
 * X-Archive-Access-Key / X-Archive-Secret-Key headers carry per-request IA
 * S3 credentials, overriding WAYBACK_ACCESS_KEY / WAYBACK_SECRET_KEY.
 */

import { WaybackAuthenticator } from "./auth/authenticator.ts";
import {
    D1ReplayGuard,
    probeReplayStore,
    type D1Like,
} from "./auth/replay-guard.ts";
import type { CodeReplayGuard, SecretResolver } from "./contracts/auth.ts";
import { createApp, type AppDeps, type AssetFetcher } from "./http/app.ts";
import type { App } from "./http/kit.ts";
import { CachingFetcher } from "./utils/cache.ts";
import { CacheApiBackend } from "./utils/cache-cache-api.ts";
import { CacheApiRateLimiter } from "./utils/rate-limit-cache-api.ts";
import { getSecret } from "./utils/secrets.ts";
import type { ToolContext } from "./tools/context.ts";

interface Env {
    WAYBACK_ACCESS_KEY?: string;
    WAYBACK_SECRET_KEY?: string;
    /** Secret Store binding (object) or, in local dev, a plain string. */
    WORKER_API_KEY?: unknown;
    /** Pre-M5 bearer token, still honoured when set. */
    MCP_AUTH_TOKEN?: string;
    /** Configured public origin: OAuth issuer and audience, icon base URL. */
    PUBLIC_ORIGIN?: string;
    /** D1: oauth_consumed_codes (single-use codes) and save_jobs. */
    DB?: D1Like;
    /** Static assets (icons). */
    ASSETS?: AssetFetcher;
}

const USER_AGENT = "mcp-wayback-machine-worker";

/**
 * Header names for per-request IA S3 credentials.
 * When present, these override the Worker's environment variables,
 * so each client can use its own credentials for higher SPN2 rate limits.
 */
const HEADER_ACCESS_KEY = "X-Archive-Access-Key";
const HEADER_SECRET_KEY = "X-Archive-Secret-Key";

/**
 * Resolve IA S3 credentials: per-request headers take precedence over
 * Worker environment variables. Returns undefined when neither source
 * provides a complete key pair.
 */
function resolveCredentials(
    request: Request,
    env: Env
): { accessKey: string; secretKey: string } | undefined {
    const headerAccess = request.headers.get(HEADER_ACCESS_KEY);
    const headerSecret = request.headers.get(HEADER_SECRET_KEY);
    if (headerAccess !== null && headerSecret !== null) {
        return { accessKey: headerAccess, secretKey: headerSecret };
    }

    if (
        env.WAYBACK_ACCESS_KEY !== undefined &&
        env.WAYBACK_SECRET_KEY !== undefined
    ) {
        return {
            accessKey: env.WAYBACK_ACCESS_KEY,
            secretKey: env.WAYBACK_SECRET_KEY,
        };
    }

    return undefined;
}

/**
 * Build a ToolContext wired to Cache API–backed caching and rate limiting,
 * with optional credentials resolved from request headers or env vars.
 */
function createContext(
    credentials: { accessKey: string; secretKey: string } | undefined
): ToolContext {
    const cacheBackend = new CacheApiBackend();
    const fetcher = new CachingFetcher({ backend: cacheBackend });
    const limiter = new CacheApiRateLimiter({
        maxRequests: 15,
        windowMs: 60000,
    });

    function buildHeaders(
        url: string,
        overrides?: Record<string, string>
    ): Record<string, string> {
        const headers: Record<string, string> = {
            "User-Agent": USER_AGENT,
            ...overrides,
        };

        if (credentials !== undefined && isWaybackSaveUrl(url)) {
            headers.Authorization = `LOW ${credentials.accessKey}:${credentials.secretKey}`;
        }

        return headers;
    }

    return {
        async fetch(url, options) {
            await limiter.acquire();
            const headers = buildHeaders(url, options?.headers);
            return fetcher.fetch(url, { ...options, headers });
        },

        async fetchJSON(url, schema) {
            const response = await this.fetch(url);
            const text = await response.text();
            const parsed: unknown = JSON.parse(text);
            return schema.parse(parsed);
        },
    };
}

function isWaybackSaveUrl(url: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return false;
    }
    if (parsed.hostname !== "web.archive.org") {
        return false;
    }
    return parsed.pathname === "/save" || parsed.pathname.startsWith("/save/");
}

/** Fails closed: with no D1 binding, codes cannot be redeemed (token route 503). */
const unavailableGuard: CodeReplayGuard = {
    consume() {
        return Promise.reject(new Error("DB binding is not configured"));
    },
};

let cached: { origin: string; app: App } | undefined;

function buildApp(env: Env): App {
    const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "") ?? "";
    if (cached?.origin === origin) return cached.app;
    const secrets: SecretResolver = { get: (name) => getSecret(env, name) };
    const deps: AppDeps = {
        origin,
        secrets,
        authenticator: new WaybackAuthenticator({ origin, secrets }),
        replayGuard:
            env.DB === undefined ? unavailableGuard : new D1ReplayGuard(env.DB),
        toolContext: (request) =>
            createContext(resolveCredentials(request, env)),
        ...(env.ASSETS === undefined ? {} : { assets: env.ASSETS }),
        // Not required: MCP and bearer keys work without it, OAuth sign-in does not.
        health: async () => [
            {
                name: "oauth_code_store",
                state:
                    env.DB === undefined
                        ? "down"
                        : await probeReplayStore(env.DB),
                required: false,
            },
        ],
    };
    const app = createApp(deps);
    cached = { origin, app };
    return app;
}

export default {
    fetch(request: Request, env: Env): Promise<Response> | Response {
        if (env.PUBLIC_ORIGIN === undefined || env.PUBLIC_ORIGIN === "") {
            // OAuth iss/aud must come from configuration, never from the Host header.
            return new Response(
                JSON.stringify({
                    error: {
                        code: "misconfigured",
                        message: "PUBLIC_ORIGIN is not set.",
                    },
                }),
                { status: 503, headers: { "content-type": "application/json" } }
            );
        }
        return buildApp(env).fetch(request, env);
    },
} satisfies ExportedHandler<Env>;
