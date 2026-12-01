import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getTableConfig as pgConfig } from "drizzle-orm/pg-core";
import { getTableConfig as d1Config } from "drizzle-orm/sqlite-core";
import { oauthConsumedCodes, saveJobs } from "../../src/db/d1-schema.ts";
import { requests, results } from "../../src/db/schema.ts";

describe("Postgres schema", () => {
    it("links results to requests with a restricting foreign key", () => {
        const { foreignKeys, schema } = pgConfig(results);
        assert.equal(schema, "wayback");
        assert.equal(foreignKeys.length, 1);
        const fk = foreignKeys[0]!;
        const ref = fk.reference();
        assert.deepEqual(
            ref.columns.map((c) => c.name),
            ["request_id"]
        );
        assert.equal(ref.foreignTable, requests);
        assert.deepEqual(
            ref.foreignColumns.map((c) => c.name),
            ["id"]
        );
        assert.equal(fk.onDelete, "restrict");
    });

    it("stores locations and no result bytes", () => {
        const columns = pgConfig(results).columns;
        const byName = new Map(columns.map((c) => [c.name, c]));
        assert.equal(byName.get("disk_location")?.notNull, true);
        assert.equal(byName.get("ai_location")?.notNull, false);
        assert.equal(byName.get("request_id")?.notNull, true);
        for (const name of byName.keys()) {
            assert.doesNotMatch(name, /content|body|payload|data$/);
        }
        assert.ok(
            !columns.some((c) => /bytea|json/i.test(c.getSQLType())),
            "no blob column"
        );
    });
});

describe("Postgres timestamps", () => {
    it("match JS Date precision, so a cursor round-trips", () => {
        const times = [requests, results].flatMap((t) =>
            pgConfig(t).columns.filter((c) =>
                c.getSQLType().startsWith("timestamp")
            )
        );
        assert.equal(times.length, 3);
        for (const c of times) {
            assert.equal(
                c.getSQLType(),
                "timestamp (3) with time zone",
                c.name
            );
        }
    });
});

describe("D1 schema", () => {
    it("gives every table an indexed expiry", () => {
        for (const table of [saveJobs, oauthConsumedCodes]) {
            const { columns, indexes } = d1Config(table);
            assert.equal(
                columns.find((c) => c.name === "expires_at")?.notNull,
                true
            );
            assert.ok(
                indexes.some((i) =>
                    i.config.columns.some(
                        (c) => "name" in c && c.name === "expires_at"
                    )
                )
            );
        }
    });

    it("has no column that could hold a credential", () => {
        for (const { name } of d1Config(saveJobs).columns) {
            assert.doesNotMatch(name, /access_key|secret|token|password/);
        }
    });
});
