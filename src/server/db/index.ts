import { drizzle } from "drizzle-orm/mysql2";
import { createPool, type Pool } from "mysql2/promise";

import { env } from "~/env";
import { GroupedQueryLogger } from "./query-logger";
import * as schema from "./schema";

/**
 * Cache the database connection in development. This avoids creating a new connection on every HMR
 * update.
 */
const globalForDb = globalThis as unknown as {
	conn: Pool | undefined;
};

const conn =
	globalForDb.conn ??
	createPool({
		uri: env.DATABASE_URL,
		// Store/read DATETIME columns as literal UTC instants, no driver-side
		// local-timezone conversion.
		timezone: "Z",
		// A page load fires 30+ queries at once; the driver default of 10
		// connections makes the rest wait. MySQL allows 151 in total, shared
		// with the Python sidecar and cron jobs.
		connectionLimit: 30,
		// Return DATE columns as plain "YYYY-MM-DD" strings instead of JS Date
		// objects, since date-only columns have no timezone to convert.
		dateStrings: ["DATE"],
		// MySQL forgets past logins when it restarts or privileges are flushed
		// (failover.sh does this). The next login then needs the server's public
		// key, which mysql2 refuses to fetch without TLS unless this is set.
		// The app reaches MySQL over Docker's private network on the same host.
		allowPublicKeyRetrieval: true,
	});
if (env.NODE_ENV !== "production") globalForDb.conn = conn;

// Set DB_QUERY_LOG=true to print queries grouped by statement with repeat
// counts, e.g. to spot N+1 loops.
export const db = drizzle(conn, {
	schema,
	mode: "default",
	logger: env.DB_QUERY_LOG ? new GroupedQueryLogger() : false,
});

// How many queries are waiting for a free pool connection right now. mysql2
// has no public gauge for this, so it reads the pool's internal queue.
export function dbPoolWaiting(): number {
	const pool = (conn as unknown as { pool?: { _connectionQueue?: unknown[] } })
		.pool;
	return pool?._connectionQueue?.length ?? 0;
}
