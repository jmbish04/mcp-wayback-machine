import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as z from "zod";
import {
    bearerToken,
    SigningKeys,
    WaybackAuthenticator,
} from "../../src/auth/authenticator.ts";
import {
    base64UrlDecode,
    base64UrlEncode,
    constantTimeEqual,
    deriveSigningKey,
    pkceChallenge,
    signToken,
    verifyToken,
} from "../../src/auth/crypto.ts";
import { escapeHtml } from "../../src/auth/oauth.ts";
import {
    D1ReplayGuard,
    MAX_TRACKED_CLIENTS,
    MemoryReplayGuard,
    probeReplayStore,
    PasscodeLimiter,
    type D1Like,
    type D1StatementLike,
} from "../../src/auth/replay-guard.ts";

describe("crypto", () => {
    it("round-trips base64url and rejects foreign alphabets", () => {
        const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
        const text = base64UrlEncode(bytes);
        assert.match(text, /^[A-Za-z0-9_-]+$/);
        assert.deepEqual([...base64UrlDecode(text)], [...bytes]);
        assert.throws(() => base64UrlDecode("a+b/"), /base64url/);
    });

    it("compares in constant time, including different lengths", async () => {
        assert.equal(await constantTimeEqual("secret", "secret"), true);
        assert.equal(await constantTimeEqual("secret", "secreT"), false);
        assert.equal(await constantTimeEqual("secret", "secret-longer"), false);
        assert.equal(await constantTimeEqual("", ""), true);
    });

    it("computes the RFC 7636 S256 challenge", async () => {
        // Appendix B of RFC 7636.
        assert.equal(
            await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    });

    it("signs and verifies, rejecting tampering, other keys and bad shapes", async () => {
        const key = await deriveSigningKey("k1");
        const other = await deriveSigningKey("k2");
        const Schema = z.object({ a: z.number() });
        const token = await signToken(key, { a: 1 });
        assert.deepEqual(await verifyToken(key, token, Schema), { a: 1 });
        assert.equal(await verifyToken(other, token, Schema), undefined);
        const [payload = "", sig = ""] = token.split(".");
        const forgedPayload = base64UrlEncode(
            new TextEncoder().encode(JSON.stringify({ a: 2 }))
        );
        assert.equal(
            await verifyToken(key, `${forgedPayload}.${sig}`, Schema),
            undefined
        );
        assert.equal(await verifyToken(key, payload, Schema), undefined);
        assert.equal(await verifyToken(key, `${token}.x`, Schema), undefined);
        assert.equal(
            await verifyToken(key, `${payload}.!!`, Schema),
            undefined
        );
        assert.equal(
            await verifyToken(key, await signToken(key, { a: "x" }), Schema),
            undefined
        );
    });
});

describe("bearerToken", () => {
    const req = (h?: string) =>
        new Request(
            "https://x",
            h === undefined ? {} : { headers: { Authorization: h } }
        );

    it("parses Bearer headers only", () => {
        assert.equal(bearerToken(req("Bearer abc")), "abc");
        assert.equal(bearerToken(req("bearer  abc ")), "abc");
        assert.equal(bearerToken(req("Bearer a b")), undefined);
        assert.equal(bearerToken(req("Basic abc")), undefined);
        assert.equal(bearerToken(req()), undefined);
    });
});

describe("SigningKeys", () => {
    it("re-derives when the key rotates and reports absence", async () => {
        let value: string | undefined = "one";
        const keys = new SigningKeys({ get: () => Promise.resolve(value) });
        const k1 = await keys.get();
        assert.equal(await keys.get(), k1);
        value = "two";
        assert.notEqual(await keys.get(), k1);
        value = undefined;
        assert.equal(await keys.get(), undefined);
    });
});

describe("WaybackAuthenticator", () => {
    it("rejects a dotted token that is not a valid access token", async () => {
        const auth = new WaybackAuthenticator({
            origin: "https://o.example",
            secrets: {
                get: (n) =>
                    Promise.resolve(n === "WORKER_API_KEY" ? "key" : undefined),
            },
        });
        const decision = await auth.authenticate(
            new Request("https://o.example/mcp", {
                headers: { Authorization: "Bearer a.b" },
            })
        );
        assert.deepEqual(decision, { ok: false, status: 401 });
    });
});

describe("escapeHtml", () => {
    it("escapes all five HTML-significant characters", () => {
        assert.equal(
            escapeHtml(`<a href="x" title='y'>&</a>`),
            "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;"
        );
    });
});

describe("MemoryReplayGuard", () => {
    it("accepts a jti once and forgets it after expiry", async () => {
        let now = 100;
        const guard = new MemoryReplayGuard(() => now);
        assert.equal(await guard.consume("a", 150), true);
        assert.equal(await guard.consume("a", 150), false);
        now = 200;
        assert.equal(await guard.consume("a", 300), true);
    });
});

interface RecordedStatement extends D1StatementLike {
    sql: string;
    values: unknown[];
}

/** Minimal D1 fake that records SQL and models ON CONFLICT DO NOTHING. */
function fakeD1(fail = false) {
    const rows = new Map<string, number>();
    const log: { sql: string; values: unknown[] }[] = [];
    const statements = new WeakMap<D1StatementLike, RecordedStatement>();
    const statement = (
        sql: string,
        values: unknown[] = []
    ): D1StatementLike => {
        const s: RecordedStatement = {
            sql,
            values,
            bind: (...v: unknown[]) => statement(sql, v),
        };
        statements.set(s, s);
        return s;
    };
    const db: D1Like = {
        prepare: (sql) => statement(sql),
        batch: (list) => {
            if (fail) return Promise.reject(new Error("D1 unavailable"));
            return Promise.resolve(
                list.map((item) => {
                    const s = statements.get(item);
                    if (s === undefined) throw new Error("unknown statement");
                    log.push({ sql: s.sql, values: s.values });
                    if (s.sql.startsWith("DELETE")) {
                        for (const [k, exp] of rows) {
                            if (exp < Number(s.values[0])) rows.delete(k);
                        }
                        return { meta: { changes: 0 } };
                    }
                    const jti = String(s.values[0]);
                    if (rows.has(jti)) return { meta: { changes: 0 } };
                    rows.set(jti, Number(s.values[1]));
                    return { meta: { changes: 1 } };
                })
            );
        },
    };
    return { db, log, rows };
}

describe("D1ReplayGuard", () => {
    it("inserts once with ON CONFLICT DO NOTHING and purges expired rows in the same batch", async () => {
        const { db, log, rows } = fakeD1();
        let now = 1_000;
        const guard = new D1ReplayGuard(db, () => now);
        assert.equal(await guard.consume("j1", 1_300), true);
        assert.equal(await guard.consume("j1", 1_300), false);
        assert.equal(
            log[0]?.sql,
            "DELETE FROM oauth_consumed_codes WHERE expires_at < ?"
        );
        assert.match(log[1]?.sql ?? "", /ON CONFLICT\(jti\) DO NOTHING/);
        now = 2_000;
        await guard.consume("j2", 2_300);
        assert.equal(rows.has("j1"), false);
    });

    it("throws, never returns true, when D1 is unreachable", async () => {
        const guard = new D1ReplayGuard(fakeD1(true).db);
        await assert.rejects(() => guard.consume("j", 1), /D1 unavailable/);
    });

    it("throws when the batch returns no insert result", async () => {
        const { db: base } = fakeD1();
        const db: D1Like = {
            prepare: (sql) => base.prepare(sql),
            batch: () => Promise.resolve([{ meta: {} }]),
        };
        await assert.rejects(
            () => new D1ReplayGuard(db).consume("j", 1),
            /no result/
        );
    });
});

describe("PasscodeLimiter", () => {
    it("blocks after the limit and resets after the window", () => {
        let now = 0;
        const limiter = new PasscodeLimiter(2, 60, () => now);
        assert.equal(limiter.blocked("ip"), false);
        limiter.fail("ip");
        limiter.fail("ip");
        assert.equal(limiter.blocked("ip"), true);
        assert.equal(limiter.blocked("other"), false);
        now = 61;
        assert.equal(limiter.blocked("ip"), false);
        limiter.fail("ip");
        assert.equal(limiter.blocked("ip"), false);
    });
});

describe("PasscodeLimiter memory bound", () => {
    it("evicts the oldest client past the cap", () => {
        const limiter = new PasscodeLimiter(1, 60, () => 0);
        limiter.fail("first");
        assert.equal(limiter.blocked("first"), true);
        for (let i = 0; i < MAX_TRACKED_CLIENTS; i++)
            limiter.fail(`c${String(i)}`);
        assert.equal(limiter.blocked("first"), false);
        assert.equal(
            limiter.blocked(`c${String(MAX_TRACKED_CLIENTS - 1)}`),
            true
        );
    });
});

describe("probeReplayStore", () => {
    it("reports ok when the table is readable and down when D1 fails", async () => {
        assert.equal(await probeReplayStore(fakeD1().db), "ok");
        assert.equal(await probeReplayStore(fakeD1(true).db), "down");
    });
});
