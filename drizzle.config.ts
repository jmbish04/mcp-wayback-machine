/**
 * drizzle-kit config for the Postgres request/result log (schema `wayback`).
 * Generate:  pnpm db:generate     Apply: pnpm db:migrate (needs WAYBACK_DATABASE_URL)
 * D1 save_jobs migrations are separate (wrangler d1 migrations, migrations/d1).
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
    dialect: "postgresql",
    schema: "./src/db/schema.ts",
    out: "./drizzle/pg",
    schemaFilter: ["wayback"],
    dbCredentials: { url: process.env.WAYBACK_DATABASE_URL ?? "" },
    strict: true,
});
