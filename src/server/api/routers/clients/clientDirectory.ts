import {
	and,
	count,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	not,
	or,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import {
	getRecordsBlockerReason,
	getUnsupportedLanguageReason,
	isCharterSchoolUnconfirmed,
} from "~/lib/client-blockers";
import type { ClientColor } from "~/lib/colors";
import { FAILURE_RESOLVED_AT } from "~/lib/failures";
import {
	evaluatorFirstName,
	formatInBusinessTime,
	getClosestOfficeKey,
	getInsuranceShortName,
} from "~/lib/utils";
import {
	asdAdhdFacetCondition,
	facetCondition,
	isUnsetText,
	NONE_FILTER_VALUE,
	resolveInsuranceAliasNames,
	secondaryInsuranceIncludes,
	splitNoneValue,
	toCountMap,
} from "~/server/api/filters";
import {
	getPriorityInfo,
	isNotesOnly,
} from "~/server/api/routers/clients/clientHelpers";
import {
	buildClientIdPrefixCondition,
	buildClientNameWordsCondition,
} from "~/server/api/routers/clients/clientNameSearch";
import {
	type Context,
	createTRPCRouter,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	clientInsurancePolicies,
	clients,
	evaluators,
	externalRecordRequests,
	externalRecords,
	failures,
	notes,
	officeDriveTimes,
	reports,
	schedulingClients,
	users,
} from "~/server/db/schema";

const directoryFilterSchema = z.object({
	nameSearch: z.string().optional(),
	asdAdhd: z.array(z.string()).optional(),
	primaryInsurance: z.array(z.string()).optional(),
	secondaryInsurance: z.array(z.string()).optional(),
	language: z.array(z.string()).optional(),
	status: z.enum(["active", "inactive", "all"]).optional(),
	color: z.array(z.string()).optional(),
	priority: z.array(z.enum(["highPriority", "babyNet", "both"])).optional(),
});

type DirectoryFilterInput = z.infer<typeof directoryFilterSchema>;
type DirectoryFilterField = Exclude<
	keyof DirectoryFilterInput,
	"nameSearch" | "sort" | "sortDir"
>;

async function buildDirectoryConditions(
	db: Context["db"],
	input: DirectoryFilterInput,
	exclude?: DirectoryFilterField,
	aliasCache?: Map<string, Promise<string[]>>,
) {
	const conditions = [not(isNotesOnly)];
	const effectiveStatus = input.status ?? "active";

	if (exclude !== "status") {
		if (effectiveStatus === "active") {
			conditions.push(eq(clients.status, true));
		} else if (effectiveStatus === "inactive") {
			conditions.push(eq(clients.status, false));
		}
	}

	if (input.nameSearch) {
		const trimmedSearch = input.nameSearch.trim();
		const searchCondition =
			buildClientIdPrefixCondition(trimmedSearch) ??
			buildClientNameWordsCondition(trimmedSearch);
		if (searchCondition) conditions.push(searchCondition);
	}

	if (exclude !== "asdAdhd" && input.asdAdhd?.length) {
		conditions.push(asdAdhdFacetCondition(input.asdAdhd));
	}

	const resolveAliases = async (selected: string[]) =>
		(
			await Promise.all(
				splitNoneValue(selected).values.map((v) =>
					resolveInsuranceAliasNames(db, v, aliasCache),
				),
			)
		).flat();

	if (exclude !== "primaryInsurance" && input.primaryInsurance?.length) {
		const matchNames = await resolveAliases(input.primaryInsurance);
		conditions.push(
			facetCondition(
				input.primaryInsurance,
				(values) =>
					or(
						inArray(clients.primaryInsurance, matchNames),
						// Clients flagged BabyNet count as BabyNet even when no insurance field says so.
						values.some((v) => v.toLowerCase() === "babynet")
							? eq(clients.babyNet, true)
							: undefined,
					),
				isNull(clients.primaryInsurance),
			),
		);
	}

	if (exclude !== "secondaryInsurance" && input.secondaryInsurance?.length) {
		const matchNames = await resolveAliases(input.secondaryInsurance);
		conditions.push(
			facetCondition(
				input.secondaryInsurance,
				() => secondaryInsuranceIncludes(matchNames),
				or(
					isNull(clients.secondaryInsurance),
					sql`JSON_LENGTH(${clients.secondaryInsurance}) = 0`,
				),
			),
		);
	}

	if (exclude !== "language" && input.language?.length) {
		conditions.push(
			facetCondition(
				input.language,
				(values) => inArray(clients.language, values),
				isUnsetText(clients.language),
			),
		);
	}

	if (exclude !== "priority" && input.priority?.length) {
		const { isHighPriorityClient, isHighPriorityBN: babyNetCondition } =
			getPriorityInfo();
		if (!babyNetCondition)
			throw new Error("Unable to compute BabyNet condition");

		const subConditions = [];
		if (input.priority.includes("highPriority")) {
			subConditions.push(and(isHighPriorityClient, not(babyNetCondition)));
		}
		if (input.priority.includes("babyNet")) {
			subConditions.push(and(babyNetCondition, not(isHighPriorityClient)));
		}
		if (input.priority.includes("both")) {
			subConditions.push(and(isHighPriorityClient, babyNetCondition));
		}
		const combined = or(...subConditions);
		if (combined) conditions.push(combined);
	}

	if (exclude !== "color" && input.color?.length) {
		conditions.push(inArray(clients.color, input.color as ClientColor[]));
	}

	return conditions;
}

// Client directory listing and its filter facet counts. Merged into
// `clientRouter` in client.ts, so callers still use `api.client.<name>`.
export const clientDirectoryRouter = createTRPCRouter({
	directory: protectedProcedure
		.input(directoryFilterSchema)
		.query(async ({ ctx, input }) => {
			const conditions = await buildDirectoryConditions(
				ctx.db,
				input,
				undefined,
				new Map(),
			);
			const { sortReasonSQL, orderBySQL } = getPriorityInfo();

			// The client sorts and re-sorts this full result set itself (it's
			// unpaginated), so the exact DB order doesn't matter beyond being stable.
			const [rows, allInsurances, unresolvedFailures, allOffices] =
				await Promise.all([
					ctx.db.query.clients.findMany({
						columns: {
							id: true,
							hash: true,
							fullName: true,
							asdAdhd: true,
							primaryInsurance: true,
							secondaryInsurance: true,
							language: true,
							paAssignedTo: true,
							status: true,
							color: true,
							dob: true,
							addedDate: true,
							latitude: true,
							longitude: true,
							pause: true,
							recordsNeeded: true,
							sessionStartedAt: true,
							referralData: true,
						},
						extras: { sortReason: sortReasonSQL },
						where: and(...conditions),
						orderBy: orderBySQL,
					}),
					ctx.db.query.insurances.findMany({ with: { aliases: true } }),
					ctx.db
						.select({ clientId: failures.clientId, reason: failures.reason })
						.from(failures)
						.where(lt(failures.reminded, FAILURE_RESOLVED_AT)),
					ctx.db.query.offices.findMany({
						where: (o, { eq }) => eq(o.archived, false),
					}),
				]);

			const failuresByClientId = new Map<number, string[]>();
			for (const row of unresolvedFailures) {
				const existing = failuresByClientId.get(row.clientId);
				if (existing) existing.push(row.reason);
				else failuresByClientId.set(row.clientId, [row.reason]);
			}

			const clientIds = rows.map((row) => row.id);

			// Prior auth expiration comes from the PRIMARY policy's precertExpireDate. A
			// client can have multiple PRIMARY policies over time (insurance
			// changes), so take the one with the most recent policyStartDate.
			// Appointments feed "DA/EVAL scheduled" (any upcoming, non-cancelled
			// appointment of that type), "location" (the most recent appointment's
			// office, falling back to the closest office if virtual), and
			// "evaluator" (their most recent/next appointment's evaluator,
			// falling back to their active scheduling-table assignment).
			// The closest-office fallback (used by getLocation below) is computed
			// in JS from the drive-time rows fetched here: this procedure is
			// unpaginated and can return the whole directory, and doing it in SQL
			// inlines one correlated subquery per office pair per row.
			const [
				primaryPolicies,
				relevantAppointments,
				schedulingAssignments,
				allEvaluators,
				externalRecordRows,
				externalRecordRequestRows,
				driveTimeRows,
				noteTitleRows,
				writerRows,
			] = clientIds.length
				? await Promise.all([
						ctx.db
							.select({
								clientId: clientInsurancePolicies.clientId,
								precertExpireDate: clientInsurancePolicies.precertExpireDate,
							})
							.from(clientInsurancePolicies)
							.where(
								and(
									inArray(clientInsurancePolicies.clientId, clientIds),
									sql`UPPER(${clientInsurancePolicies.policyType}) = 'PRIMARY'`,
								),
							)
							.orderBy(desc(clientInsurancePolicies.policyStartDate)),
						ctx.db
							.select({
								clientId: appointments.clientId,
								startTime: appointments.startTime,
								daEval: appointments.daEval,
								locationKey: appointments.locationKey,
								billingOnly: appointments.billingOnly,
								evaluatorNpi: appointments.evaluatorNpi,
							})
							.from(appointments)
							.where(
								and(
									inArray(appointments.clientId, clientIds),
									eq(appointments.cancelled, false),
									eq(appointments.placeholder, false),
								),
							)
							.orderBy(desc(appointments.startTime)),
						ctx.db
							.select({
								clientId: schedulingClients.clientId,
								evaluatorNpi: schedulingClients.evaluator,
							})
							.from(schedulingClients)
							.where(
								and(
									inArray(schedulingClients.clientId, clientIds),
									eq(schedulingClients.archived, false),
								),
							),
						ctx.db
							.select({
								npi: evaluators.npi,
								providerName: evaluators.providerName,
								archived: evaluators.archived,
							})
							.from(evaluators),
						ctx.db
							.select({
								clientId: externalRecords.clientId,
								content: externalRecords.content,
							})
							.from(externalRecords)
							.where(inArray(externalRecords.clientId, clientIds)),
						ctx.db
							.select({
								clientId: externalRecordRequests.clientId,
								requestedDate: externalRecordRequests.requestedDate,
								holdUntil: externalRecordRequests.holdUntil,
								createdAt: externalRecordRequests.createdAt,
							})
							.from(externalRecordRequests)
							.where(inArray(externalRecordRequests.clientId, clientIds)),
						ctx.db
							.select({
								clientId: officeDriveTimes.clientId,
								officeKey: officeDriveTimes.officeKey,
								distanceMiles: officeDriveTimes.distanceMiles,
							})
							.from(officeDriveTimes)
							.where(inArray(officeDriveTimes.clientId, clientIds)),
						ctx.db
							.select({ clientId: notes.clientId, title: notes.title })
							.from(notes)
							.where(inArray(notes.clientId, clientIds)),
						ctx.db
							.select({
								clientId: reports.clientId,
								status: reports.status,
								writerName: users.name,
								writerEmail: reports.writerEmail,
							})
							.from(reports)
							.leftJoin(users, eq(users.id, reports.writerUserId))
							.where(
								and(
									inArray(reports.clientId, clientIds),
									isNull(reports.archivedAt),
								),
							)
							.orderBy(desc(reports.createdAt)),
					])
				: [[], [], [], [], [], [], [], [], []];

			const sessionStartedAtByClientId = new Map(
				rows.map((row) => [row.id, row.sessionStartedAt]),
			);

			const hasExternalRecordContentByClientId = new Set(
				externalRecordRows
					.filter((row) => row.content !== null)
					.map((row) => row.clientId),
			);

			const requestedDatesByClientId = new Map<number, string[]>();
			const pendingHoldUntilByClientId = new Map<number, string | null>();
			for (const row of externalRecordRequestRows) {
				const sessionStartedAt = sessionStartedAtByClientId.get(row.clientId);
				if (sessionStartedAt && row.createdAt < sessionStartedAt) continue;
				if (!row.requestedDate) {
					pendingHoldUntilByClientId.set(row.clientId, row.holdUntil);
					continue;
				}
				const existing = requestedDatesByClientId.get(row.clientId);
				if (existing) existing.push(row.requestedDate);
				else requestedDatesByClientId.set(row.clientId, [row.requestedDate]);
			}

			const today = formatInBusinessTime(new Date(), "yyyy-MM-dd");

			const noteTitleByClientId = new Map(
				noteTitleRows.map((row) => [row.clientId, row.title]),
			);

			// Rows are newest first, so the first report seen per client is the one
			// currently in play (archived reports are excluded in the query).
			const reportByClientId = new Map<
				number,
				{ writer: string | null; status: string }
			>();
			for (const row of writerRows) {
				if (reportByClientId.has(row.clientId)) continue;
				reportByClientId.set(row.clientId, {
					writer: row.writerName ?? row.writerEmail,
					status: row.status,
				});
			}

			const priorAuthDateByClientId = new Map<number, string | null>();
			for (const row of primaryPolicies) {
				if (!priorAuthDateByClientId.has(row.clientId)) {
					priorAuthDateByClientId.set(row.clientId, row.precertExpireDate);
				}
			}

			const driveMilesByClientId = new Map<number, Map<string, number>>();
			for (const row of driveTimeRows) {
				if (row.distanceMiles === null) continue;
				let officeMap = driveMilesByClientId.get(row.clientId);
				if (!officeMap) {
					officeMap = new Map();
					driveMilesByClientId.set(row.clientId, officeMap);
				}
				officeMap.set(row.officeKey, parseFloat(row.distanceMiles));
			}

			const closestOfficeKeyByClientId = new Map<number, string>();
			for (const row of rows) {
				if (!row.latitude || !row.longitude) continue;
				const closestKey = getClosestOfficeKey(
					parseFloat(row.latitude),
					parseFloat(row.longitude),
					allOffices,
					driveMilesByClientId.get(row.id),
				);
				if (closestKey) closestOfficeKeyByClientId.set(row.id, closestKey);
			}

			const officeNameByKey = new Map(
				allOffices.map((office) => [office.key, office.prettyName]),
			);
			const now = Date.now();
			const mostRecentLocationKeyByClientId = new Map<number, string | null>();
			const daScheduledClientIds = new Set<number>();
			const evalScheduledClientIds = new Set<number>();
			// relevantAppointments is ordered by startTime desc, so overwriting on
			// every match leaves the soonest upcoming appointment's date, which is
			// the one worth showing next to the DA/EVAL Scheduled yes/no flag.
			const daScheduledDateByClientId = new Map<number, Date>();
			const evalScheduledDateByClientId = new Map<number, Date>();
			// Next-upcoming wins over most-recent-past when both exist: overwriting
			// unconditionally on every future match leaves the soonest upcoming
			// appointment's evaluator (desc order), while the past map only takes
			// the first (most recent) past row seen per client.
			const upcomingEvaluatorNpiByClientId = new Map<number, number>();
			const pastEvaluatorNpiByClientId = new Map<number, number>();
			for (const appt of relevantAppointments) {
				if (
					!appt.billingOnly &&
					!mostRecentLocationKeyByClientId.has(appt.clientId)
				) {
					mostRecentLocationKeyByClientId.set(appt.clientId, appt.locationKey);
				}
				if (!appt.billingOnly && appt.startTime.getTime() >= now) {
					if (appt.daEval === "DA" || appt.daEval === "DAEVAL") {
						daScheduledClientIds.add(appt.clientId);
						daScheduledDateByClientId.set(appt.clientId, appt.startTime);
					}
					if (appt.daEval === "EVAL" || appt.daEval === "DAEVAL") {
						evalScheduledClientIds.add(appt.clientId);
						evalScheduledDateByClientId.set(appt.clientId, appt.startTime);
					}
					upcomingEvaluatorNpiByClientId.set(appt.clientId, appt.evaluatorNpi);
				} else if (
					!appt.billingOnly &&
					!pastEvaluatorNpiByClientId.has(appt.clientId)
				) {
					pastEvaluatorNpiByClientId.set(appt.clientId, appt.evaluatorNpi);
				}
			}

			const evaluatorNameByNpi = new Map(
				allEvaluators.map((e) => [e.npi, e.providerName]),
			);
			const activeEvaluatorNpis = new Set(
				allEvaluators.filter((e) => !e.archived).map((e) => e.npi),
			);
			const assignedEvaluatorNpiByClientId = new Map<number, number>();
			for (const row of schedulingAssignments) {
				if (row.evaluatorNpi && activeEvaluatorNpis.has(row.evaluatorNpi)) {
					assignedEvaluatorNpiByClientId.set(row.clientId, row.evaluatorNpi);
				}
			}

			const getEvaluatorFirstName = (clientId: number): string | null => {
				const npi =
					upcomingEvaluatorNpiByClientId.get(clientId) ??
					pastEvaluatorNpiByClientId.get(clientId) ??
					assignedEvaluatorNpiByClientId.get(clientId);
				if (!npi) return null;
				const providerName = evaluatorNameByNpi.get(npi);
				return providerName ? evaluatorFirstName(providerName) : null;
			};

			const getLocation = (clientId: number): string | null => {
				const locationKey = mostRecentLocationKeyByClientId.get(clientId);
				if (locationKey && locationKey !== "VIRTUAL") {
					return officeNameByKey.get(locationKey) ?? locationKey;
				}
				const closestKey = closestOfficeKeyByClientId.get(clientId);
				return closestKey ? (officeNameByKey.get(closestKey) ?? null) : null;
			};

			return rows.map(
				({ latitude: _latitude, longitude: _longitude, ...row }) => {
					const blockers = [...(failuresByClientId.get(row.id) ?? [])];

					if (row.pause) blockers.push("paused");

					const unsupportedLanguageReason = getUnsupportedLanguageReason(
						row.language,
					);
					if (unsupportedLanguageReason)
						blockers.push(unsupportedLanguageReason);

					if (row.recordsNeeded === null) {
						blockers.push("missing records-needed status");
					} else {
						const recordsBlockerReason = getRecordsBlockerReason({
							recordsNeeded: row.recordsNeeded,
							hasExternalRecordContent: hasExternalRecordContentByClientId.has(
								row.id,
							),
							isCharterSchoolUnconfirmed: isCharterSchoolUnconfirmed(
								row.referralData,
							),
							language: row.language,
							holdUntil: pendingHoldUntilByClientId.get(row.id),
							hasPendingRequest: pendingHoldUntilByClientId.has(row.id),
							requestedDates: requestedDatesByClientId.get(row.id) ?? [],
							today,
						});
						if (recordsBlockerReason) blockers.push(recordsBlockerReason);
					}

					return {
						...row,
						primaryInsurance: getInsuranceShortName(
							row.primaryInsurance,
							allInsurances,
						),
						secondaryInsurance: (row.secondaryInsurance ?? [])
							.map((name) => getInsuranceShortName(name, allInsurances))
							.filter((name): name is string => Boolean(name)),
						unresolvedFailures: blockers,
						priorAuthDate: priorAuthDateByClientId.get(row.id) ?? null,
						daScheduled: daScheduledClientIds.has(row.id),
						daScheduledDate: daScheduledDateByClientId.get(row.id) ?? null,
						evalScheduled: evalScheduledClientIds.has(row.id),
						evalScheduledDate: evalScheduledDateByClientId.get(row.id) ?? null,
						location: getLocation(row.id),
						evaluator: getEvaluatorFirstName(row.id),
						noteTitle: noteTitleByClientId.get(row.id) || null,
						reportWriter: reportByClientId.get(row.id)?.writer ?? null,
						reportStatus: reportByClientId.get(row.id)?.status ?? null,
					};
				},
			);
		}),

	directoryFacetCounts: protectedProcedure
		.input(directoryFilterSchema)
		.query(async ({ ctx, input }) => {
			const { isHighPriorityClient, isHighPriorityBN } = getPriorityInfo();

			// Each facet needs its own WHERE clause (excluding that facet's own
			// filter), but they all share the same insurance alias lookups, so
			// building them in parallel off one cache avoids re-querying the same
			// alias names once per facet.
			const aliasCache = new Map<string, Promise<string[]>>();
			const [
				asdAdhdConditions,
				insuranceConditions,
				secondaryInsuranceConditions,
				languageConditions,
				colorConditions,
				statusConditions,
				priorityConditions,
			] = await Promise.all([
				buildDirectoryConditions(ctx.db, input, "asdAdhd", aliasCache),
				buildDirectoryConditions(ctx.db, input, "primaryInsurance", aliasCache),
				buildDirectoryConditions(
					ctx.db,
					input,
					"secondaryInsurance",
					aliasCache,
				),
				buildDirectoryConditions(ctx.db, input, "language", aliasCache),
				buildDirectoryConditions(ctx.db, input, "color", aliasCache),
				buildDirectoryConditions(ctx.db, input, "status", aliasCache),
				buildDirectoryConditions(ctx.db, input, "priority", aliasCache),
			]);

			const [
				asdAdhdRows,
				insuranceRows,
				secondaryInsuranceRows,
				languageRows,
				colorRows,
				statusRows,
				priorityRows,
				allInsurances,
			] = await Promise.all([
				ctx.db
					.select({ value: clients.asdAdhd, count: count() })
					.from(clients)
					.where(and(...asdAdhdConditions))
					.groupBy(clients.asdAdhd),
				ctx.db
					.select({
						value: clients.primaryInsurance,
						babyNet: clients.babyNet,
						count: count(),
					})
					.from(clients)
					.where(and(...insuranceConditions))
					.groupBy(clients.primaryInsurance, clients.babyNet),
				ctx.db
					.select({ secondaryInsurance: clients.secondaryInsurance })
					.from(clients)
					.where(and(...secondaryInsuranceConditions)),
				ctx.db
					.select({ value: clients.language, count: count() })
					.from(clients)
					.where(and(...languageConditions))
					.groupBy(clients.language),
				ctx.db
					.select({ value: clients.color, count: count() })
					.from(clients)
					.where(and(...colorConditions))
					.groupBy(clients.color),
				ctx.db
					.select({ value: clients.status, count: count() })
					.from(clients)
					.where(and(...statusConditions))
					.groupBy(clients.status),
				ctx.db
					.select({
						highPriority:
							sql<number>`SUM(CASE WHEN ${isHighPriorityClient} AND NOT ${isHighPriorityBN} THEN 1 ELSE 0 END)`.mapWith(
								Number,
							),
						babyNet:
							sql<number>`SUM(CASE WHEN ${isHighPriorityBN} AND NOT ${isHighPriorityClient} THEN 1 ELSE 0 END)`.mapWith(
								Number,
							),
						both: sql<number>`SUM(CASE WHEN ${isHighPriorityClient} AND ${isHighPriorityBN} THEN 1 ELSE 0 END)`.mapWith(
							Number,
						),
					})
					.from(clients)
					.where(and(...priorityConditions)),
				ctx.db.query.insurances.findMany({ with: { aliases: true } }),
			]);

			const facetCounts = (
				rows: { value: string | null; count: number }[],
			) => ({
				counts: toCountMap(rows),
				total: rows.reduce((sum, row) => sum + row.count, 0),
			});
			const insuranceCounts: Record<string, number> = {};
			let insuranceTotal = 0;
			for (const row of insuranceRows) {
				insuranceTotal += row.count;
				const shortName =
					row.value === null
						? NONE_FILTER_VALUE
						: getInsuranceShortName(row.value, allInsurances);
				if (shortName) {
					insuranceCounts[shortName] =
						(insuranceCounts[shortName] ?? 0) + row.count;
				}
				// Clients flagged BabyNet also match the BabyNet filter, whatever
				// their primary insurance is.
				if (row.babyNet && shortName?.toLowerCase() !== "babynet") {
					insuranceCounts.BabyNet = (insuranceCounts.BabyNet ?? 0) + row.count;
				}
			}

			// secondaryInsurance is a JSON array, so counts are computed in JS:
			// each client is counted once per distinct short name it carries.
			const secondaryInsuranceCounts: Record<string, number> = {};
			for (const row of secondaryInsuranceRows) {
				const shortNames = new Set(
					(row.secondaryInsurance ?? [])
						.map((name) => getInsuranceShortName(name, allInsurances))
						.filter((name): name is string => Boolean(name)),
				);
				if (shortNames.size === 0) {
					secondaryInsuranceCounts[NONE_FILTER_VALUE] =
						(secondaryInsuranceCounts[NONE_FILTER_VALUE] ?? 0) + 1;
					continue;
				}
				for (const shortName of shortNames) {
					secondaryInsuranceCounts[shortName] =
						(secondaryInsuranceCounts[shortName] ?? 0) + 1;
				}
			}

			const statusCounts = facetCounts(
				statusRows.map((row) => ({
					value: row.value ? "active" : "inactive",
					count: row.count,
				})),
			);

			const priorityRow = priorityRows[0];
			const priorityCounts = {
				highPriority: priorityRow?.highPriority ?? 0,
				babyNet: priorityRow?.babyNet ?? 0,
				both: priorityRow?.both ?? 0,
			};

			return {
				asdAdhd: facetCounts(asdAdhdRows),
				primaryInsurance: { counts: insuranceCounts, total: insuranceTotal },
				secondaryInsurance: {
					counts: secondaryInsuranceCounts,
					total: secondaryInsuranceRows.length,
				},
				language: facetCounts(languageRows),
				color: facetCounts(colorRows),
				status: statusCounts,
				priority: {
					counts: priorityCounts,
					total:
						priorityCounts.highPriority +
						priorityCounts.babyNet +
						priorityCounts.both,
				},
			};
		}),

	getUniqueLanguages: protectedProcedure.query(async ({ ctx }) => {
		const rows = await ctx.db
			.selectDistinct({ language: clients.language })
			.from(clients)
			.where(isNotNull(clients.language));

		return rows
			.map((row) => row.language)
			.filter((language): language is string => Boolean(language))
			.sort();
	}),
});
