import { addDays, subDays } from "date-fns";
import { fromZonedTime } from "date-fns-tz";
import { and, asc, desc, eq, gte, inArray, lt, lte } from "drizzle-orm";
import { groupBy } from "es-toolkit/array";
import { z } from "zod";
import { BUSINESS_TIMEZONE } from "~/lib/constants";
import {
	describeImportChanges,
	IMPORT_CHANGE_ACTIONS,
	type ImportAuditRow,
	type ImportChange,
	type ImportChangeLookups,
	importedAppointmentId,
} from "~/lib/import-changes";
import {
	dateOnlyToLocalDate,
	formatInBusinessTime,
	localDateToDateOnly,
} from "~/lib/utils";
import { createTRPCRouter, permissionProcedure } from "~/server/api/trpc";
import type { db } from "~/server/db";
import {
	appointments,
	auditLogs,
	clientInsurancePolicies,
	clients,
	evaluators,
	offices,
	tasks,
} from "~/server/db/schema";

const IMPORT_TASK_TYPE = "import_from_ta";
/** Actor the Python import records on its audit log rows. */
const IMPORT_ACTOR = "system:csv-sync";

type ClientChanges = {
	clientId: number;
	/** Null when the client has since been deleted. */
	hash: string | null;
	fullName: string;
	changes: (ImportChange & { runId: number })[];
};

type ImportWithChanges = {
	key: string;
	/** Null for changes logged before the first import the app has a record of. */
	runId: number | null;
	startedAt: Date;
	changes: ImportChange[];
};

/** An import on another day, with the business day it started on. */
function runOnOtherDay(run: { id: number; startedAt: Date } | undefined) {
	if (!run) return null;
	return {
		id: run.id,
		date: formatInBusinessTime(run.startedAt, "yyyy-MM-dd"),
	};
}

/** The UTC instants a business day starts and ends at. */
function businessDayBounds(date: string) {
	const nextDate = localDateToDateOnly(
		addDays(dateOnlyToLocalDate(date) as Date, 1),
	);
	return {
		start: fromZonedTime(`${date}T00:00:00`, BUSINESS_TIMEZONE),
		end: fromZonedTime(`${nextDate}T00:00:00`, BUSINESS_TIMEZONE),
	};
}

async function loadLookups(
	database: typeof db,
	rows: ImportAuditRow[],
	clientIds: number[],
): Promise<ImportChangeLookups> {
	const appointmentIds = [
		...new Set(rows.map(importedAppointmentId).filter((id) => id !== null)),
	];
	const [appointmentRows, policyRows, evaluatorRows, officeRows] =
		await Promise.all([
			appointmentIds.length > 0
				? database
						.select({
							id: appointments.id,
							startTime: appointments.startTime,
							daEval: appointments.daEval,
						})
						.from(appointments)
						.where(inArray(appointments.id, appointmentIds))
				: [],
			clientIds.length > 0
				? database
						.select({
							id: clientInsurancePolicies.policyId,
							insuranceCompanyName:
								clientInsurancePolicies.insuranceCompanyName,
							policyCompanyName: clientInsurancePolicies.policyCompanyName,
						})
						.from(clientInsurancePolicies)
						.where(inArray(clientInsurancePolicies.clientId, clientIds))
				: [],
			database
				.select({ npi: evaluators.npi, name: evaluators.providerName })
				.from(evaluators),
			database
				.select({ key: offices.key, name: offices.prettyName })
				.from(offices),
		]);
	return {
		appointments: new Map(appointmentRows.map((row) => [row.id, row])),
		policies: new Map(
			policyRows.map((row) => [
				row.id,
				row.insuranceCompanyName ?? row.policyCompanyName,
			]),
		),
		evaluators: new Map(evaluatorRows.map((row) => [row.npi, row.name])),
		offices: new Map(officeRows.map((row) => [row.key, row.name])),
	};
}

export const importChangesRouter = createTRPCRouter({
	/**
	 * What the TherapyAppointment imports that started on one business day
	 * changed, grouped by client. Without a date, uses the day of the latest
	 * import. A run owns every import audit row from its start until the next
	 * run starts, which covers the appointment sync that follows the import.
	 * Also returns the closest runs before and after the day, for paging.
	 */
	getDay: permissionProcedure("clients:download")
		.input(z.object({ date: z.iso.date().optional() }))
		.query(async ({ ctx, input }) => {
			let date = input.date;
			if (!date) {
				const latest = await ctx.db.query.tasks.findFirst({
					columns: { startedAt: true },
					where: eq(tasks.type, IMPORT_TASK_TYPE),
					orderBy: [desc(tasks.startedAt)],
				});
				date = formatInBusinessTime(
					latest?.startedAt ?? new Date(),
					"yyyy-MM-dd",
				);
			}
			const day = businessDayBounds(date);

			const [runs, previousRun, nextRun] = await Promise.all([
				ctx.db.query.tasks.findMany({
					columns: { id: true, startedAt: true, status: true },
					where: and(
						eq(tasks.type, IMPORT_TASK_TYPE),
						gte(tasks.startedAt, day.start),
						lt(tasks.startedAt, day.end),
					),
					orderBy: [asc(tasks.startedAt), asc(tasks.id)],
				}),
				ctx.db.query.tasks.findFirst({
					columns: { id: true, startedAt: true },
					where: and(
						eq(tasks.type, IMPORT_TASK_TYPE),
						lt(tasks.startedAt, day.start),
					),
					orderBy: [desc(tasks.startedAt), desc(tasks.id)],
				}),
				ctx.db.query.tasks.findFirst({
					columns: { id: true, startedAt: true },
					where: and(
						eq(tasks.type, IMPORT_TASK_TYPE),
						gte(tasks.startedAt, day.end),
					),
					orderBy: [asc(tasks.startedAt), asc(tasks.id)],
				}),
			]);
			const page = {
				date,
				runs,
				previousRun: runOnOtherDay(previousRun),
				nextRun: runOnOtherDay(nextRun),
			};
			const firstRun = runs[0];
			if (!firstRun) return { ...page, clients: [] };

			const auditRows = await ctx.db
				.select({
					id: auditLogs.id,
					createdAt: auditLogs.createdAt,
					action: auditLogs.action,
					detail: auditLogs.detail,
					clientId: auditLogs.clientId,
					hash: clients.hash,
					fullName: clients.fullName,
				})
				.from(auditLogs)
				.leftJoin(clients, eq(auditLogs.clientId, clients.id))
				.where(
					and(
						eq(auditLogs.userId, IMPORT_ACTOR),
						inArray(auditLogs.action, IMPORT_CHANGE_ACTIONS),
						gte(auditLogs.createdAt, firstRun.startedAt),
						nextRun ? lt(auditLogs.createdAt, nextRun.startedAt) : undefined,
					),
				)
				.orderBy(asc(auditLogs.id));

			const rows = auditRows.flatMap((row) =>
				row.clientId === null ? [] : [{ ...row, clientId: row.clientId }],
			);
			const rowsByClient = groupBy(rows, (row) => row.clientId);
			const clientIds = [...new Set(rows.map((row) => row.clientId))];
			const lookups = await loadLookups(ctx.db, rows, clientIds);

			const runIdAt = (time: Date) =>
				runs.findLast((run) => run.startedAt <= time)?.id ?? firstRun.id;

			const result: ClientChanges[] = [];
			for (const clientId of clientIds) {
				const clientRows = rowsByClient[clientId] ?? [];
				const rowsByRun = groupBy(clientRows, (row) => runIdAt(row.createdAt));
				const changes = runs.flatMap((run) =>
					describeImportChanges(rowsByRun[run.id] ?? [], lookups).map(
						(change) => ({ ...change, runId: run.id }),
					),
				);
				if (changes.length === 0) continue;
				result.push({
					clientId,
					hash: clientRows[0]?.hash ?? null,
					fullName: clientRows[0]?.fullName ?? `Deleted client ${clientId}`,
					changes,
				});
			}
			result.sort((a, b) => a.fullName.localeCompare(b.fullName));

			return { ...page, clients: result };
		}),

	/** Everything the imports have changed for one client, newest import first. */
	getClient: permissionProcedure("clients:download")
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const rows = await ctx.db
				.select({
					id: auditLogs.id,
					createdAt: auditLogs.createdAt,
					action: auditLogs.action,
					detail: auditLogs.detail,
				})
				.from(auditLogs)
				.where(
					and(
						eq(auditLogs.clientId, input.clientId),
						eq(auditLogs.userId, IMPORT_ACTOR),
						inArray(auditLogs.action, IMPORT_CHANGE_ACTIONS),
					),
				)
				.orderBy(asc(auditLogs.id));
			const firstRow = rows[0];
			const lastRow = rows.at(-1);
			if (!firstRow || !lastRow) return [];

			const [runs, lookups] = await Promise.all([
				ctx.db.query.tasks.findMany({
					columns: { id: true, startedAt: true },
					where: and(
						eq(tasks.type, IMPORT_TASK_TYPE),
						// A day earlier, to include the run the first row belongs to.
						gte(tasks.startedAt, subDays(firstRow.createdAt, 1)),
						lte(tasks.startedAt, lastRow.createdAt),
					),
					orderBy: [asc(tasks.startedAt), asc(tasks.id)],
				}),
				loadLookups(ctx.db, rows, [input.clientId]),
			]);

			const groups = new Map<
				string,
				Omit<ImportWithChanges, "changes"> & { rows: ImportAuditRow[] }
			>();
			for (const row of rows) {
				const run = runs.findLast((r) => r.startedAt <= row.createdAt);
				const key = run
					? `run-${run.id}`
					: `day-${formatInBusinessTime(row.createdAt, "yyyy-MM-dd")}`;
				const group = groups.get(key) ?? {
					key,
					runId: run?.id ?? null,
					startedAt: run?.startedAt ?? row.createdAt,
					rows: [],
				};
				group.rows.push(row);
				groups.set(key, group);
			}

			return [...groups.values()]
				.map(
					({ rows: groupRows, ...group }): ImportWithChanges => ({
						...group,
						changes: describeImportChanges(groupRows, lookups),
					}),
				)
				.filter((group) => group.changes.length > 0)
				.reverse();
		}),
});
