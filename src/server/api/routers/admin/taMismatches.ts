import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { TEST_NAMES } from "~/lib/constants";
import { addMismatchDates, TA_MISMATCH_ACTIONS } from "~/lib/ta-mismatch-dates";
import { findTaMismatches } from "~/lib/ta-mismatches";
import { isNotesOnlyClientId } from "~/lib/utils";
import { appointmentSyncConfigSchema } from "~/lib/validations/config";
import { createTRPCRouter, permissionProcedure } from "~/server/api/trpc";
import {
	appointments,
	auditLogs,
	clients,
	evaluators,
	pythonConfig,
	taRecords,
	tasks,
} from "~/server/db/schema";

/** Row of python_config that holds the appointment sync settings. */
const APPOINTMENT_SYNC_CONFIG_ID = 2;

export const taMismatchesRouter = createTRPCRouter({
	/**
	 * Every difference between the EMR right now and what the last import got
	 * from TherapyAppointment. `asOf` is when that import started, or null when
	 * no import has stored TherapyAppointment's data yet.
	 */
	getAll: permissionProcedure("clients:download")
		.input(
			z.object({
				includeInactive: z.boolean(),
				includeArchivedEvaluators: z.boolean(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const [
				clientRows,
				appointmentRows,
				taRows,
				evaluatorRows,
				syncConfig,
				latestImport,
			] = await Promise.all([
				ctx.db
					.select({
						id: clients.id,
						hash: clients.hash,
						fullName: clients.fullName,
						status: clients.status,
					})
					.from(clients),
				ctx.db
					.select({
						id: appointments.id,
						clientId: appointments.clientId,
						evaluatorNpi: appointments.evaluatorNpi,
						startTime: appointments.startTime,
						endTime: appointments.endTime,
						cpt: appointments.cpt,
						daEval: appointments.daEval,
						cancelled: appointments.cancelled,
						rescheduled: appointments.rescheduled,
						billingOnly: appointments.billingOnly,
					})
					.from(appointments)
					.where(eq(appointments.placeholder, false))
					.orderBy(desc(appointments.startTime)),
				ctx.db.select().from(taRecords),
				ctx.db
					.select({
						npi: evaluators.npi,
						name: evaluators.providerName,
						archived: evaluators.archived,
					})
					.from(evaluators),
				ctx.db.query.pythonConfig.findFirst({
					where: eq(pythonConfig.id, APPOINTMENT_SYNC_CONFIG_ID),
				}),
				ctx.db.query.tasks.findFirst({
					columns: { startedAt: true },
					where: and(
						eq(tasks.type, "import_from_ta"),
						eq(tasks.status, "completed"),
					),
					orderBy: [desc(tasks.startedAt)],
				}),
			]);
			if (taRows.length === 0) return { asOf: null, clients: [] };

			// The import leaves test clients out of ta_record, so leave them out here.
			const testNames = new Set(TEST_NAMES.map((name) => name.toLowerCase()));
			const skippedIds = new Set(
				clientRows
					.filter(
						(client) =>
							isNotesOnlyClientId(client.id) ||
							testNames.has(client.fullName.toLowerCase()),
					)
					.map((client) => client.id),
			);
			const parsedConfig = appointmentSyncConfigSchema.safeParse(
				syncConfig?.data,
			);

			const mismatches = findTaMismatches({
				clients: clientRows.filter((client) => !skippedIds.has(client.id)),
				appointments: appointmentRows
					.filter((row) => !skippedIds.has(row.clientId))
					.map(({ rescheduled, ...row }) => ({
						...row,
						cancelled: row.cancelled || rescheduled,
					})),
				taRecords: taRows,
				evaluators: evaluatorRows,
				ignoredAppointmentIds: parsedConfig.success
					? parsedConfig.data.ignored_appointment_ids
					: [],
				includeInactive: input.includeInactive,
				includeArchivedEvaluators: input.includeArchivedEvaluators,
			});
			const auditRows =
				mismatches.length === 0
					? []
					: await ctx.db
							.select({
								action: auditLogs.action,
								clientId: auditLogs.clientId,
								detail: auditLogs.detail,
								createdAt: auditLogs.createdAt,
							})
							.from(auditLogs)
							.where(
								and(
									inArray(auditLogs.action, TA_MISMATCH_ACTIONS),
									inArray(
										auditLogs.clientId,
										mismatches.map((client) => client.clientId),
									),
									eq(auditLogs.success, true),
								),
							)
							.orderBy(asc(auditLogs.id));

			return {
				asOf: latestImport?.startedAt ?? null,
				clients: addMismatchDates(mismatches, auditRows),
			};
		}),
});
