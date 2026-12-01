/**
 * Crypto primitives for the auth layer (contracts.md section 3).
 *
 * WebCrypto only, so the same code runs in Node tests and in the Worker.
 * Tokens are compact `payload.signature` strings: base64url JSON and a
 * base64url HMAC-SHA-256 over the payload, keyed by an HKDF derivation of
 * WORKER_API_KEY. The raw key never signs anything.
 */

import type * as z from "zod";
import { SIGNING_KEY_INFO, type ConstantTimeEqual } from "../contracts/auth.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("invalid base64url");
    const padded =
        text.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

async function sha256(text: string): Promise<Uint8Array> {
    return new Uint8Array(
        await crypto.subtle.digest("SHA-256", encoder.encode(text))
    );
}

/**
 * Constant-time equality: hash both inputs and compare the fixed-length
 * digests in full, so neither length nor content leaks through timing.
 */
export const constantTimeEqual: ConstantTimeEqual = async (a, b) => {
    const [da, db] = await Promise.all([sha256(a), sha256(b)]);
    let diff = 0;
    for (let i = 0; i < da.length; i++) diff |= (da[i] ?? 0) ^ (db[i] ?? 0);
    return diff === 0;
};

/** PKCE S256: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
    return base64UrlEncode(await sha256(verifier));
}

/**
 * HMAC key derived from WORKER_API_KEY with HKDF-SHA-256 and a
 * project-specific info string, so tokens minted here are useless to any
 * other Worker sharing the same WORKER_API_KEY.
 */
export async function deriveSigningKey(
    workerApiKey: string
): Promise<CryptoKey> {
    const ikm = await crypto.subtle.importKey(
        "raw",
        encoder.encode(workerApiKey),
        "HKDF",
        false,
        ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
        {
            name: "HKDF",
            hash: "SHA-256",
            salt: encoder.encode("mcp-wayback-machine"),
            info: encoder.encode(SIGNING_KEY_INFO),
        },
        ikm,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign", "verify"]
    );
}

/** Sign a JSON payload into `payload.signature`. */
export async function signToken(
    key: CryptoKey,
    claims: object
): Promise<string> {
    const payload = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
    const sig = new Uint8Array(
        await crypto.subtle.sign("HMAC", key, encoder.encode(payload))
    );
    return `${payload}.${base64UrlEncode(sig)}`;
}

/**
 * Verify a token's signature and parse its claims through `schema`.
 * Returns undefined for any malformed, forged or schema-invalid token.
 * HMAC verify is constant-time inside WebCrypto.
 */
export async function verifyToken<T>(
    key: CryptoKey,
    token: string,
    schema: z.ZodType<T>
): Promise<T | undefined> {
    const [payload, sig, extra] = token.split(".");
    if (payload === undefined || sig === undefined || extra !== undefined)
        return undefined;
    let signature: Uint8Array<ArrayBuffer>;
    let json: unknown;
    try {
        signature = base64UrlDecode(sig);
        const ok = await crypto.subtle.verify(
            "HMAC",
            key,
            signature,
            encoder.encode(payload)
        );
        if (!ok) return undefined;
        json = JSON.parse(decoder.decode(base64UrlDecode(payload)));
    } catch {
        return undefined;
    }
    const parsed = schema.safeParse(json);
    return parsed.success ? parsed.data : undefined;
}
