import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RouteModule } from "../../src/http/kit.ts";
import {
    assemble,
    createRoute,
    errorResponses,
    isPublicPath,
    newApp,
    protectedRoute,
} from "../../src/http/kit.ts";
import {
    ListRequestsQuery,
    RequestPage,
} from "../../src/contracts/requests.ts";

const info = { title: "t", version: "1.2.3" };

const listRequests: RouteModule = {
    name: "requests",
    register(app) {
        app.openapi(
            createRoute({
                method: "get",
                path: "/api/requests",
                operationId: "listRequests",
                ...protectedRoute,
                request: { query: ListRequestsQuery },
                responses: {
                    200: {
                        description: "A page",
                        content: {
                            "application/json": { schema: RequestPage },
                        },
                    },
                    ...errorResponses,
                },
            }),
            (c) => {
                assert.equal(c.req.valid("query").limit, 7);
                return c.json({ requests: [], nextCursor: null }, 200);
            }
        );
    },
};

interface Doc {
    openapi: string;
    info: { version: string };
    servers: { url: string }[];
    components: { securitySchemes: Record<string, unknown> };
    paths: Record<
        string,
        Record<
            string,
            {
                security: unknown;
                parameters: { name: string; schema: Record<string, unknown> }[];
            }
        >
    >;
}

describe("HTTP kit", () => {
    it("builds OpenAPI 3.1 from the route's own Zod schemas", async () => {
        const app = assemble(newApp(), [listRequests], info);
        const res = await app.request("https://w.example/openapi.json");
        assert.equal(res.status, 200);
        const doc = (await res.json()) as Doc;
        assert.equal(doc.openapi, "3.1.0");
        assert.equal(doc.info.version, "1.2.3");
        assert.deepEqual(doc.servers, [{ url: "https://w.example" }]);
        assert.deepEqual(Object.keys(doc.paths), ["/api/requests"]);
        const op = doc.paths["/api/requests"]!.get!;
        assert.deepEqual(op.security, [{ bearerAuth: [] }]);
        assert.ok(doc.components.securitySchemes.bearerAuth);
        const limit = op.parameters.find((q) => q.name === "limit")!;
        assert.equal(limit.schema.maximum, 200);
        // 3.1 writes a nullable type as an array; the 3.0 generator does not.
        assert.match(JSON.stringify(op), /"type":\["string","null"\]/);
    });

    it("validates with the same schema it documents", async () => {
        const app = assemble(newApp(), [listRequests], info);
        assert.equal((await app.request("/api/requests?limit=7")).status, 200);
        const bad = await app.request("/api/requests?limit=201");
        assert.equal(bad.status, 400);
        const body = (await bad.json()) as { error: { code: string } };
        assert.equal(body.error.code, "invalid_request");
    });

    it("refuses a module registered twice", () => {
        assert.throws(
            () => assemble(newApp(), [listRequests, listRequests], info),
            /registered twice: requests/
        );
    });

    it("keeps only the listed paths public", () => {
        assert.equal(isPublicPath("/openapi.json"), true);
        assert.equal(isPublicPath("/icon-128.png"), true);
        for (const path of [
            "/",
            "/mcp",
            "/api/requests",
            "/openapi.json/",
            "/OPENAPI.JSON",
            "/oauth/token/../../api/requests",
            "/.well-known/anything",
        ]) {
            assert.equal(isPublicPath(path), false, path);
        }
    });
});
