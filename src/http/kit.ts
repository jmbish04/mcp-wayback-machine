/**
 * HTTP kit: the one way routes are registered (M5).
 *
 * Every JSON route is declared with createRoute and mounted through a
 * RouteModule, so /openapi.json is built from the same Zod schemas that
 * validate the request and cannot drift from them.
 *
 * Contract: docs/architecture/contracts.md, section 2.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AuthMethod } from "../contracts/auth.ts";

export { createRoute, z };

export interface AppVariables {
    /** Set by the auth gate on every protected path. */
    authMethod: AuthMethod;
    /** wayback.requests.id, when request logging is configured. */
    requestId: string | null;
}

export interface AppTypes {
    Bindings: object;
    Variables: AppVariables;
}

export type App = OpenAPIHono<AppTypes>;
export type AppContext = Context<AppTypes>;

/** A feature registers its routes by exporting one of these. */
export interface RouteModule {
    readonly name: string;
    readonly register: (app: App) => void;
}

export const ErrorBody = z
    .object({
        error: z.object({ code: z.string(), message: z.string() }),
    })
    .openapi("Error");
export type ErrorBody = z.output<typeof ErrorBody>;

export function errorBody(code: string, message: string): ErrorBody {
    return { error: { code, message } };
}

/** Spread into every protected route's `responses`. */
export const errorResponses = {
    400: {
        description: "The request did not match its schema",
        content: { "application/json": { schema: ErrorBody } },
    },
    401: {
        description: "Missing or invalid credentials",
        content: { "application/json": { schema: ErrorBody } },
    },
    503: {
        description: "A required dependency is unavailable",
        content: { "application/json": { schema: ErrorBody } },
    },
} as const;

export const BEARER_SCHEME = "bearerAuth";
/** Spread into every protected route's definition. */
export const protectedRoute = { security: [{ [BEARER_SCHEME]: [] }] };

export const OPENAPI_PATH = "/openapi.json";
export const SCALAR_PATH = "/scalar";
export const SWAGGER_PATH = "/swagger";
/** `/` stays for clients configured before /mcp existed. */
export const MCP_PATHS = ["/mcp", "/"] as const;

/** The only paths served without credentials. Everything else is gated. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
    OPENAPI_PATH,
    SCALAR_PATH,
    SWAGGER_PATH,
    "/health",
    "/oauth/register",
    "/oauth/authorize",
    "/oauth/token",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/favicon.ico",
    "/favicon.svg",
    "/favicon.png",
    "/icon-128.png",
    "/apple-touch-icon.png",
    "/logo.svg",
    "/og.png",
]);

/** Exact match, so an encoded or suffixed path fails closed. */
export function isPublicPath(pathname: string): boolean {
    return PUBLIC_PATHS.has(pathname);
}

/** An app whose validation failures use ErrorBody. */
export function newApp(): App {
    return new OpenAPIHono<AppTypes>({
        defaultHook: (result, c) => {
            if (result.success) return undefined;
            const message = result.error.issues
                .map((i) => `${i.path.join(".")}: ${i.message}`)
                .join("; ");
            return c.json(errorBody("invalid_request", message), 400);
        },
    });
}

export interface DocumentInfo {
    readonly title: string;
    readonly version: string;
    readonly description?: string;
}

/**
 * Mount modules, then serve the document. Install the auth gate on `app`
 * before calling this: Hono middleware only covers later registrations.
 */
export function assemble(
    app: App,
    modules: readonly RouteModule[],
    info: DocumentInfo
): App {
    const seen = new Set<string>();
    for (const m of modules) {
        if (seen.has(m.name)) {
            throw new Error(`Route module registered twice: ${m.name}`);
        }
        seen.add(m.name);
        m.register(app);
    }
    app.openAPIRegistry.registerComponent("securitySchemes", BEARER_SCHEME, {
        type: "http",
        scheme: "bearer",
    });
    app.doc31(OPENAPI_PATH, (c) => ({
        openapi: "3.1.0",
        info: { ...info },
        servers: [{ url: new URL(c.req.url).origin }],
    }));
    return app;
}
