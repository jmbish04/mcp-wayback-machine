/**
 * Postgres connection for request/result logging.
 *
 * The Worker connects through this project's own Hyperdrive config
 * (env.HYPERDRIVE.connectionString); Node connects with WAYBACK_DATABASE_URL.
 * Never bind Hyperdrive 76037228db004897addf4c150279dc37: that is
 * colby-maestro production (contracts section 1, rule 7).
 */

import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export type WaybackDb = PostgresJsDatabase<typeof schema>;

export const FORBIDDEN_HYPERDRIVE_ID = "76037228db004897addf4c150279dc37";

export interface DbHandle {
    db: WaybackDb;
    close(): Promise<void>;
}

export function connectDb(
    connectionString: string,
    options: { max?: number } = {}
): DbHandle {
    if (connectionString.includes(FORBIDDEN_HYPERDRIVE_ID)) {
        throw new Error(
            "Refusing colby-maestro's production Hyperdrive; this project has its own"
        );
    }
    const sql = postgres(connectionString, {
        max: options.max ?? 5,
        // Hyperdrive pools for us; types are fixed by the schema.
        fetch_types: false,
        connect_timeout: 2,
        idle_timeout: 20,
    });
    return {
        db: drizzle(sql, { schema }),
        close: () => sql.end({ timeout: 5 }),
    };
}
