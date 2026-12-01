/**
 * OAuth 2.1 authorization server for the hosted MCP endpoint
 * (contracts.md section 3, "OAuth 2.1").
 *
 * Stateless except for single-use codes:
 * - client_id is a signed ClientClaims, so registration needs no table;
 * - an authorization code is a signed AuthCodeClaims bound to client_id,
 *   redirect_uri and code_challenge, consumed once through CodeReplayGuard;
 * - the access token is a signed AccessTokenClaims with iss = aud = origin.
 * Every signature uses the HKDF key derived from WORKER_API_KEY, so rotating
 * WORKER_API_KEY revokes every client, code and token at once.
 */

import {
    ACCESS_TOKEN_TTL_SECONDS,
    AUTH_CODE_TTL_SECONDS,
    AccessTokenClaims,
    AuthCodeClaims,
    AuthorizationRequest,
    ClientClaims,
    ClientRegistration,
    OAUTH_SCOPE,
    TokenRequest,
    WORKER_KEY_BINDING,
    redirectMatches,
    type CodeReplayGuard,
    type SecretResolver,
    type TokenResponse,
} from "../contracts/auth.ts";
import type { App, AppContext } from "../http/kit.ts";
import type { SigningKeys } from "./authenticator.ts";
import {
    constantTimeEqual,
    pkceChallenge,
    signToken,
    verifyToken,
} from "./crypto.ts";
import type { PasscodeLimiter } from "./replay-guard.ts";

export interface OAuthDeps {
    /** Configured public origin; issuer, audience and metadata base. */
    origin: string;
    secrets: SecretResolver;
    keys: SigningKeys;
    guard: CodeReplayGuard;
    limiter: PasscodeLimiter;
    now?: () => number;
}

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(
    c: AppContext,
    status: 400 | 401 | 429 | 503,
    error: string,
    description: string
): Response {
    return c.json({ error, error_description: description }, status, NO_STORE);
}

export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * Headers for an HTML page. Chrome applies `form-action` to the redirect
 * that follows a form POST, so the authorize page must also allow the
 * client's redirect origin or the 303 to it is blocked.
 */
export function pageHeaders(redirectUri?: string): Record<string, string> {
    const formAction =
        redirectUri === undefined
            ? "'self'"
            : `'self' ${new URL(redirectUri).origin}`;
    return {
        ...NO_STORE,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
    };
}

/** RFC 8707 resource indicators this server answers for. */
export function isOwnResource(origin: string, resource: string): boolean {
    const normalised = resource.replace(/\/+$/, "");
    return normalised === origin || normalised === `${origin}/mcp`;
}

/** CORS for the endpoints a browser-based MCP client calls directly. */
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
        "Content-Type, Authorization, MCP-Protocol-Version",
    "Access-Control-Max-Age": "86400",
};

/** The sign-in page. Says "Passcode" and names the host receiving the grant. */
export function authorizePage(
    request: AuthorizationRequest,
    clientName: string | undefined,
    error?: string
): string {
    const host = new URL(request.redirect_uri).host;
    const hidden = Object.entries(request)
        .filter(([, v]) => typeof v === "string")
        .map(
            ([k, v]) =>
                `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(String(v))}">`
        )
        .join("\n      ");
    const who =
        clientName === undefined ? "An application" : escapeHtml(clientName);
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect to Wayback Machine MCP</title>
  <style>
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: CanvasText; background: Canvas; }
    h1 { font-size: 1.25rem; }
    .host { font-weight: 600; word-break: break-all; }
    label { display: block; margin-top: 1.5rem; font-weight: 600; }
    input[type=password] { width: 100%; box-sizing: border-box; padding: .5rem; font: inherit; margin-top: .25rem; }
    button { margin-top: 1rem; padding: .5rem 1rem; font: inherit; }
    .error { color: #b00020; margin-top: 1rem; }
  </style>
</head>
<body>
  <main>
    <h1>Connect to Wayback Machine MCP</h1>
    <p>${who} is asking for access. If you approve, a grant valid for one year goes to:</p>
    <p class="host">${escapeHtml(host)}</p>
    <p>Only continue if you started this connection and recognise that host.</p>
    <form method="post" action="/oauth/authorize">
      ${hidden}
      <label for="passcode">Passcode</label>
      <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus>
      ${error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(error)}</p>`}
      <button type="submit">Approve</button>
    </form>
  </main>
</body>
</html>`;
}

function errorPage(message: string): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Cannot connect</title></head><body><main><h1>Cannot connect</h1><p>${escapeHtml(message)}</p></main></body></html>`;
}

/** Form or JSON body as a flat string record. */
async function readBody(c: AppContext): Promise<Record<string, string>> {
    const type = c.req.header("Content-Type") ?? "";
    if (type.includes("application/json")) {
        const json: unknown = await c.req.json().catch(() => ({}));
        if (typeof json !== "object" || json === null) return {};
        return Object.fromEntries(
            Object.entries(json).filter(
                (e): e is [string, string] => typeof e[1] === "string"
            )
        );
    }
    const form = await c.req.parseBody();
    return Object.fromEntries(
        Object.entries(form).filter(
            (e): e is [string, string] => typeof e[1] === "string"
        )
    );
}

function clientAddress(c: AppContext): string {
    return (
        c.req.header("CF-Connecting-IP") ??
        c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ??
        "unknown"
    );
}

export function authorizationServerMetadata(origin: string) {
    return {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [OAUTH_SCOPE],
    };
}

/**
 * RFC 9728 metadata. The bare path describes the origin (clients configured
 * with the root URL compare against it); the /mcp suffix describes /mcp.
 */
export function protectedResourceMetadata(
    origin: string,
    resource: string = origin
) {
    return {
        resource,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: [OAUTH_SCOPE],
        resource_name: "Wayback Machine MCP",
    };
}

/** Register the OAuth and discovery routes on `app` (all public paths). */
export function registerOAuth(app: App, deps: OAuthDeps): void {
    const { origin } = deps;
    const now = deps.now ?? (() => Math.floor(Date.now() / 1000));

    // Before the routes: Hono middleware only covers later registrations.
    // Browser MCP clients call discovery, registration and token directly.
    for (const path of [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/oauth/register",
        "/oauth/token",
    ]) {
        app.use(path, async (c, next) => {
            if (c.req.method === "OPTIONS") {
                return new Response(null, {
                    status: 204,
                    headers: CORS_HEADERS,
                });
            }
            await next();
            for (const [k, v] of Object.entries(CORS_HEADERS))
                c.res.headers.set(k, v);
            return;
        });
    }

    app.get("/.well-known/oauth-authorization-server", (c) =>
        c.json(authorizationServerMetadata(origin))
    );
    app.get("/.well-known/oauth-protected-resource", (c) =>
        c.json(protectedResourceMetadata(origin))
    );
    app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
        c.json(protectedResourceMetadata(origin, `${origin}/mcp`))
    );

    /** The signing key, or a 503 response when WORKER_API_KEY is absent or unreadable. */
    async function signingKey(c: AppContext): Promise<CryptoKey | Response> {
        try {
            const key = await deps.keys.get();
            if (key !== undefined) return key;
        } catch (error) {
            console.error("oauth: signing key unavailable", error);
        }
        return oauthError(
            c,
            503,
            "temporarily_unavailable",
            "Authorization is not configured on this server."
        );
    }

    async function verifiedClient(
        key: CryptoKey,
        clientId: string
    ): Promise<ClientClaims | undefined> {
        const claims = await verifyToken(key, clientId, ClientClaims);
        return claims?.iss === origin ? claims : undefined;
    }

    app.post("/oauth/register", async (c) => {
        const key = await signingKey(c);
        if (key instanceof Response) return key;
        const body: unknown = await c.req.json().catch(() => undefined);
        const parsed = ClientRegistration.safeParse(body);
        if (!parsed.success) {
            return oauthError(
                c,
                400,
                "invalid_client_metadata",
                parsed.error.issues.map((i) => i.message).join("; ")
            );
        }
        const iat = now();
        const claims: ClientClaims = {
            typ: "client",
            iss: origin,
            redirect_uris: parsed.data.redirect_uris,
            iat,
            ...(parsed.data.client_name === undefined
                ? {}
                : { client_name: parsed.data.client_name }),
        };
        const clientId = await signToken(key, claims);
        return c.json(
            {
                client_id: clientId,
                client_id_issued_at: iat,
                redirect_uris: claims.redirect_uris,
                ...(claims.client_name === undefined
                    ? {}
                    : { client_name: claims.client_name }),
                token_endpoint_auth_method: "none",
                grant_types: ["authorization_code"],
                response_types: ["code"],
            },
            201,
            NO_STORE
        );
    });

    /**
     * Validate an authorization request. Client and redirect errors render a
     * page and never redirect (RFC 6749 section 4.1.2.1).
     */
    async function checkRequest(
        c: AppContext,
        raw: Record<string, string | undefined>
    ): Promise<
        { request: AuthorizationRequest; client: ClientClaims } | Response
    > {
        const key = await signingKey(c);
        if (key instanceof Response)
            return c.html(
                errorPage("Authorization is not configured on this server."),
                503,
                pageHeaders()
            );
        const parsed = AuthorizationRequest.safeParse(raw);
        if (!parsed.success) {
            const detail = parsed.error.issues
                .map((i) => `${i.path.join(".")}: ${i.message}`)
                .join("; ");
            return c.html(
                errorPage(
                    `Invalid authorization request (${detail}). PKCE with S256 is required.`
                ),
                400,
                pageHeaders()
            );
        }
        if (
            parsed.data.resource !== undefined &&
            !isOwnResource(origin, parsed.data.resource)
        ) {
            return c.html(
                errorPage(
                    `invalid_target: this server does not serve ${parsed.data.resource}.`
                ),
                400,
                pageHeaders()
            );
        }
        const client = await verifiedClient(key, parsed.data.client_id);
        if (client === undefined) {
            return c.html(
                errorPage("Unknown client. Register the client again."),
                400,
                pageHeaders()
            );
        }
        if (!redirectMatches(client.redirect_uris, parsed.data.redirect_uri)) {
            return c.html(
                errorPage(
                    "The redirect address is not registered for this client."
                ),
                400,
                pageHeaders()
            );
        }
        return { request: parsed.data, client };
    }

    app.get("/oauth/authorize", async (c) => {
        const checked = await checkRequest(c, c.req.query());
        if (checked instanceof Response) return checked;
        return c.html(
            authorizePage(checked.request, checked.client.client_name),
            200,
            pageHeaders(checked.request.redirect_uri)
        );
    });

    app.post("/oauth/authorize", async (c) => {
        const body = await readBody(c);
        const { passcode, ...fields } = body;
        const checked = await checkRequest(c, fields);
        if (checked instanceof Response) return checked;
        const { request, client } = checked;
        const address = clientAddress(c);

        if (deps.limiter.blocked(address)) {
            return c.html(
                authorizePage(
                    request,
                    client.client_name,
                    "Too many attempts. Try again in 15 minutes."
                ),
                429,
                pageHeaders(request.redirect_uri)
            );
        }
        let workerKey: string | undefined;
        try {
            workerKey = await deps.secrets.get(WORKER_KEY_BINDING);
        } catch (error) {
            console.error("oauth: WORKER_API_KEY unreadable", error);
        }
        if (workerKey === undefined || workerKey === "") {
            return c.html(
                errorPage("Authorization is not configured on this server."),
                503,
                pageHeaders()
            );
        }
        if (
            passcode === undefined ||
            !(await constantTimeEqual(passcode, workerKey))
        ) {
            deps.limiter.fail(address);
            return c.html(
                authorizePage(
                    request,
                    client.client_name,
                    "That passcode is not correct."
                ),
                401,
                pageHeaders(request.redirect_uri)
            );
        }

        const key = await signingKey(c);
        if (key instanceof Response) return key;
        const claims: AuthCodeClaims = {
            typ: "code",
            iss: origin,
            aud: origin,
            jti: crypto.randomUUID(),
            client_id: request.client_id,
            redirect_uri: request.redirect_uri,
            code_challenge: request.code_challenge,
            exp: now() + AUTH_CODE_TTL_SECONDS,
        };
        const target = new URL(request.redirect_uri);
        target.searchParams.set("code", await signToken(key, claims));
        if (request.state !== undefined)
            target.searchParams.set("state", request.state);
        target.searchParams.set("iss", origin);
        // 303 so the browser follows a POST with a GET.
        return c.redirect(target.toString(), 303);
    });

    app.post("/oauth/token", async (c) => {
        const key = await signingKey(c);
        if (key instanceof Response) return key;
        const parsed = TokenRequest.safeParse(await readBody(c));
        if (!parsed.success) {
            const unsupported = parsed.error.issues.some(
                (i) => i.path[0] === "grant_type"
            );
            return oauthError(
                c,
                400,
                unsupported ? "unsupported_grant_type" : "invalid_request",
                parsed.error.issues
                    .map((i) => `${i.path.join(".")}: ${i.message}`)
                    .join("; ")
            );
        }
        const req = parsed.data;
        if (
            req.resource !== undefined &&
            !isOwnResource(origin, req.resource)
        ) {
            return oauthError(
                c,
                400,
                "invalid_target",
                `This server does not serve ${req.resource}.`
            );
        }
        const invalid = (why: string): Response =>
            oauthError(c, 400, "invalid_grant", why);

        // Verify everything first; consume the code only when it would succeed,
        // so a wrong verifier cannot burn a legitimate code.
        const code = await verifyToken(key, req.code, AuthCodeClaims);
        if (code?.iss !== origin || code.aud !== origin)
            return invalid("The authorization code is not valid.");
        if (code.exp <= now())
            return invalid("The authorization code has expired.");
        if (code.client_id !== req.client_id)
            return invalid("The code was issued to another client.");
        if (code.redirect_uri !== req.redirect_uri)
            return invalid(
                "redirect_uri does not match the authorization request."
            );
        if ((await verifiedClient(key, req.client_id)) === undefined)
            return invalid("Unknown client.");
        if (
            !(await constantTimeEqual(
                await pkceChallenge(req.code_verifier),
                code.code_challenge
            ))
        ) {
            return invalid("code_verifier does not match the code challenge.");
        }

        let first: boolean;
        try {
            first = await deps.guard.consume(code.jti, code.exp);
        } catch (error) {
            console.error("oauth: replay guard unavailable", error);
            return oauthError(
                c,
                503,
                "temporarily_unavailable",
                "Cannot redeem codes right now. Try again."
            );
        }
        if (!first) return invalid("The authorization code was already used.");

        const iat = now();
        const access: AccessTokenClaims = {
            typ: "access",
            iss: origin,
            aud: origin,
            jti: crypto.randomUUID(),
            client_id: req.client_id,
            scope: OAUTH_SCOPE,
            iat,
            exp: iat + ACCESS_TOKEN_TTL_SECONDS,
        };
        const response: TokenResponse = {
            access_token: await signToken(key, access),
            token_type: "Bearer",
            expires_in: ACCESS_TOKEN_TTL_SECONDS,
            scope: OAUTH_SCOPE,
        };
        return c.json(response, 200, NO_STORE);
    });
}
