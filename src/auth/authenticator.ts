/**
 * Request authentication (contracts.md section 3, "Bearer keys").
 *
 * Accepts `Authorization: Bearer <credential>` where the credential is
 * WORKER_API_KEY, the legacy MCP_AUTH_TOKEN, or an OAuth access token minted
 * by this deployment. Fails closed: when no key resolves the answer is 503,
 * never open access.
 */

import {
    AccessTokenClaims,
    LEGACY_KEY_BINDING,
    WORKER_KEY_BINDING,
    type AuthDecision,
    type Authenticator,
    type SecretResolver,
} from "../contracts/auth.ts";
import { constantTimeEqual, deriveSigningKey, verifyToken } from "./crypto.ts";

/** Resolves the HKDF signing key once per WORKER_API_KEY value. */
export class SigningKeys {
    private cached: { source: string; key: Promise<CryptoKey> } | undefined;
    private readonly secrets: SecretResolver;

    constructor(secrets: SecretResolver) {
        this.secrets = secrets;
    }

    /** Undefined when WORKER_API_KEY is not configured. Throws on a read error. */
    async get(): Promise<CryptoKey | undefined> {
        const source = await this.secrets.get(WORKER_KEY_BINDING);
        if (source === undefined || source === "") return undefined;
        if (this.cached?.source !== source) {
            this.cached = { source, key: deriveSigningKey(source) };
        }
        return this.cached.key;
    }
}

export function bearerToken(request: Request): string | undefined {
    const header = request.headers.get("Authorization");
    if (header === null) return undefined;
    const match = /^Bearer[ \t]+([^\s]+)[ \t]*$/i.exec(header);
    return match?.[1];
}

export interface AuthenticatorOptions {
    /** This deployment's configured public origin: `iss` and `aud` of tokens. */
    origin: string;
    secrets: SecretResolver;
    keys?: SigningKeys;
    now?: () => number;
}

export class WaybackAuthenticator implements Authenticator {
    private readonly origin: string;
    private readonly secrets: SecretResolver;
    private readonly keys: SigningKeys;
    private readonly now: () => number;

    constructor(options: AuthenticatorOptions) {
        this.origin = options.origin;
        this.secrets = options.secrets;
        this.keys = options.keys ?? new SigningKeys(options.secrets);
        this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    }

    async authenticate(request: Request): Promise<AuthDecision> {
        let workerKey: string | undefined;
        let legacyKey: string | undefined;
        try {
            [workerKey, legacyKey] = await Promise.all([
                this.secrets.get(WORKER_KEY_BINDING),
                this.secrets.get(LEGACY_KEY_BINDING),
            ]);
        } catch (error) {
            console.error("auth: secret resolution failed", error);
            return { ok: false, status: 503 };
        }
        const hasWorkerKey = workerKey !== undefined && workerKey !== "";
        const hasLegacyKey = legacyKey !== undefined && legacyKey !== "";
        if (!hasWorkerKey && !hasLegacyKey) return { ok: false, status: 503 };

        const presented = bearerToken(request);
        if (presented === undefined) return { ok: false, status: 401 };

        // Check every configured key so timing does not reveal which matched.
        const [isWorkerKey, isLegacyKey] = await Promise.all([
            hasWorkerKey
                ? constantTimeEqual(presented, workerKey ?? "")
                : Promise.resolve(false),
            hasLegacyKey
                ? constantTimeEqual(presented, legacyKey ?? "")
                : Promise.resolve(false),
        ]);
        if (isWorkerKey) return { ok: true, method: "worker_key" };
        if (isLegacyKey) return { ok: true, method: "legacy_key" };

        if (hasWorkerKey && presented.includes(".")) {
            const key = await this.keys.get();
            if (key !== undefined) {
                const claims = await verifyToken(
                    key,
                    presented,
                    AccessTokenClaims
                );
                if (
                    claims?.iss === this.origin &&
                    claims.aud === this.origin &&
                    claims.exp > this.now()
                ) {
                    return { ok: true, method: "oauth" };
                }
            }
        }
        return { ok: false, status: 401 };
    }
}
