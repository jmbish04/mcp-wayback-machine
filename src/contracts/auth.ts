/**
 * Authentication contract (M4, M5): OAuth 2.1 with PKCE S256, plus a
 * WORKER_API_KEY bearer from a Cloudflare Secret Store binding.
 *
 * Contract: docs/architecture/contracts.md, section 3.
 */

import * as z from "zod";

export const MIN_GRANT_SECONDS = 365 * 24 * 60 * 60;
/**
 * `expires_in` and the signed `exp` both come from this one constant.
 * May be raised; never set it below MIN_GRANT_SECONDS.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;
export const AUTH_CODE_TTL_SECONDS = 300;

export const OAUTH_SCOPE = "mcp";
/** HKDF info. Keeps these tokens useless to other Workers, and vice versa. */
export const SIGNING_KEY_INFO = "mcp-wayback-machine/oauth/v1";
export const WORKER_KEY_BINDING = "WORKER_API_KEY";
/** Pre-M5 key, still honoured when set. */
export const LEGACY_KEY_BINDING = "MCP_AUTH_TOKEN";

const base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** https anywhere; http only to a loopback host. No fragment, no userinfo. */
export function isAllowedRedirect(uri: string): boolean {
    let url: URL;
    try {
        url = new URL(uri);
    } catch {
        return false;
    }
    if (uri.includes("#") || url.username !== "" || url.password !== "") {
        return false;
    }
    if (url.protocol === "https:") return true;
    return (
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
}

/**
 * Exact match against the registered URIs. For http loopback only, the port
 * may differ (RFC 8252 section 7.3).
 */
export function redirectMatches(
    registered: readonly string[],
    presented: string
): boolean {
    if (!isAllowedRedirect(presented)) return false;
    return registered.some((candidate) => {
        if (candidate === presented) return true;
        if (!isAllowedRedirect(candidate)) return false;
        const a = new URL(candidate);
        const b = new URL(presented);
        if (a.protocol !== "http:" || b.protocol !== "http:") return false;
        return (
            a.hostname === b.hostname &&
            a.pathname === b.pathname &&
            a.search === b.search
        );
    });
}

export const RedirectUri = z
    .string()
    .max(2_048)
    .refine(isAllowedRedirect, "redirect_uri must be https or http loopback");

/** RFC 7591 dynamic client registration body. Unknown keys are dropped. */
export const ClientRegistration = z.object({
    redirect_uris: z.array(RedirectUri).min(1).max(10),
    client_name: z.string().trim().min(1).max(120).optional(),
});
export type ClientRegistration = z.output<typeof ClientRegistration>;

/** Query of GET /oauth/authorize, repeated as hidden fields on the POST. */
export const AuthorizationRequest = z.object({
    response_type: z.literal("code"),
    client_id: z.string().min(1),
    redirect_uri: RedirectUri,
    code_challenge: base64Url43,
    code_challenge_method: z.literal("S256"),
    state: z.string().max(2_048).optional(),
    scope: z.string().optional(),
    resource: z.url().optional(),
});
export type AuthorizationRequest = z.output<typeof AuthorizationRequest>;

/** Form body of POST /oauth/token. */
export const TokenRequest = z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string().min(1),
    client_id: z.string().min(1),
    redirect_uri: RedirectUri,
    code_verifier: z.string().regex(/^[A-Za-z0-9\-._~]{43,128}$/),
    resource: z.url().optional(),
});
export type TokenRequest = z.output<typeof TokenRequest>;

export const TokenResponse = z.object({
    access_token: z.string().min(1),
    token_type: z.literal("Bearer"),
    expires_in: z.int().min(MIN_GRANT_SECONDS),
    scope: z.literal(OAUTH_SCOPE),
});
export type TokenResponse = z.output<typeof TokenResponse>;

/** Signed into `client_id`, so registration needs no client table. */
export const ClientClaims = z.object({
    typ: z.literal("client"),
    iss: z.url(),
    redirect_uris: z.array(RedirectUri).min(1),
    client_name: z.string().optional(),
    iat: z.int(),
});
export type ClientClaims = z.output<typeof ClientClaims>;

/** Signed into an authorization code. Single use, through CodeReplayGuard. */
export const AuthCodeClaims = z.object({
    typ: z.literal("code"),
    iss: z.url(),
    aud: z.url(),
    jti: z.uuid(),
    client_id: z.string().min(1),
    redirect_uri: RedirectUri,
    code_challenge: base64Url43,
    exp: z.int(),
});
export type AuthCodeClaims = z.output<typeof AuthCodeClaims>;

/** Signed into an access token. `iss` and `aud` are this deployment. */
export const AccessTokenClaims = z.object({
    typ: z.literal("access"),
    iss: z.url(),
    aud: z.url(),
    jti: z.uuid(),
    client_id: z.string().min(1),
    scope: z.literal(OAUTH_SCOPE),
    iat: z.int(),
    exp: z.int(),
});
export type AccessTokenClaims = z.output<typeof AccessTokenClaims>;

/**
 * Compare every byte of the longer input; never return early on length.
 * Comparing SHA-256 digests of both inputs satisfies this.
 */
export type ConstantTimeEqual = (a: string, b: string) => Promise<boolean>;

/** Resolves through src/utils/secrets.ts. A Secret Store binding is async. */
export interface SecretResolver {
    /** Undefined only when the binding is absent. Throws on a read error. */
    get(name: string): Promise<string | undefined>;
}

/** Makes an authorization code single-use. */
export interface CodeReplayGuard {
    /**
     * Atomic insert. True the first time a jti is seen, false ever after.
     * Must throw, not return true, when its store is unreachable.
     */
    consume(jti: string, expiresAt: number): Promise<boolean>;
}

export type AuthMethod = "worker_key" | "legacy_key" | "oauth";

export type AuthDecision =
    | { readonly ok: true; readonly method: AuthMethod }
    /** 401 with WWW-Authenticate and resource_metadata. */
    | { readonly ok: false; readonly status: 401 }
    /** 503: no key could be resolved. Never fall through to open access. */
    | { readonly ok: false; readonly status: 503 };

export interface Authenticator {
    authenticate(request: Request): Promise<AuthDecision>;
}

/** The header that makes an MCP client start the OAuth flow. */
export function wwwAuthenticate(origin: string): string {
    return `Bearer realm="mcp-wayback-machine", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}
