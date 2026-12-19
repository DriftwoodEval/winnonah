import { subYears } from "date-fns";
import {
	and,
	eq,
	getTableColumns,
	gt,
	isNull,
	like,
	lt,
	lte,
	not,
	or,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import { fetchIssueList, fetchWithCache } from "~/lib/cache";
import { SCHOOL_RECORDS_ADULT_AGE } from "~/lib/client-blockers";
import { FAILURE_RESOLVED_AT } from "~/lib/failures";
import {
	getDdsRequestsList,
	getExpiringPaNoEvalList,
	getInsuranceMismatchList,
	getMedicaidIneligibleList,
	getMedicaidNotFoundList,
	getMissingAppointmentsList,
	getSpecialAccommodationsList,
	getUnconfirmedCharterSchoolList,
	getUnreviewedRecordsList,
} from "~/lib/issues/issue-lists";
import type { ClientWithIssueInfo } from "~/lib/models";
import {
	compareDateOnly,
	formatInBusinessTime,
	localDateToDateOnly,
} from "~/lib/utils";
import {
	CACHE_KEY_DROP_LIST,
	CACHE_KEY_MISSING_APPOINTMENTS,
	CACHE_KEY_POSSIBLE_PRIVATE_PAY,
} from "~/server/api/routers/clients/clientCacheKeys";
import { isNotesOnly } from "~/server/api/routers/clients/clientHelpers";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clients,
	clientsEvaluators,
	failures,
	questionnaires,
	referralMsgLog,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

// The issue and work-queue lists shown on the Issues page and the header badge.
// Merged into `clientRouter` in client.ts, so callers still use
// `api.client.<name>`.
export const clientQueuesRouter = createTRPCRouter({
	getFailures: protectedProcedure
		.input(z.number().optional())
		.query(async ({ ctx, input }) => {
			if (!input) {
				return [];
			}

			const clientFailures = await ctx.db.query.failures.findMany({
				where: and(
					eq(failures.clientId, input),
					lt(failures.reminded, FAILURE_RESOLVED_AT),
				),
			});

			return clientFailures;
		}),

	getDistrictErrors: permissionProcedure("issues:district-issues").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getDistrictErrors", async () => {
				const [clientsWithoutDistrict, clientsWithPoorAddressLookup] =
					await Promise.all([
						ctx.db.query.clients.findMany({
							where: and(
								or(
									eq(clients.schoolDistrict, "Unknown"),
									isNull(clients.schoolDistrict),
								),
								gt(
									clients.dob,
									localDateToDateOnly(subYears(new Date(), 21)) as string,
								),
								not(isNotesOnly),
								eq(clients.status, true),
							),
						}),
						ctx.db.query.clients.findMany({
							where: and(
								eq(clients.flag, "poor_address_lookup"),
								not(isNotesOnly),
								eq(clients.status, true),
							),
						}),
					]);

				return {
					clientsWithoutDistrict,
					clientsWithPoorAddressLookup,
				};
			});
		},
	),

	getBabyNetErrors: permissionProcedure("issues:babynet-ageout").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getBabyNetErrors", async () => {
				const ageOutDate = localDateToDateOnly(
					subYears(new Date(), 3),
				) as string;

				const clientsTooOldForBabyNet = await ctx.db.query.clients.findMany({
					where: and(
						or(
							like(clients.primaryInsurance, "%BabyNet%"),
							sql`JSON_SEARCH(${clients.secondaryInsurance}, 'one', '%BabyNet%') IS NOT NULL`,
						),
						lt(clients.dob, ageOutDate),
						eq(clients.status, true),
					),
					orderBy: clients.addedDate,
				});

				return clientsTooOldForBabyNet;
			});
		},
	),

	getAdultClients: permissionProcedure("issues:adult-clients").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getAdultClients", async () => {
				const adultCutOff = localDateToDateOnly(
					subYears(new Date(), SCHOOL_RECORDS_ADULT_AGE),
				) as string;

				return ctx.db.query.clients.findMany({
					where: and(
						eq(clients.status, true),
						not(isNotesOnly),
						lte(clients.dob, adultCutOff),
					),
					orderBy: clients.dob,
				});
			});
		},
	),

	getExpiringPaNoEval: permissionProcedure("issues:expiring-pa-no-eval").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getExpiringPaNoEval", () =>
				getExpiringPaNoEvalList(ctx.db),
			);
		},
	),

	getNotInTAErrors: permissionProcedure("issues:not-in-ta").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getNotInTAErrors", async () => {
				const clientsNotInTA = await ctx.db.query.clients.findMany({
					where: isNull(clients.addedDate),
					orderBy: clients.addedDate,
				});

				return clientsNotInTA;
			});
		},
	),

	getDropList: permissionProcedure("issues:droplist").query(async ({ ctx }) => {
		return fetchWithCache(
			ctx,
			CACHE_KEY_DROP_LIST,
			async () => {
				const uniqueClientsMap = new Map<number, ClientWithIssueInfo>();

				const overRemindedQs = await ctx.db.query.clients.findMany({
					where: eq(clients.status, true),
					with: {
						questionnaires: {
							where: and(
								or(
									eq(questionnaires.status, "PENDING"),
									eq(questionnaires.status, "SPANISH"),
									eq(questionnaires.status, "POSTEVAL_PENDING"),
								),
								gt(questionnaires.reminded, 3),
								sql`(
									(SELECT sessionStartedAt FROM emr_client WHERE id = ${questionnaires.clientId}) IS NULL
									OR COALESCE(${questionnaires.sent}, ${questionnaires.updatedAt}) >= (SELECT sessionStartedAt FROM emr_client WHERE id = ${questionnaires.clientId})
								)`,
							),
						},
					},
				});

				for (const client of overRemindedQs) {
					if (client.questionnaires.length > 0) {
						const hasPostEvalPending = client.questionnaires.some(
							(q) => q.status === "POSTEVAL_PENDING",
						);
						const reason = hasPostEvalPending
							? "Qs pending (3 reminders, post-eval)"
							: "Qs pending (3 reminders)";

						// Create a clean client object without the joined data
						const { questionnaires: qList, ...clientData } = client;

						// Date-only "YYYY-MM-DD" strings compare correctly as text.
						let oldestDate: string | undefined;
						for (const q of qList) {
							if (q.sent && (!oldestDate || q.sent < oldestDate)) {
								oldestDate = q.sent;
							}
						}

						uniqueClientsMap.set(clientData.id, {
							...(clientData as typeof clients.$inferSelect),
							additionalInfo: reason,
							initialFailureDate: oldestDate,
						});
					}
				}

				const clientsWithFailures = await ctx.db.query.clients.findMany({
					where: eq(clients.status, true),
					with: {
						failures: {
							where: and(
								gt(failures.reminded, 3),
								lt(failures.reminded, FAILURE_RESOLVED_AT),
							),
						},
					},
				});

				for (const client of clientsWithFailures) {
					if (client.failures.length > 0) {
						let maxReminded = 0;
						let failureReasonText = "";
						let oldestFailureDate: string | undefined;

						for (const f of client.failures) {
							if (f.reminded && f.reminded > maxReminded) {
								maxReminded = f.reminded;
								failureReasonText = f.reason;
							}
							if (!oldestFailureDate || f.failedDate < oldestFailureDate) {
								oldestFailureDate = f.failedDate;
							}
						}

						const newReason = `${failureReasonText.charAt(0).toUpperCase()}${failureReasonText.slice(1)} (3 reminders)`;

						// Create a clean client object without the joined data
						const { failures: _, ...clientData } = client;

						if (uniqueClientsMap.has(clientData.id)) {
							// Client already found (e.g., in the questionnaire query), so append the reason
							const existingClient = uniqueClientsMap.get(clientData.id);
							if (existingClient) {
								existingClient.additionalInfo += ` / ${newReason}`;
								if (
									oldestFailureDate &&
									(!existingClient.initialFailureDate ||
										oldestFailureDate < existingClient.initialFailureDate)
								) {
									existingClient.initialFailureDate = oldestFailureDate;
								}
							}
						} else {
							// New client, add with the failure reason
							uniqueClientsMap.set(clientData.id, {
								...(clientData as typeof clients.$inferSelect),
								additionalInfo: newReason,
								initialFailureDate: oldestFailureDate,
							});
						}
					}
				}

				const outreachExhausted = await ctx.db.query.clients.findMany({
					where: and(
						eq(clients.status, true),
						not(isNotesOnly),
						sql`JSON_EXTRACT(${clients.referralData}, '$.needsReachOut') = 'reach_out'`,
						sql`JSON_LENGTH(JSON_EXTRACT(${clients.referralData}, '$.outreachAttempts')) >= 3`,
					),
				});

				for (const client of outreachExhausted) {
					const attempts = client.referralData?.outreachAttempts ?? [];
					// attemptedAt is an instant; reduce it to its business-local day.
					const firstAttemptDate = attempts[0]
						? formatInBusinessTime(
								new Date(attempts[0].attemptedAt),
								"yyyy-MM-dd",
							)
						: undefined;
					const newReason =
						"Outreach attempts exhausted (3 failed contact attempts)";

					if (uniqueClientsMap.has(client.id)) {
						const existingClient = uniqueClientsMap.get(client.id);
						if (existingClient) {
							existingClient.additionalInfo += ` / ${newReason}`;
							if (
								firstAttemptDate &&
								(!existingClient.initialFailureDate ||
									firstAttemptDate < existingClient.initialFailureDate)
							) {
								existingClient.initialFailureDate = firstAttemptDate;
							}
						}
					} else {
						uniqueClientsMap.set(client.id, {
							...client,
							additionalInfo: newReason,
							initialFailureDate: firstAttemptDate,
						});
					}
				}

				// Oldest first, clients with no date last.
				return Array.from(uniqueClientsMap.values()).sort((a, b) => {
					if (!a.initialFailureDate || !b.initialFailureDate) {
						return (
							Number(!a.initialFailureDate) - Number(!b.initialFailureDate)
						);
					}
					return compareDateOnly(a.initialFailureDate, b.initialFailureDate);
				});
			},
			60,
		);
	}),

	getNoDriveIdErrors: permissionProcedure("issues:no-drive-ids").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getNoDriveIdErrors", async () => {
				const noDriveId = await ctx.db.query.clients.findMany({
					where: and(not(isNotesOnly), isNull(clients.driveId)),
					orderBy: clients.addedDate,
				});

				return noDriveId;
			});
		},
	),

	getDD4: permissionProcedure("issues:dd4").query(async ({ ctx }) => {
		return fetchIssueList(ctx, "getDD4", async () => {
			const dd4 = await ctx.db.query.clients.findMany({
				where: and(
					eq(clients.schoolDistrict, "Dorchester School District 4"),
					eq(clients.status, true),
				),
				orderBy: clients.addedDate,
			});
			return dd4;
		});
	}),

	getPossiblePrivatePay: permissionProcedure("issues:private-pay").query(
		async ({ ctx }) => {
			return fetchWithCache(ctx, CACHE_KEY_POSSIBLE_PRIVATE_PAY, async () => {
				const noPaymentMethodOrNoEligors = await ctx.db
					.select({
						...getTableColumns(clients),
						referralMessageSentAt: referralMsgLog.sentAt,
					})
					.from(clients)
					.leftJoin(
						clientsEvaluators,
						eq(clients.id, clientsEvaluators.clientId),
					)
					.leftJoin(
						referralMsgLog,
						and(
							eq(clients.id, referralMsgLog.clientId),
							eq(referralMsgLog.isPrivatePayOutreach, true),
						),
					)
					.where(
						and(
							or(
								and(
									isNull(clients.primaryInsurance),
									isNull(clients.secondaryInsurance),
									eq(clients.privatePay, false),
									not(
										eq(clients.schoolDistrict, "Dorchester School District 4"),
									), // We can't work with anyone in DD4
								),
								isNull(clientsEvaluators.clientId),
							),
							eq(clients.status, true),
							not(isNotesOnly),
						),
					)
					.orderBy(clients.addedDate);

				if (noPaymentMethodOrNoEligors.length === 0) return [];

				const response = await pyFetch(
					`/clients/possible-private-pay-reasons`,
					{
						method: "POST",
						session: ctx.headers,
						json: {
							client_ids: noPaymentMethodOrNoEligors.map((c) => c.id),
						},
					},
				);

				if (!response.ok) {
					throw new Error(
						`Failed to fetch private-pay reasons: ${response.status}`,
					);
				}

				const reasonsByClientId = (await response.json()) as Record<
					string,
					string
				>;

				const result: ClientWithIssueInfo[] = noPaymentMethodOrNoEligors
					.filter((client) => reasonsByClientId[String(client.id)])
					.map((client) => ({
						...client,
						additionalInfo: reasonsByClientId[String(client.id)],
					}));

				return result;
			});
		},
	),

	getAutismStops: permissionProcedure("issues:autism-stops").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getAutismStops", async () => {
				const autismStops = await ctx.db.query.clients.findMany({
					where: and(eq(clients.autismStop, true), eq(clients.status, true)),
					orderBy: clients.addedDate,
				});

				return autismStops;
			});
		},
	),

	getNoReferralSource: permissionProcedure("issues:no-referral-source").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getNoReferralSource", async () => {
				const noReferralSource = await ctx.db.query.clients.findMany({
					where: and(
						or(
							eq(clients.referralSource, "No Referral Source"),
							isNull(clients.referralSource),
						),
						eq(clients.status, true),
						not(isNotesOnly),
					),
					orderBy: clients.addedDate,
				});

				return noReferralSource;
			});
		},
	),

	getPaused: permissionProcedure("issues:paused-clients").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getPaused", async () => {
				const pausedClients = await ctx.db.query.clients.findMany({
					where: eq(clients.pause, true),
					orderBy: clients.addedDate,
				});

				return pausedClients;
			});
		},
	),

	getEvaluationInProcess: permissionProcedure(
		"issues:evaluation-in-process",
	).query(async ({ ctx }) => {
		return fetchIssueList(ctx, "getEvaluationInProcess", async () => {
			const evaluationClients = await ctx.db.query.clients.findMany({
				where: and(
					eq(clients.evaluationInProcess, true),
					eq(clients.status, true),
				),
				orderBy: clients.addedDate,
			});

			return evaluationClients;
		});
	}),

	getMissingAppointments: permissionProcedure(
		"issues:missing-appointments",
	).query(async ({ ctx }) => {
		return fetchWithCache(
			ctx,
			CACHE_KEY_MISSING_APPOINTMENTS,
			() => getMissingAppointmentsList(ctx.db),
			6 * 60 * 1000, // 6 hours
		);
	}),

	getUnreviewedRecords: permissionProcedure("issues:unreviewed-records").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getUnreviewedRecords", () =>
				getUnreviewedRecordsList(ctx.db),
			);
		},
	),

	getUnconfirmedCharterSchool: permissionProcedure(
		"issues:charter-school-confirm",
	).query(async ({ ctx }) => {
		return fetchIssueList(ctx, "getUnconfirmedCharterSchool", () =>
			getUnconfirmedCharterSchoolList(ctx.db),
		);
	}),

	getInsuranceMismatch: permissionProcedure("issues:insurance-mismatch").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getInsuranceMismatch", () =>
				getInsuranceMismatchList(ctx.db),
			);
		},
	),

	getSpecialAccommodations: permissionProcedure(
		"issues:special-accommodations",
	).query(async ({ ctx }) => {
		return fetchIssueList(ctx, "getSpecialAccommodations", () =>
			getSpecialAccommodationsList(ctx.db),
		);
	}),

	getDdsRequests: permissionProcedure("issues:dds-requests").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getDdsRequests", () =>
				getDdsRequestsList(ctx.db),
			);
		},
	),

	getMedicaidNotFound: permissionProcedure("issues:insurance-mismatch").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getMedicaidNotFound", () =>
				getMedicaidNotFoundList(ctx.db),
			);
		},
	),

	getMedicaidIneligible: permissionProcedure("issues:insurance-mismatch").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getMedicaidIneligible", () =>
				getMedicaidIneligibleList(ctx.db),
			);
		},
	),
});
