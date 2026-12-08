import { and, asc, desc, eq, exists, getTableName, sql } from "drizzle-orm";
import z from "zod";
import { createTRPCRouter, permissionProcedure } from "~/server/api/trpc";
import { clients, scriptRunLogs, scriptRuns } from "~/server/db/schema";

const listRunsSchema = z.object({
	app: z.string().optional(),
	/** Only runs that logged at least one line for this client. */
	clientId: z.number().optional(),
	limit: z.number().min(1).max(100).default(25),
	offset: z.number().min(0).default(0),
});

// Drizzle drops table qualifiers in single-table selects, so a bare `script_run.id`
// inside a subquery resolves to the inner table. Qualify it by hand.
const outerRunId = sql`${sql.identifier(getTableName(scriptRuns))}.${sql.identifier("id")}`;

const LEVEL_ORDER = [
	"TRACE",
	"DEBUG",
	"INFO",
	"NOTICE",
	"SUCCESS",
	"WARNING",
	"ERROR",
	"CRITICAL",
] as const;

const listLinesSchema = z.object({
	/** Omit to list lines across all runs, newest first. */
	runId: z.string().uuid().optional(),
	clientId: z.number().optional(),
	/** Show only lines at this level or more severe. */
	minLevel: z.enum(LEVEL_ORDER).default("INFO"),
	limit: z.number().min(1).max(500).default(200),
	offset: z.number().min(0).default(0),
});

export const runLogsRouter = createTRPCRouter({
	listRuns: permissionProcedure("settings:run-logs:view")
		.input(listRunsSchema)
		.query(async ({ ctx, input }) => {
			const where = and(
				input.app ? eq(scriptRuns.app, input.app) : undefined,
				input.clientId
					? exists(
							ctx.db
								.select({ one: sql`1` })
								.from(scriptRunLogs)
								.where(
									and(
										eq(scriptRunLogs.runId, scriptRuns.id),
										eq(scriptRunLogs.clientId, input.clientId),
									),
								),
						)
					: undefined,
			);

			const [rows, countRows] = await Promise.all([
				ctx.db
					.select({
						id: scriptRuns.id,
						app: scriptRuns.app,
						startedAt: scriptRuns.startedAt,
						lastLogAt: scriptRuns.lastLogAt,
						errorCount: sql<number>`(select count(*) from ${scriptRunLogs} where ${scriptRunLogs.runId} = ${outerRunId} and ${scriptRunLogs.level} in ('ERROR', 'CRITICAL'))`,
						warningCount: sql<number>`(select count(*) from ${scriptRunLogs} where ${scriptRunLogs.runId} = ${outerRunId} and ${scriptRunLogs.level} = 'WARNING')`,
						clientCount: sql<number>`(select count(distinct ${scriptRunLogs.clientId}) from ${scriptRunLogs} where ${scriptRunLogs.runId} = ${outerRunId})`,
					})
					.from(scriptRuns)
					.where(where)
					.orderBy(desc(scriptRuns.startedAt))
					.limit(input.limit)
					.offset(input.offset),
				ctx.db
					.select({ count: sql<number>`count(*)` })
					.from(scriptRuns)
					.where(where),
			]);

			return { rows, total: countRows[0]?.count ?? 0 };
		}),

	listApps: permissionProcedure("settings:run-logs:view").query(
		async ({ ctx }) => {
			const rows = await ctx.db
				.selectDistinct({ app: scriptRuns.app })
				.from(scriptRuns)
				.orderBy(scriptRuns.app);
			return rows.map((r) => r.app);
		},
	),

	listLines: permissionProcedure("settings:run-logs:view")
		.input(listLinesSchema)
		.query(async ({ ctx, input }) => {
			const levels = LEVEL_ORDER.slice(LEVEL_ORDER.indexOf(input.minLevel));
			const where = and(
				input.runId ? eq(scriptRunLogs.runId, input.runId) : undefined,
				sql`${scriptRunLogs.level} in (${sql.join(
					levels.map((l) => sql`${l}`),
					sql`, `,
				)})`,
				input.clientId ? eq(scriptRunLogs.clientId, input.clientId) : undefined,
			);

			const [rows, countRows] = await Promise.all([
				ctx.db
					.select({
						id: scriptRunLogs.id,
						app: scriptRuns.app,
						time: scriptRunLogs.time,
						level: scriptRunLogs.level,
						source: scriptRunLogs.source,
						message: scriptRunLogs.message,
						exception: scriptRunLogs.exception,
						clientId: scriptRunLogs.clientId,
						clientFirstName: clients.firstName,
						clientLastName: clients.lastName,
						clientHash: clients.hash,
					})
					.from(scriptRunLogs)
					.innerJoin(scriptRuns, eq(scriptRunLogs.runId, scriptRuns.id))
					.leftJoin(clients, eq(scriptRunLogs.clientId, clients.id))
					.where(where)
					.orderBy(input.runId ? asc(scriptRunLogs.id) : desc(scriptRunLogs.id))
					.limit(input.limit)
					.offset(input.offset),
				ctx.db
					.select({ count: sql<number>`count(*)` })
					.from(scriptRunLogs)
					.where(where),
			]);

			return { rows, total: countRows[0]?.count ?? 0 };
		}),
});
