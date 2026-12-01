import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../../src/db/schema.ts";

/** A fresh in-memory Postgres with the real drizzle/pg migrations applied. */
export async function freshDb() {
    const client = new PGlite();
    const dir = join(import.meta.dirname, "../../drizzle/pg");
    for (const file of readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        for (const stmt of readFileSync(join(dir, file), "utf8").split(
            "--> statement-breakpoint"
        )) {
            if (stmt.trim() !== "") await client.exec(stmt);
        }
    }
    return { client, db: drizzle(client, { schema }) };
}
