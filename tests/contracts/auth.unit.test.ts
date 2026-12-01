import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    ACCESS_TOKEN_TTL_SECONDS,
    AuthorizationRequest,
    ClientRegistration,
    TokenRequest,
    TokenResponse,
    isAllowedRedirect,
    redirectMatches,
    wwwAuthenticate,
} from "../../src/contracts/auth.ts";

const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const authorize = {
    response_type: "code",
    client_id: "c",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
};

describe("auth contract", () => {
    it("grants at least 365 days and refuses a shorter response", () => {
        assert.ok(ACCESS_TOKEN_TTL_SECONDS >= 31_536_000);
        const body = {
            access_token: "t",
            token_type: "Bearer",
            scope: "mcp",
            expires_in: 31_536_000,
        };
        assert.equal(TokenResponse.safeParse(body).success, true);
        assert.equal(
            TokenResponse.safeParse({ ...body, expires_in: 31_535_999 })
                .success,
            false
        );
    });

    it("requires PKCE S256", () => {
        assert.equal(AuthorizationRequest.safeParse(authorize).success, true);
        for (const bad of [
            { code_challenge_method: "plain" },
            { code_challenge_method: undefined },
            { code_challenge: undefined },
            { code_challenge: "short" },
            { code_challenge: `${challenge}=` },
            { response_type: "token" },
        ]) {
            assert.equal(
                AuthorizationRequest.safeParse({ ...authorize, ...bad })
                    .success,
                false,
                JSON.stringify(bad)
            );
        }
    });

    it("requires a verifier of 43 to 128 characters", () => {
        const body = {
            grant_type: "authorization_code",
            code: "x",
            client_id: "c",
            redirect_uri: authorize.redirect_uri,
        };
        for (const [length, ok] of [
            [42, false],
            [43, true],
            [128, true],
            [129, false],
        ] as const) {
            assert.equal(
                TokenRequest.safeParse({
                    ...body,
                    code_verifier: "a".repeat(length),
                }).success,
                ok
            );
        }
        assert.equal(TokenRequest.safeParse(body).success, false);
    });

    it("allows https and loopback http only", () => {
        for (const ok of [
            "https://claude.ai/cb",
            "http://localhost:1234/cb",
            "http://127.0.0.1/cb",
            "http://[::1]:9/cb",
        ]) {
            assert.equal(isAllowedRedirect(ok), true, ok);
        }
        for (const bad of [
            "http://example.com/cb",
            "http://localhost.evil.example/cb",
            "javascript:alert(1)",
            "https://a.example/cb#x",
            "https://a.example/cb#",
            "https://user@a.example/cb",
            "https://:pw@a.example/cb",
            "not a url",
        ]) {
            assert.equal(isAllowedRedirect(bad), false, bad);
        }
        assert.equal(
            ClientRegistration.safeParse({ redirect_uris: [] }).success,
            false
        );
        // client_id carries these, so an unbounded URI is an unbounded id.
        const long = `https://a.example/${"x".repeat(2_048)}`;
        assert.equal(
            ClientRegistration.safeParse({ redirect_uris: [long] }).success,
            false
        );
    });

    it("matches redirects exactly, except a loopback port", () => {
        const https = ["https://a.example/cb"];
        assert.equal(redirectMatches(https, "https://a.example/cb"), true);
        for (const bad of [
            "https://a.example/cb/",
            "https://a.example/cb?x=1",
            "https://a.example:8443/cb",
            "https://b.example/cb",
        ]) {
            assert.equal(redirectMatches(https, bad), false, bad);
        }
        const loop = ["http://localhost:1/cb"];
        assert.equal(redirectMatches(loop, "http://localhost:2/cb"), true);
        assert.equal(redirectMatches(loop, "http://127.0.0.1:2/cb"), false);
        assert.equal(redirectMatches(loop, "http://localhost:2/other"), false);
        assert.equal(redirectMatches(loop, "http://localhost:2/cb?q"), false);
        assert.equal(redirectMatches(loop, "http://localhost:2/cb?q=1"), false);
        assert.equal(redirectMatches(loop, "https://localhost:2/cb"), false);
        assert.equal(redirectMatches(["bad"], "http://localhost/cb"), false);
        assert.equal(
            redirectMatches(
                ["http://evil.example/cb"],
                "http://evil.example/cb"
            ),
            false
        );
    });

    it("points a 401 at the protected-resource metadata", () => {
        assert.match(
            wwwAuthenticate("https://w.example"),
            /resource_metadata="https:\/\/w\.example\/\.well-known\/oauth-protected-resource"/
        );
    });
});
