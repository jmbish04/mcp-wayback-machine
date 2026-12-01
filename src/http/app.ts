/**
 * The hosted HTTP application: MCP, REST tool routes, OpenAPI, docs UIs,
 * OAuth and health, behind one auth gate (contracts.md section 2).
 *
 * Pure wiring with injected dependencies, so the whole surface is tested in
 * Node with `app.request(...)`. src/worker.ts builds the dependencies from
 * the Worker env and delegates here.
 */

import pkg from "../../package.json" with { type: "json" };
import {
    wwwAuthenticate,
    type Authenticator,
    type CodeReplayGuard,
    type SecretResolver,
} from "../contracts/auth.ts";
import { SigningKeys } from "../auth/authenticator.ts";
import { registerOAuth } from "../auth/oauth.ts";
import { PasscodeLimiter } from "../auth/replay-guard.ts";
import type { ServerServices } from "../server.ts";
import type { ToolContext } from "../tools/context.ts";
import {
    MCP_PATHS,
    assemble,
    errorBody,
    isPublicPath,
    newApp,
    type App,
    type AppContext,
    type RouteModule,
} from "./kit.ts";
import { handleMcp } from "./mcp.ts";
import { toolRoutes } from "./tools.ts";
import { registerDocsUi } from "./ui.ts";

export type ComponentState = "ok" | "degraded" | "down";

export interface HealthComponent {
    name: string;
    state: ComponentState;
    /** A required component that is down makes /health answer 503. */
    required: boolean;
}

/** Static files (icons) served from the Worker's assets binding. */
export interface AssetFetcher {
    fetch(request: Request): Promise<Response>;
}

export interface AppDeps {
    /** Configured public origin, e.g. https://wayback.example.com. */
    origin: string;
    authenticator: Authenticator;
    secrets: SecretResolver;
    replayGuard: CodeReplayGuard;
    /** A fresh ToolContext for one request (credentials come from its headers). */
    toolContext: (request: Request) => ToolContext;
    /** Extra services passed to createServer (storage, jobs). */
    services?: Omit<ServerServices, "publicOrigin">;
    /** Extra route modules (request log, save jobs). Mounted behind the gate. */
    modules?: readonly RouteModule[];
    /** Extra health checks, e.g. storage. */
    health?: () => Promise<HealthComponent[]>;
    assets?: AssetFetcher;
    limiter?: PasscodeLimiter;
    now?: () => number;
}

const ICON_PATHS = [
    "/favicon.ico",
    "/favicon.svg",
    "/favicon.png",
    "/icon-128.png",
    "/apple-touch-icon.png",
    "/logo.svg",
    "/og.png",
] as const;

function unauthorized(origin: string): Response {
    return new Response(
        JSON.stringify(
            errorBody("unauthorized", "Missing or invalid credentials.")
        ),
        {
            status: 401,
            headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": wwwAuthenticate(origin),
            },
        }
    );
}

export function createApp(deps: AppDeps): App {
    const origin = deps.origin.replace(/\/+$/, "");
    const app = newApp();
    const keys = new SigningKeys(deps.secrets);

    // 1. Auth gate first: Hono middleware only covers later registrations.
    app.use("*", async (c, next) => {
        if (isPublicPath(c.req.path)) {
            await next();
            return;
        }
        const decision = await deps.authenticator.authenticate(c.req.raw);
        if (!decision.ok) {
            if (decision.status === 503) {
                return c.json(
                    errorBody(
                        "unavailable",
                        "Authentication is not configured on this server."
                    ),
                    503
                );
            }
            return unauthorized(origin);
        }
        c.set("authMethod", decision.method);
        c.set("requestId", null);
        await next();
        return;
    });

    // 2. Public routes.
    registerOAuth(app, {
        origin,
        secrets: deps.secrets,
        keys,
        guard: deps.replayGuard,
        limiter: deps.limiter ?? new PasscodeLimiter(),
        ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    registerDocsUi(app);
    for (const path of ICON_PATHS) {
        app.get(path, async (c) => {
            if (deps.assets === undefined) return c.notFound();
            const res = await deps.assets.fetch(c.req.raw);
            return res.status === 404 ? c.notFound() : res;
        });
    }
    app.get("/health", async (c) => {
        const components: HealthComponent[] = [];
        let authState: ComponentState = "ok";
        try {
            const key = await keys.get();
            if (key === undefined) authState = "down";
        } catch {
            authState = "down";
        }
        components.push({ name: "auth", state: authState, required: true });
        if (deps.health !== undefined) {
            try {
                components.push(...(await deps.health()));
            } catch {
                components.push({
                    name: "services",
                    state: "down",
                    required: false,
                });
            }
        }
        const requiredDown = components.some(
            (x) => x.required && x.state === "down"
        );
        const status: ComponentState = requiredDown
            ? "down"
            : components.some((x) => x.state !== "ok")
              ? "degraded"
              : "ok";
        // Public route: names and states only, never hosts, paths or errors.
        return c.json(
            {
                status,
                version: pkg.version,
                components: components.map(({ name, state }) => ({
                    name,
                    state,
                })),
            },
            requiredDown ? 503 : 200
        );
    });

    // 3. MCP (JSON-RPC, plain Hono) on /mcp and, for older clients, POST /.
    const services: ServerServices = { ...deps.services, publicOrigin: origin };
    const mcp = (c: AppContext): Promise<Response> =>
        handleMcp(c.req.raw, deps.toolContext(c.req.raw), services);
    for (const path of MCP_PATHS) {
        if (path === "/") app.post(path, mcp);
        else app.all(path, mcp);
    }

    // 4. JSON routes, then the OpenAPI document.
    return assemble(
        app,
        [
            toolRoutes((c) => deps.toolContext(c.req.raw)),
            ...(deps.modules ?? []),
        ],
        {
            title: "Wayback Machine MCP API",
            version: pkg.version,
            description:
                "REST mirror of the MCP tools. Authenticate with Authorization: Bearer <WORKER_API_KEY> or an OAuth access token.",
        }
    );
}
