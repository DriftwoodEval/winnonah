import { TRPCError } from "@trpc/server";
import { and, asc, count, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import { invalidateCache } from "~/lib/cache";
import type { ClientCardSummary } from "~/lib/clients/client-card";
import { isDropListFailure } from "~/lib/failures";
import {
	formatReferralHistoryEntry,
	NOT_A_REFERRAL_CHANGE,
	REFERRAL_HISTORY_ACTIONS,
} from "~/lib/referral-history";
import { getOfficeDistanceMiles, isBabyNetInsurance } from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import { CACHE_KEY_MISSING_APPOINTMENTS } from "~/server/api/routers/clients/clientCacheKeys";
import {
	computeAndStoreAssessmentSnapshot,
	getPriorityInfo,
} from "~/server/api/routers/clients/clientHelpers";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	auditLogs,
	clientDashboardSectionHistory,
	clients,
	clientsEvaluators,
	evaluators,
	officeDriveTimes,
	offices,
	questionnaires,
	schoolDistricts,
	users,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

// Reads for one client: the full record, the card summary, referral history,
// drive times, and assessment minutes. Merged into `clientRouter` in client.ts,
// so callers still use `api.client.<name>`.
export const clientDetailRouter = createTRPCRouter({
	getOne: protectedProcedure
		.input(
			z.object({
				column: z.enum(["id", "hash"]),
				value: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			ctx.logger.info(input, "Getting client");

			const syncedClient = await ctx.db.query.clients.findFirst({
				where: eq(clients[input.column], input.value),
				with: {
					relatedConnections: {
						with: {
							relatedClientData: true,
						},
					},
					questionnaires: true,
					failures: true,
					primaryInsuranceDetails: {
						with: { insurance: true },
					},
					eiContact: true,
					interpreter: true,
					contacts: true,
				},
			});

			if (!syncedClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with ${input.column} ${input.value} not found`,
				});
			}

			const dropListQs = syncedClient.questionnaires.filter(
				(q) =>
					(q.status === "PENDING" ||
						q.status === "SPANISH" ||
						q.status === "POSTEVAL_PENDING") &&
					(q.reminded ?? 0) > 3,
			);

			const dropListFailures = syncedClient.failures.filter(isDropListFailure);

			let dropListReason: string | null = null;
			let initialFailureDate: string | undefined;

			if (dropListQs.length > 0) {
				const hasPostEvalPending = dropListQs.some(
					(q) => q.status === "POSTEVAL_PENDING",
				);
				dropListReason = hasPostEvalPending
					? "Qs pending (3 reminders, post-eval)"
					: "Qs pending (3 reminders)";
				for (const q of dropListQs) {
					if (q.sent && (!initialFailureDate || q.sent < initialFailureDate)) {
						initialFailureDate = q.sent;
					}
				}
			}

			if (dropListFailures.length > 0) {
				let maxReminded = 0;
				let failureReasonText = "";

				for (const f of dropListFailures) {
					if (f.reminded && f.reminded > maxReminded) {
						maxReminded = f.reminded;
						failureReasonText = f.reason;
					}
					if (!initialFailureDate || f.failedDate < initialFailureDate) {
						initialFailureDate = f.failedDate;
					}
				}

				const failureReason = `${failureReasonText.charAt(0).toUpperCase()}${failureReasonText.slice(1)} (3 reminders)`;
				if (dropListReason) {
					dropListReason += ` / ${failureReason}`;
				} else {
					dropListReason = failureReason;
				}
			}

			const isOnDropList = dropListQs.length > 0 || dropListFailures.length > 0;

			const district = await ctx.db.query.schoolDistricts.findFirst({
				where: eq(schoolDistricts.fullName, syncedClient.schoolDistrict ?? ""),
			});

			type ClosestOffice = {
				key: string;
				prettyName: string;
				latitude: string;
				longitude: string;
				distanceMiles: number;
			};

			let closestOffices: ClosestOffice[] = [];
			if (syncedClient.latitude && syncedClient.longitude) {
				const clientLat = parseFloat(syncedClient.latitude);
				const clientLon = parseFloat(syncedClient.longitude);
				const [allOffices, driveTimeRows] = await Promise.all([
					ctx.db.query.offices.findMany({
						where: (o, { eq }) => eq(o.archived, false),
					}),
					ctx.db
						.select({
							officeKey: officeDriveTimes.officeKey,
							distanceMiles: officeDriveTimes.distanceMiles,
						})
						.from(officeDriveTimes)
						.where(eq(officeDriveTimes.clientId, syncedClient.id)),
				]);

				const driveMilesByOfficeKey = new Map<string, number>();
				for (const row of driveTimeRows) {
					if (row.distanceMiles !== null) {
						driveMilesByOfficeKey.set(
							row.officeKey,
							parseFloat(row.distanceMiles),
						);
					}
				}

				closestOffices = allOffices
					.map((o) => ({
						key: o.key,
						prettyName: o.prettyName,
						latitude: o.latitude,
						longitude: o.longitude,
						distanceMiles: getOfficeDistanceMiles(
							clientLat,
							clientLon,
							o,
							driveMilesByOfficeKey.get(o.key),
						),
					}))
					.sort((a, b) => a.distanceMiles - b.distanceMiles);
			}

			return {
				...syncedClient,
				closestOffices,
				schoolDistrictDetails: district,
				isOnDropList,
				dropListReason,
				initialFailureDate,
			};
		}),

	/** A small slice of a client's info for the hover card, without opening the client page. */

	getCardSummary: protectedProcedure
		.input(
			z.union([z.object({ id: z.number() }), z.object({ hash: z.string() })]),
		)
		.query(async ({ ctx, input }): Promise<ClientCardSummary> => {
			const client = await ctx.db.query.clients.findFirst({
				where:
					"id" in input
						? eq(clients.id, input.id)
						: eq(clients.hash, input.hash),
				columns: {
					id: true,
					fullName: true,
					color: true,
					dob: true,
					gender: true,
					language: true,
					asdAdhd: true,
					phoneNumber: true,
					email: true,
					address: true,
					schoolDistrict: true,
					primaryInsurance: true,
					secondaryInsurance: true,
					precertExpires: true,
					privatePay: true,
					outstandingBalance: true,
					addedDate: true,
					highPriority: true,
					babyNet: true,
					pause: true,
					autismStop: true,
					alreadyDx: true,
					status: true,
				},
			});

			if (!client) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Client not found",
				});
			}

			const findAppointment = (when: "next" | "last") =>
				ctx.db
					.select({
						startTime: appointments.startTime,
						evaluatorName: evaluators.providerName,
						officeName: offices.prettyName,
					})
					.from(appointments)
					.innerJoin(evaluators, eq(appointments.evaluatorNpi, evaluators.npi))
					.leftJoin(offices, eq(appointments.locationKey, offices.key))
					.where(
						and(
							eq(appointments.clientId, client.id),
							when === "next"
								? gte(appointments.startTime, new Date())
								: lt(appointments.startTime, new Date()),
							eq(appointments.cancelled, false),
							eq(appointments.placeholder, false),
							eq(appointments.billingOnly, false),
						),
					)
					.orderBy(
						when === "next"
							? asc(appointments.startTime)
							: desc(appointments.startTime),
					)
					.limit(1);

			const [
				pending,
				nextAppointment,
				lastAppointment,
				assigned,
				allInsurances,
			] = await Promise.all([
				ctx.db
					.select({ value: count() })
					.from(questionnaires)
					.where(
						and(
							eq(questionnaires.clientId, client.id),
							eq(questionnaires.status, "PENDING"),
						),
					),
				findAppointment("next"),
				findAppointment("last"),
				ctx.db
					.select({ name: evaluators.providerName })
					.from(clientsEvaluators)
					.innerJoin(
						evaluators,
						eq(clientsEvaluators.evaluatorNpi, evaluators.npi),
					)
					.where(
						and(
							eq(clientsEvaluators.clientId, client.id),
							eq(evaluators.archived, false),
						),
					)
					.orderBy(asc(evaluators.providerName)),
				ctx.db.query.insurances.findMany({ with: { aliases: true } }),
			]);

			// Same insurance match as the Insurance Codes panel on the client page.
			const insurance = isBabyNetInsurance(client)
				? allInsurances.find(
						(i) =>
							i.shortName.toLowerCase() === "babynet" ||
							i.aliases.some((a) => a.name.toLowerCase().includes("babynet")),
					)
				: allInsurances.find(
						(i) =>
							i.shortName === client.primaryInsurance ||
							i.aliases.some((a) => a.name === client.primaryInsurance),
					);

			return {
				...client,
				using90000BillingCode:
					insurance?.additionalAppts.using90000BillingCode ?? false,
				pendingQuestionnaires: pending[0]?.value ?? 0,
				nextAppointment: nextAppointment[0] ?? null,
				lastAppointment: lastAppointment[0] ?? null,
				assignedEvaluators: assigned.map((row) => row.name),
				dashboardSections: [],
			};
		}),

	getOfficeDriveTimes: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const response = await pyFetch(`/clients/${input}/office-drive-times`, {
				session: ctx.headers,
			});

			if (!response.ok) {
				if (response.status === 404 || response.status === 422) return [];
				throw new Error(
					`Failed to fetch office drive times: ${response.status}`,
				);
			}

			return (await response.json()) as Array<{
				key: string;
				prettyName: string;
				durationMinutes: number | null;
				distanceMiles: number | null;
				straightLineMiles: number | null;
			}>;
		}),

	getDashboardSectionHistory: protectedProcedure
		.input(z.number().optional())
		.query(async ({ ctx, input }) => {
			if (!input) {
				return [];
			}

			return ctx.db.query.clientDashboardSectionHistory.findMany({
				where: eq(clientDashboardSectionHistory.clientId, input),
				orderBy: asc(clientDashboardSectionHistory.createdAt),
			});
		}),

	/**
	 * Who changed what and when on a client's referral tab, drawn from the
	 * shared `emr_audit_log` table (see `src/server/api/audit.ts`). `clients.update`
	 * also covers unrelated fields, so rows whose diff touches nothing
	 * referral-related are dropped.
	 */

	getReferralHistory: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const rows = await ctx.db
				.select({
					id: auditLogs.id,
					createdAt: auditLogs.createdAt,
					action: auditLogs.action,
					detail: auditLogs.detail,
					userId: auditLogs.userId,
					userEmail: auditLogs.userEmail,
					userName: users.name,
				})
				.from(auditLogs)
				.leftJoin(users, eq(auditLogs.userId, users.id))
				.where(
					and(
						eq(auditLogs.clientId, input),
						eq(auditLogs.success, true),
						inArray(auditLogs.action, REFERRAL_HISTORY_ACTIONS),
					),
				)
				.orderBy(desc(auditLogs.createdAt))
				.limit(200);

			return rows
				.map((row) => ({
					id: row.id,
					createdAt: row.createdAt,
					actor: row.userId.startsWith("system:")
						? "Automatic"
						: (row.userName ?? row.userEmail),
					description: formatReferralHistoryEntry(row.action, row.detail),
				}))
				.filter((entry) => entry.description !== NOT_A_REFERRAL_CHANGE);
		}),

	getByNpi: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const { sortReasonSQL, orderBySQL } = getPriorityInfo();

			const clientsWithReason = await ctx.db
				.select({
					client: clients,
					sortReason: sortReasonSQL,
				})
				.from(clients)
				.innerJoin(
					clientsEvaluators,
					eq(clients.id, clientsEvaluators.clientId),
				)
				.where(eq(clientsEvaluators.evaluatorNpi, input))
				.orderBy(...orderBySQL);

			if (!clientsWithReason || clientsWithReason.length === 0) {
				return null;
			}

			const results = clientsWithReason.map((row) => ({
				...row.client,
				sortReason: row.sortReason,
			}));

			return results;
		}),

	computeAssessmentMinutes: permissionProcedure(
		"clients:additional-insurance-appointments",
	)
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const before = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { assessmentData: true },
			});
			const snapshot = await computeAndStoreAssessmentSnapshot(
				ctx.db,
				input.clientId,
			);
			setAuditDetail(ctx, {
				clientId: input.clientId,
				before: before?.assessmentData ?? null,
				after: snapshot,
			});
			await invalidateCache(ctx, CACHE_KEY_MISSING_APPOINTMENTS);
			return snapshot;
		}),
});
