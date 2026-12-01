import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    ACCESS_TOKEN_TTL_SECONDS,
    MIN_GRANT_SECONDS,
    type CodeReplayGuard,
    type SecretResolver,
} from "../../src/contracts/auth.ts";
import { WaybackAuthenticator } from "../../src/auth/authenticator.ts";
import {
    base64UrlEncode,
    pkceChallenge,
    signToken,
} from "../../src/auth/crypto.ts";
import {
    MemoryReplayGuard,
    PasscodeLimiter,
} from "../../src/auth/replay-guard.ts";
import { createApp, type AppDeps } from "../../src/http/app.ts";
import { SCALAR_ASSET, SWAGGER_ASSETS } from "../../src/http/ui.ts";
import { fakeFetch, testContext } from "../helpers.ts";

const ORIGIN = "https://wayback.example.com";
const KEY = "worker-api-key-0123456789abcdef0123456789";
const LEGACY = "legacy-token-abc";

function secrets(values: Record<string, string | undefined>): SecretResolver {
    return { get: (name) => Promise.resolve(values[name]) };
}

const SNAPSHOT_HTML =
    "<html><body><main><h1>Hello</h1><p>World of archives, with enough text to count as content for the extractor.</p></main></body></html>";

function build(
    overrides: Partial<AppDeps> & {
        values?: Record<string, string | undefined>;
    } = {}
) {
    const resolver = secrets(
        overrides.values ?? { WORKER_API_KEY: KEY, MCP_AUTH_TOKEN: LEGACY }
    );
    const deps: AppDeps = {
        origin: ORIGIN,
        secrets: resolver,
        authenticator: new WaybackAuthenticator({
            origin: ORIGIN,
            secrets: resolver,
        }),
        replayGuard: new MemoryReplayGuard(),
        toolContext: () =>
            testContext(
                fakeFetch([
                    {
                        url: "archive.org/wayback/available",
                        body: JSON.stringify({
                            url: "https://example.com",
                            archived_snapshots: {
                                closest: {
                                    status: "200",
                                    available: true,
                                    url: "x",
                                    timestamp: "20240101120000",
                                },
                            },
                        }),
                    },
                    {
                        url: "20240101120000id_",
                        body: SNAPSHOT_HTML,
                        headers: { "Content-Type": "text/html" },
                    },
                ])
            ),
        ...overrides,
    };
    return createApp(deps);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const MCP_HEADERS = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
};
const INITIALIZE = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
    },
});

describe("auth gate", () => {
    it("answers 503 when no key resolves, never open access", async () => {
        const app = build({ values: {} });
        const res = await app.request("/mcp", {
            method: "POST",
            headers: MCP_HEADERS,
            body: INITIALIZE,
        });
        assert.equal(res.status, 503);
    });

    it("answers 503 when the secret store throws", async () => {
        const failing: SecretResolver = {
            get: () => Promise.reject(new Error("store down")),
        };
        const app = build({
            secrets: failing,
            authenticator: new WaybackAuthenticator({
                origin: ORIGIN,
                secrets: failing,
            }),
        });
        const res = await app.request("/api/tools/get_archived_url", {
            method: "POST",
            headers: bearer(KEY),
        });
        assert.equal(res.status, 503);
    });

    it("answers 401 with WWW-Authenticate resource_metadata", async () => {
        const app = build();
        for (const headers of [
            {},
            bearer("wrong"),
            { Authorization: "Basic abc" },
        ]) {
            const res = await app.request("/mcp", {
                method: "POST",
                headers: { ...MCP_HEADERS, ...headers },
                body: INITIALIZE,
            });
            assert.equal(res.status, 401);
            assert.equal(
                res.headers.get("WWW-Authenticate"),
                `Bearer realm="mcp-wayback-machine", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`
            );
        }
    });

    it("gates unknown and suffixed paths", async () => {
        const app = build();
        for (const path of [
            "/nope",
            "/health/",
            "/openapi.json.bak",
            "/%2Fhealth",
        ]) {
            assert.equal((await app.request(path)).status, 401, path);
        }
    });

    it("accepts WORKER_API_KEY and the legacy MCP_AUTH_TOKEN", async () => {
        const app = build();
        for (const token of [KEY, LEGACY]) {
            const res = await app.request("/mcp", {
                method: "POST",
                headers: { ...MCP_HEADERS, ...bearer(token) },
                body: INITIALIZE,
            });
            assert.equal(res.status, 200, token);
        }
    });

    it("works with only the legacy key configured", async () => {
        const values = { MCP_AUTH_TOKEN: LEGACY };
        const app = build({
            values,
            authenticator: new WaybackAuthenticator({
                origin: ORIGIN,
                secrets: secrets(values),
            }),
        });
        const ok = await app.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(LEGACY) },
            body: INITIALIZE,
        });
        assert.equal(ok.status, 200);
        const reg = await app.request("/oauth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ redirect_uris: ["https://claude.ai/cb"] }),
        });
        assert.equal(reg.status, 503);
    });
});

describe("MCP endpoint", () => {
    it("serves MCP on /mcp and POST / with absolute PNG-first icons", async () => {
        const app = build();
        for (const path of ["/mcp", "/"]) {
            const res = await app.request(path, {
                method: "POST",
                headers: { ...MCP_HEADERS, ...bearer(KEY) },
                body: INITIALIZE,
            });
            assert.equal(res.status, 200);
            const body = (await res.json()) as {
                result: {
                    serverInfo: {
                        name: string;
                        icons: { src: string; mimeType: string }[];
                    };
                };
            };
            assert.equal(body.result.serverInfo.name, "mcp-wayback-machine");
            assert.deepEqual(
                body.result.serverInfo.icons.map((i) => [i.src, i.mimeType]),
                [
                    [`${ORIGIN}/icon-128.png`, "image/png"],
                    [`${ORIGIN}/favicon.svg`, "image/svg+xml"],
                ]
            );
        }
    });
});

describe("public documents", () => {
    it("serves an OpenAPI 3.1 document built from the tool schemas", async () => {
        const res = await build().request("/openapi.json");
        assert.equal(res.status, 200);
        const doc = (await res.json()) as {
            openapi: string;
            servers: { url: string }[];
            paths: Record<
                string,
                Record<
                    string,
                    {
                        operationId: string;
                        security: unknown[];
                        requestBody: {
                            content: Record<
                                string,
                                {
                                    schema: {
                                        properties: Record<
                                            string,
                                            { description?: string }
                                        >;
                                    };
                                }
                            >;
                        };
                    }
                >
            >;
            components: { securitySchemes: Record<string, unknown> };
        };
        assert.equal(doc.openapi, "3.1.0");
        const op = doc.paths["/api/tools/get_archived_url"]?.post;
        assert.ok(op !== undefined);
        assert.equal(op.operationId, "getArchivedUrl");
        assert.deepEqual(op.security, [{ bearerAuth: [] }]);
        const props =
            op.requestBody.content["application/json"]?.schema.properties ?? {};
        // The MCP tool's .meta() descriptions reach the REST schema.
        assert.match(props.selector?.description ?? "", /CSS selector/);
        assert.ok(doc.paths["/api/tools/discover_site_structure"]?.post);
        assert.ok(doc.components.securitySchemes.bearerAuth);
        const ids = Object.values(doc.paths).flatMap((m) =>
            Object.values(m).map((o) => o.operationId)
        );
        assert.equal(new Set(ids).size, ids.length, "operationIds are unique");
    });

    it("serves /scalar and /swagger with pinned SRI assets bound to /openapi.json", async () => {
        const app = build();
        const scalar = await (await app.request("/scalar")).text();
        assert.match(scalar, /data-url="\/openapi\.json"/);
        assert.ok(scalar.includes(`integrity="${SCALAR_ASSET.integrity}"`));
        assert.match(SCALAR_ASSET.src, /@\d+\.\d+\.\d+\//);
        const swagger = await app.request("/swagger");
        assert.equal(swagger.headers.get("X-Frame-Options"), "DENY");
        const html = await swagger.text();
        assert.ok(
            html.includes(`integrity="${SWAGGER_ASSETS.script.integrity}"`)
        );
        assert.ok(html.includes(`integrity="${SWAGGER_ASSETS.css.integrity}"`));
        assert.match(html, /url: "\/openapi\.json"/);
    });

    it("reports health with component names and states only", async () => {
        const ok = await build({
            health: () =>
                Promise.resolve([
                    { name: "storage", state: "degraded", required: false },
                ]),
        }).request("/health");
        assert.equal(ok.status, 200);
        const body = (await ok.json()) as {
            status: string;
            components: unknown[];
        };
        assert.equal(body.status, "degraded");
        assert.deepEqual(body.components, [
            { name: "auth", state: "ok" },
            { name: "storage", state: "degraded" },
        ]);

        const down = await build({
            values: { MCP_AUTH_TOKEN: LEGACY },
        }).request("/health");
        assert.equal(down.status, 503);
        assert.equal(
            ((await down.json()) as { status: string }).status,
            "down"
        );

        const broken = await build({
            health: () =>
                Promise.reject(new Error("secret host db.internal:5432")),
        }).request("/health");
        const text = await broken.text();
        assert.doesNotMatch(text, /db\.internal/);
        assert.match(text, /"services","state":"down"/);
    });

    it("serves icons from the assets binding without credentials", async () => {
        const app = build({
            assets: {
                fetch: (req) =>
                    Promise.resolve(
                        new URL(req.url).pathname === "/icon-128.png"
                            ? new Response("png", {
                                  headers: { "Content-Type": "image/png" },
                              })
                            : new Response("missing", { status: 404 })
                    ),
            },
        });
        const icon = await app.request("/icon-128.png");
        assert.equal(icon.status, 200);
        assert.equal(icon.headers.get("Content-Type"), "image/png");
        assert.equal((await app.request("/og.png")).status, 404);
        assert.equal((await build().request("/favicon.svg")).status, 404);
    });

    it("publishes OAuth discovery metadata", async () => {
        const app = build();
        const as = (await (
            await app.request("/.well-known/oauth-authorization-server")
        ).json()) as Record<string, unknown>;
        assert.equal(as.issuer, ORIGIN);
        assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
        assert.deepEqual(as.grant_types_supported, ["authorization_code"]);
        assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
        const bare = (await (
            await app.request("/.well-known/oauth-protected-resource")
        ).json()) as Record<string, unknown>;
        assert.equal(bare.resource, ORIGIN);
        assert.deepEqual(bare.authorization_servers, [ORIGIN]);
        const mcp = (await (
            await app.request("/.well-known/oauth-protected-resource/mcp")
        ).json()) as Record<string, unknown>;
        assert.equal(mcp.resource, `${ORIGIN}/mcp`);
    });

    it("sends CORS on discovery, registration and token only", async () => {
        const app = build();
        const pre = await app.request("/oauth/token", { method: "OPTIONS" });
        assert.equal(pre.status, 204);
        assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "*");
        const meta = await app.request(
            "/.well-known/oauth-authorization-server"
        );
        assert.equal(meta.headers.get("Access-Control-Allow-Origin"), "*");
        const reg = await register(app);
        assert.equal(reg.headers.get("Access-Control-Allow-Origin"), "*");
        const page = await app.request("/scalar");
        assert.equal(page.headers.get("Access-Control-Allow-Origin"), null);
    });
});

describe("REST tool routes", () => {
    it("runs a tool with the same schema as MCP", async () => {
        const res = await build().request("/api/tools/get_archived_url", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...bearer(KEY) },
            body: JSON.stringify({ url: "https://example.com" }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
            success: boolean;
            content: string;
        };
        assert.equal(body.success, true);
        assert.match(body.content, /^# Hello/);
    });

    it("rejects an invalid body with ErrorBody", async () => {
        const res = await build().request("/api/tools/get_archived_url", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...bearer(KEY) },
            body: JSON.stringify({ url: "javascript:alert(1)" }),
        });
        assert.equal(res.status, 400);
        const body = (await res.json()) as { error: { code: string } };
        assert.equal(body.error.code, "invalid_request");
    });
});

// ---------------------------------------------------------------- OAuth flow

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));

async function register(
    app: ReturnType<typeof build>,
    redirect_uris: string[] = [REDIRECT]
) {
    return app.request("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris, client_name: "Claude" }),
    });
}

async function authorizeFields(
    app: ReturnType<typeof build>,
    extra: Record<string, string> = {}
) {
    const client = (await (await register(app)).json()) as {
        client_id: string;
    };
    return {
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: REDIRECT,
        code_challenge: await pkceChallenge(VERIFIER),
        code_challenge_method: "S256",
        state: "st<ate>",
        ...extra,
    };
}

function form(fields: Record<string, string>): RequestInit {
    return {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
    };
}

async function getCode(app: ReturnType<typeof build>) {
    const fields = await authorizeFields(app);
    const res = await app.request(
        "/oauth/authorize",
        form({ ...fields, passcode: KEY })
    );
    assert.equal(res.status, 303);
    const location = new URL(res.headers.get("Location") ?? "");
    return { fields, location, code: location.searchParams.get("code") ?? "" };
}

function tokenRequest(fields: Record<string, string>): RequestInit {
    return form({
        grant_type: "authorization_code",
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
        ...fields,
    });
}

describe("OAuth 2.1", () => {
    it("registers a client statelessly and rejects non-loopback http redirects", async () => {
        const app = build();
        const ok = await register(app, [REDIRECT, "http://127.0.0.1:33418/cb"]);
        assert.equal(ok.status, 201);
        const body = (await ok.json()) as {
            client_id: string;
            token_endpoint_auth_method: string;
        };
        assert.equal(body.token_endpoint_auth_method, "none");
        assert.ok(body.client_id.includes("."));
        assert.equal(
            (await register(app, ["http://evil.example/cb"])).status,
            400
        );
        assert.equal(
            (await register(app, ["https://a.example/cb#frag"])).status,
            400
        );
    });

    it("shows a Passcode page naming the redirect host, never the key name", async () => {
        const app = build();
        const fields = await authorizeFields(app);
        const res = await app.request(
            `/oauth/authorize?${new URLSearchParams(fields).toString()}`
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("Cache-Control"), "no-store");
        const csp = res.headers.get("Content-Security-Policy") ?? "";
        assert.match(csp, /frame-ancestors 'none'/);
        // Chrome applies form-action to the redirect after the POST.
        assert.match(csp, /form-action 'self' https:\/\/claude\.ai;/);
        const html = await res.text();
        assert.match(html, /Passcode/);
        assert.match(html, /claude\.ai/);
        assert.doesNotMatch(html, /WORKER_API_KEY|MCP_AUTH_TOKEN/);
        assert.match(html, /value="st&lt;ate&gt;"/);
        assert.doesNotMatch(html, /st<ate>/);
    });

    it("refuses plain PKCE and missing challenges on GET and POST", async () => {
        const app = build();
        const plain = await authorizeFields(app, {
            code_challenge_method: "plain",
        });
        assert.equal(
            (
                await app.request(
                    `/oauth/authorize?${new URLSearchParams(plain).toString()}`
                )
            ).status,
            400
        );
        assert.equal(
            (
                await app.request(
                    "/oauth/authorize",
                    form({ ...plain, passcode: KEY })
                )
            ).status,
            400
        );
        const missing: Record<string, string> = await authorizeFields(app);
        delete missing.code_challenge;
        assert.equal(
            (
                await app.request(
                    "/oauth/authorize",
                    form({ ...missing, passcode: KEY })
                )
            ).status,
            400
        );
    });

    it("refuses an unregistered redirect and a forged client without redirecting", async () => {
        const app = build();
        const fields = await authorizeFields(app, {
            redirect_uri: "https://attacker.example/cb",
        });
        const res = await app.request(
            `/oauth/authorize?${new URLSearchParams(fields).toString()}`
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get("Location"), null);
        const forged = await authorizeFields(app, { client_id: "abc.def" });
        assert.equal(
            (
                await app.request(
                    `/oauth/authorize?${new URLSearchParams(forged).toString()}`
                )
            ).status,
            400
        );
    });

    it("accepts only this server as the resource indicator", async () => {
        const app = build();
        for (const resource of [
            ORIGIN,
            `${ORIGIN}/`,
            `${ORIGIN}/mcp`,
            `${ORIGIN}/mcp/`,
        ]) {
            const ok = await authorizeFields(app, { resource });
            const res = await app.request(
                `/oauth/authorize?${new URLSearchParams(ok).toString()}`
            );
            assert.equal(res.status, 200, resource);
        }
        const bad = await authorizeFields(app, {
            resource: "https://other.example/mcp",
        });
        const res = await app.request(
            `/oauth/authorize?${new URLSearchParams(bad).toString()}`
        );
        assert.equal(res.status, 400);
        assert.match(await res.text(), /invalid_target/);

        const { fields, code } = await getCode(app);
        const tok = await app.request(
            "/oauth/token",
            tokenRequest({
                code,
                client_id: fields.client_id,
                resource: "https://other.example/mcp",
            })
        );
        assert.equal(
            ((await tok.json()) as { error: string }).error,
            "invalid_target"
        );
        const good = await app.request(
            "/oauth/token",
            tokenRequest({
                code,
                client_id: fields.client_id,
                resource: `${ORIGIN}/mcp`,
            })
        );
        assert.equal(good.status, 200, "the code survives a refused resource");
    });

    it("rejects a wrong passcode and rate-limits repeated failures", async () => {
        const app = build({ limiter: new PasscodeLimiter(3) });
        const fields = await authorizeFields(app);
        for (let i = 0; i < 3; i++) {
            const res = await app.request(
                "/oauth/authorize",
                form({ ...fields, passcode: "nope" })
            );
            assert.equal(res.status, 401);
            assert.match(await res.text(), /not correct/);
        }
        const blocked = await app.request(
            "/oauth/authorize",
            form({ ...fields, passcode: KEY })
        );
        assert.equal(blocked.status, 429);
    });

    it("issues a code with state and iss, then a one-year token, exactly once", async () => {
        const app = build();
        const { fields, location, code } = await getCode(app);
        assert.equal(location.origin + location.pathname, REDIRECT);
        assert.equal(location.searchParams.get("state"), "st<ate>");
        assert.equal(location.searchParams.get("iss"), ORIGIN);

        const res = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: fields.client_id })
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("Cache-Control"), "no-store");
        const token = (await res.json()) as {
            access_token: string;
            expires_in: number;
            token_type: string;
            scope: string;
        };
        assert.equal(token.token_type, "Bearer");
        assert.equal(token.expires_in, ACCESS_TOKEN_TTL_SECONDS);
        assert.ok(token.expires_in >= MIN_GRANT_SECONDS);
        assert.equal(token.scope, "mcp");

        const mcp = await app.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(token.access_token) },
            body: INITIALIZE,
        });
        assert.equal(mcp.status, 200);

        const replay = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: fields.client_id })
        );
        assert.equal(replay.status, 400);
        assert.equal(
            ((await replay.json()) as { error: string }).error,
            "invalid_grant"
        );
    });

    it("verifies before consuming: a wrong verifier does not burn the code", async () => {
        const app = build();
        const { fields, code } = await getCode(app);
        const wrong = await app.request(
            "/oauth/token",
            tokenRequest({
                code,
                client_id: fields.client_id,
                code_verifier: "x".repeat(43),
            })
        );
        assert.equal(wrong.status, 400);
        const right = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: fields.client_id })
        );
        assert.equal(right.status, 200);
    });

    it("binds client_id and redirect_uri into the code", async () => {
        const app = build();
        const { code } = await getCode(app);
        // Identical metadata in the same second signs to the same client_id, so vary it.
        const other = (await (
            await register(app, [REDIRECT, "https://claude.ai/alt"])
        ).json()) as { client_id: string };
        const res1 = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: other.client_id })
        );
        assert.equal(res1.status, 400);
        const { fields, code: code2 } = await getCode(app);
        const res2 = await app.request(
            "/oauth/token",
            tokenRequest({
                code: code2,
                client_id: fields.client_id,
                redirect_uri: "https://claude.ai/other",
            })
        );
        assert.equal(res2.status, 400);
    });

    it("answers 503 and keeps the code when the replay guard is unreachable", async () => {
        let down = true;
        const memory = new MemoryReplayGuard();
        const guard: CodeReplayGuard = {
            consume: (jti, exp) =>
                down
                    ? Promise.reject(new Error("D1 down"))
                    : memory.consume(jti, exp),
        };
        const app = build({ replayGuard: guard });
        const { fields, code } = await getCode(app);
        const res = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: fields.client_id })
        );
        assert.equal(res.status, 503);
        down = false;
        assert.equal(
            (
                await app.request(
                    "/oauth/token",
                    tokenRequest({ code, client_id: fields.client_id })
                )
            ).status,
            200
        );
    });

    it("rejects an expired code and an unsupported grant type", async () => {
        let clock = 1_000_000;
        const now = () => clock;
        const resolver = secrets({ WORKER_API_KEY: KEY });
        const app = build({
            now,
            secrets: resolver,
            authenticator: new WaybackAuthenticator({
                origin: ORIGIN,
                secrets: resolver,
                now,
            }),
        });
        const { fields, code } = await getCode(app);
        clock += 301;
        const res = await app.request(
            "/oauth/token",
            tokenRequest({ code, client_id: fields.client_id })
        );
        assert.match(
            ((await res.json()) as { error_description: string })
                .error_description,
            /expired/
        );
        const bad = await app.request(
            "/oauth/token",
            form({ grant_type: "refresh_token" })
        );
        assert.equal(
            ((await bad.json()) as { error: string }).error,
            "unsupported_grant_type"
        );
    });

    it("accepts only tokens signed with the HKDF key for this origin, before they expire", async () => {
        const app = build();
        const { fields, code } = await getCode(app);
        const { access_token } = (await (
            await app.request(
                "/oauth/token",
                tokenRequest({ code, client_id: fields.client_id })
            )
        ).json()) as { access_token: string };
        const otherOrigin = build({
            origin: "https://other.example.com",
            authenticator: new WaybackAuthenticator({
                origin: "https://other.example.com",
                secrets: secrets({ WORKER_API_KEY: KEY }),
            }),
        });
        const res = await otherOrigin.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(access_token) },
            body: INITIALIZE,
        });
        assert.equal(
            res.status,
            401,
            "a token for another deployment is refused"
        );

        // A token signed with the raw shared key (the house template) is refused.
        const rawKey = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(KEY),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"]
        );
        const now = Math.floor(Date.now() / 1000);
        const forged = await signToken(rawKey, {
            typ: "access",
            iss: ORIGIN,
            aud: ORIGIN,
            jti: crypto.randomUUID(),
            client_id: "x",
            scope: "mcp",
            iat: now,
            exp: now + 3600,
        });
        const forgedRes = await app.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(forged) },
            body: INITIALIZE,
        });
        assert.equal(forgedRes.status, 401);

        const later = build({
            authenticator: new WaybackAuthenticator({
                origin: ORIGIN,
                secrets: secrets({ WORKER_API_KEY: KEY }),
                now: () => now + ACCESS_TOKEN_TTL_SECONDS + 60,
            }),
        });
        const expired = await later.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(access_token) },
            body: INITIALIZE,
        });
        assert.equal(expired.status, 401);
    });

    it("rotating WORKER_API_KEY revokes issued tokens", async () => {
        const app = build();
        const { fields, code } = await getCode(app);
        const { access_token } = (await (
            await app.request(
                "/oauth/token",
                tokenRequest({ code, client_id: fields.client_id })
            )
        ).json()) as { access_token: string };
        const rotated = secrets({ WORKER_API_KEY: `${KEY}-rotated` });
        const after = build({
            secrets: rotated,
            authenticator: new WaybackAuthenticator({
                origin: ORIGIN,
                secrets: rotated,
            }),
        });
        const res = await after.request("/mcp", {
            method: "POST",
            headers: { ...MCP_HEADERS, ...bearer(access_token) },
            body: INITIALIZE,
        });
        assert.equal(res.status, 401);
    });
});
