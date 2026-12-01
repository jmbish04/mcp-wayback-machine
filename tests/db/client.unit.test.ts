import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { connectDb, FORBIDDEN_HYPERDRIVE_ID } from "../../src/db/client.ts";

describe("connectDb", () => {
    it("refuses colby-maestro's production Hyperdrive id", () => {
        assert.throws(
            () =>
                connectDb(
                    `postgres://u:p@${FORBIDDEN_HYPERDRIVE_ID}.hyperdrive.local:5432/db`
                ),
            /colby-maestro/
        );
    });

    it("builds a lazy client for any other connection string without connecting", async () => {
        const h = connectDb("postgres://u:p@127.0.0.1:1/none");
        assert.ok(h.db);
        await h.close();
    });
});
