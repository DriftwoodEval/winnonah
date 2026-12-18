import { createHash } from "node:crypto";
import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { subMonths, subYears } from "date-fns";
import {
	and,
	asc,
	count,
	desc,
	eq,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	lte,
	ne,
	not,
	or,
	sql,
} from "drizzle-orm";
import { distance as levDistance } from "fastest-levenshtein";
import { z } from "zod";
import {
	type AssessmentSnapshot,
	aggregateBillingCodes,
	calculateAdditionalAppointments,
} from "~/lib/billing";
import { fetchIssueList, fetchWithCache, invalidateCache } from "~/lib/cache";
import {
	getRecordsBlockerReason,
	getUnsupportedLanguageReason,
	isCharterSchoolUnconfirmed,
	SCHOOL_RECORDS_ADULT_AGE,
} from "~/lib/client-blockers";
import type { ClientCardSummary } from "~/lib/clients/client-card";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import { CLIENT_COLOR_KEYS, type ClientColor } from "~/lib/colors";
import { ALLOWED_ASD_ADHD_VALUES } from "~/lib/constants";
import { FAILURE_RESOLVED_AT, isDropListFailure } from "~/lib/failures";
import {
	renameDriveFolder,
	syncPunchDataThrottled,
	updatePunchData,
} from "~/lib/integrations/google";
import {
	getDdsRequestsList,
	getDuplicateNamesList,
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
	appendMissingLines,
	extractTextFromContent,
	insertLineIntoNotes,
} from "~/lib/notes-merge";
import {
	formatReferralHistoryEntry,
	NOT_A_REFERRAL_CHANGE,
	REFERRAL_HISTORY_ACTIONS,
} from "~/lib/referral-history";
import {
	compareDateOnly,
	evaluatorFirstName,
	formatInBusinessTime,
	getClosestOfficeKey,
	getInsuranceMismatchSignature,
	getInsuranceShortName,
	getInsuranceShortNamesList,
	getMedicaidInsuranceShortName,
	getOfficeDistanceMiles,
	hasPermission,
	isBabyNetInsurance,
	isNotesOnlyClientId,
	isPolicyActive,
	localDateToDateOnly,
} from "~/lib/utils";
import { referralDataSchema } from "~/lib/validations/config";
import { diffValues, setAuditDetail } from "~/server/api/audit";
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
import { ensurePendingExternalRecordRequest } from "~/server/api/routers/clients/externalRecords";
import { saveNoteInternal } from "~/server/api/routers/clients/notes";
import {
	assertPermission,
	assertPermissionOrBabyNetLimited,
	type Context,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	assessmentTypes,
	auditLogs,
	clientDashboardSectionHistory,
	clientInsurancePolicies,
	clientRelated,
	clients,
	clientsEvaluators,
	duplicateNameIgnore,
	evaluators,
	externalRecordRequests,
	externalRecords,
	failures,
	inPersonAssessments,
	insuranceAliases,
	insuranceMismatchIgnore,
	insurances,
	notes,
	officeDriveTimes,
	offices,
	questionnaires,
	referralMsgLog,
	reports,
	schedulingClients,
	schoolDistricts,
	scriptRuns,
	specialAccommodationsNotices,
	users,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";
import { getQuestionnaireEligibilityAge } from "~/server/services/questionnaire-age";

const isNotesOnly = eq(sql`LENGTH(${clients.id})`, 5);
const CACHE_KEY_DROP_LIST = "clients:drop-list";

type ClientRow = typeof clients.$inferSelect;

function matchNotesOnlyToReal(notesOnlyName: string, real: ClientRow) {
	const legalName = `${real.firstName.toLowerCase()} ${real.lastName.toLowerCase()}`;
	const fullName = real.preferredName
		? `${real.preferredName} ${real.lastName}`.toLowerCase()
		: real.fullName.toLowerCase();
	const distance = Math.min(
		levDistance(notesOnlyName, legalName),
		levDistance(notesOnlyName, fullName),
	);
	const isMatch =
		distance <= 3 ||
		notesOnlyName.includes(legalName) ||
		legalName.includes(notesOnlyName) ||
		(real.preferredName &&
			(notesOnlyName.includes(fullName) || fullName.includes(notesOnlyName)));
	return { distance, isMatch: !!isMatch };
}

// When any candidate is an exact name match (distance 0), the fuzzier ones are
// almost always noise, so keep only the exact matches. Multiple exact matches
// are all kept.
function preferExactMatches<T extends { distance: number }>(matches: T[]): T[] {
	return matches.some((m) => m.distance === 0)
		? matches.filter((m) => m.distance === 0)
		: matches;
}
function buildClientIdPrefixCondition(trimmedSearch: string) {
	const numericId = parseInt(trimmedSearch, 10);
	if (Number.isNaN(numericId) || !/^\d+$/.test(trimmedSearch)) return undefined;

	return like(clients.id, `${numericId}%`);
}

// fullName with punctuation stripped, matching how search words are cleaned.
// The doubled escaping is deliberate: the backslash has to survive both JS and
// SQL string parsing.
const cleanedFullNameExpr = sql`REGEXP_REPLACE(${clients.fullName}, '[^\\\\w ]', '')`;

function buildClientNameWordsCondition(trimmedSearch: string) {
	if (trimmedSearch.length < 3 || !/[a-zA-Z]/.test(trimmedSearch)) {
		return undefined;
	}

	const searchWords = nameSearchWords(trimmedSearch);
	if (searchWords.length === 0) return undefined;

	const nameConditions = searchWords.map(
		(word) => sql`${cleanedFullNameExpr} like ${`%${word}%`}`,
	);

	return and(...nameConditions);
}

// Superset SQL prefilter for name words that are within one Levenshtein edit of
// a name in the record. If a single character is substituted, inserted, or
// deleted, at least one half of the word survives intact, so an exact substring
// match on either half is guaranteed to include every true edit-distance-1 hit.
// It also lets through false positives, which fuzzyNameRowMatches removes in JS.
function buildFuzzyNameWordsCondition(searchWords: string[]) {
	const perWord = searchWords.map((word) => {
		if (word.length < 4) {
			return sql`${cleanedFullNameExpr} like ${`%${word}%`}`;
		}
		const mid = Math.ceil(word.length / 2);
		const head = word.slice(0, mid);
		const tail = word.slice(word.length - mid);
		return or(
			sql`${cleanedFullNameExpr} like ${`%${word}%`}`,
			sql`${cleanedFullNameExpr} like ${`%${head}%`}`,
			sql`${cleanedFullNameExpr} like ${`%${tail}%`}`,
		);
	});
	return and(...perWord);
}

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

export const CACHE_KEY_MISSING_APPOINTMENTS = "clients:missing-appointments";
export const CACHE_KEY_POSSIBLE_PRIVATE_PAY = "clients:possible-private-pay";

async function computeRuleBasedSnapshot(
	db: Context["db"],
	clientId: number,
	ageInYears: number,
	asdAdhd: string | null | undefined,
	sessionStartedAt: Date | null,
): Promise<AssessmentSnapshot> {
	const allRules = await db.query.questionnaireRules.findMany();

	const ageFiltered = allRules.filter(
		(r) => r.minAge <= ageInYears && r.maxAge >= ageInYears,
	);

	const wantedDiagnoses = new Set<string | null>();
	if (!asdAdhd) {
		wantedDiagnoses.add("ASD");
		wantedDiagnoses.add("ADHD");
	} else {
		if (asdAdhd.includes("ASD")) wantedDiagnoses.add("ASD");
		if (asdAdhd.includes("ADHD")) wantedDiagnoses.add("ADHD");
	}

	const applicableRules = ageFiltered.filter((r) => {
		if (r.daeval === "DAEVAL") return r.diagnosis === null;
		return wantedDiagnoses.has(r.diagnosis);
	});

	const neededTypes = new Set<string>();
	for (const rule of applicableRules) {
		for (const q of rule.questionnaires ?? []) neededTypes.add(q);
		for (const ipa of rule.inPersonAssessments ?? []) neededTypes.add(ipa);
	}

	if (neededTypes.size === 0) {
		return {
			minutes: 0,
			computedAt: new Date().toISOString(),
			ageInYears,
			asdAdhd: asdAdhd ?? null,
			includedTypes: [],
			excludedExternal: [],
		};
	}

	const [externalQs, externalIPAs] = await Promise.all([
		db
			.select({ type: questionnaires.questionnaireType })
			.from(questionnaires)
			.where(
				and(
					eq(questionnaires.clientId, clientId),
					eq(questionnaires.status, "EXTERNAL"),
					sessionStartedAt
						? sql`COALESCE(${questionnaires.sent}, ${questionnaires.updatedAt}) >= ${sessionStartedAt}`
						: undefined,
				),
			),
		db
			.select({ type: inPersonAssessments.assessmentType })
			.from(inPersonAssessments)
			.where(
				and(
					eq(inPersonAssessments.clientId, clientId),
					eq(inPersonAssessments.status, "EXTERNAL"),
				),
			),
	]);

	const externalTypes = new Set([
		...externalQs.map((q) => q.type),
		...externalIPAs.map((ipa) => ipa.type),
	]);

	const excludedExternal = [...neededTypes].filter((t) => externalTypes.has(t));
	const billableTypes = [...neededTypes].filter((t) => !externalTypes.has(t));

	const typeRows =
		billableTypes.length > 0
			? await db
					.select({
						name: assessmentTypes.name,
						minutes: assessmentTypes.minutes,
					})
					.from(assessmentTypes)
					.where(inArray(assessmentTypes.name, billableTypes))
			: [];

	const minutes = typeRows.reduce((sum, row) => sum + (row.minutes ?? 0), 0);

	return {
		minutes,
		computedAt: new Date().toISOString(),
		ageInYears,
		asdAdhd: asdAdhd ?? null,
		includedTypes: typeRows.map((r) => r.name),
		excludedExternal,
	};
}

export async function computeAndStoreAssessmentSnapshot(
	db: Context["db"],
	clientId: number,
): Promise<AssessmentSnapshot> {
	const client = await db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: { dob: true, asdAdhd: true, sessionStartedAt: true },
	});
	if (!client) {
		return {
			minutes: 0,
			computedAt: new Date().toISOString(),
			ageInYears: 0,
			asdAdhd: null,
			includedTypes: [],
			excludedExternal: [],
		};
	}

	const ageInYears = await getQuestionnaireEligibilityAge(
		db,
		clientId,
		client.dob,
	);

	const snapshot = await computeRuleBasedSnapshot(
		db,
		clientId,
		ageInYears,
		client.asdAdhd,
		client.sessionStartedAt,
	);

	await db
		.update(clients)
		.set({ assessmentData: snapshot })
		.where(eq(clients.id, clientId));

	return snapshot;
}

export const getPriorityInfo = () => {
	const now = new Date();
	const BNAgeOutDate = subYears(now, 3);
	const highPriorityBNAge = subMonths(now, 30); // 2 years and 6 months

	const isHighPriorityClient = eq(clients.highPriority, true);

	const isHighPriorityBN = and(
		or(
			like(clients.primaryInsurance, "%BabyNet%"),
			sql`JSON_SEARCH(${clients.secondaryInsurance}, 'one', '%BabyNet%') IS NOT NULL`,
			eq(clients.babyNet, true),
		),
		lt(clients.dob, localDateToDateOnly(highPriorityBNAge) as string),
		gt(clients.dob, localDateToDateOnly(BNAgeOutDate) as string),
	);

	const sortReasonSQL = sql<string>`CASE
      WHEN ${isHighPriorityBN} AND ${isHighPriorityClient} THEN 'BabyNet and High Priority'
      WHEN ${isHighPriorityBN} THEN 'BabyNet above 2:6'
      WHEN ${isHighPriorityClient} THEN 'High Priority'
      WHEN ${isNotesOnly} THEN 'Notes Only'
      ELSE 'Added Date'
    END`.as("sortReason");

	const orderBySQL = [
		// Primary sorting: 0 for BabyNet, 1 for top priority, 2 for everyone else
		sql`CASE
			WHEN ${isHighPriorityBN} AND ${isHighPriorityClient} THEN 0
      WHEN ${isHighPriorityBN} THEN 1
      WHEN ${isHighPriorityClient} THEN 2
      ELSE 3
    END`,
		// Secondary sorting: BabyNet group is sorted by DOB, all others by added date
		sql`CASE
      WHEN ${isHighPriorityBN} THEN ${clients.dob}
      ELSE ${clients.addedDate}
    END`,
	];

	// A combined flag for any type of priority status
	const isPriority = or(isHighPriorityClient, isHighPriorityBN);

	return {
		isPriority,
		isHighPriorityClient,
		isHighPriorityBN,
		sortReasonSQL,
		orderBySQL,
	};
};

export const clientRouter = createTRPCRouter({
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

	resolveFailure: permissionProcedure("clients:resolvefailure")
		.input(z.object({ clientId: z.number(), reason: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Resolving failure");

			await ctx.db
				.update(failures)
				.set({ reminded: sql`reminded + ${FAILURE_RESOLVED_AT}` })
				.where(
					and(
						eq(failures.clientId, input.clientId),
						eq(failures.reason, input.reason),
					),
				);
		}),

	requestMedicaidRecheck: permissionProcedure("clients:medicaid-recheck")
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Requesting Medicaid recheck");

			await ctx.db
				.update(clients)
				.set({ medicaidRecheck: true })
				.where(eq(clients.id, input.clientId));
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

	autoUpdateBabyNet: protectedProcedure.mutation(async ({ ctx }) => {
		const ageOutDate = localDateToDateOnly(subYears(new Date(), 3)) as string;

		// Discussed in meeting on 9/11/25: Automatically disable BabyNet bool for clients that age out
		const clientsTooOldForBabyNetBool = await ctx.db.query.clients.findMany({
			where: and(
				eq(clients.babyNet, true),
				lt(clients.dob, ageOutDate),
				eq(clients.status, true),
			),
			columns: { id: true },
		});

		const changedClientIds = clientsTooOldForBabyNetBool.map((c) => c.id);
		setAuditDetail(ctx, {
			ageOutDate,
			clientIds: changedClientIds,
			count: changedClientIds.length,
		});

		if (clientsTooOldForBabyNetBool.length === 0) {
			return { count: 0 };
		}

		ctx.logger.info(
			{
				clientIds: clientsTooOldForBabyNetBool.map((c) => c.id),
				triggeredBy: ctx.session.user.email,
			},
			"Auto-disabling BabyNet for aged-out clients",
		);

		await ctx.db
			.update(clients)
			.set({ babyNet: false })
			.where(
				inArray(
					clients.id,
					clientsTooOldForBabyNetBool.map((c) => c.id),
				),
			);

		return { count: clientsTooOldForBabyNetBool.length };
	}),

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

	getNotesOnlyClients: permissionProcedure("clients:merge").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getNotesOnlyClients", async () => {
				const notesOnlyClients = await ctx.db.query.clients.findMany({
					where: and(isNotesOnly, eq(clients.status, true)),
					orderBy: asc(clients.addedDate),
				});

				return notesOnlyClients;
			});
		},
	),

	getMergeSuggestionsForClient: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const targetIsNotesOnly = isNotesOnlyClientId(input.clientId);

			const [targetClient, candidates] = await Promise.all([
				ctx.db.query.clients.findFirst({
					where: eq(clients.id, input.clientId),
				}),
				ctx.db.query.clients.findMany({
					where: and(
						eq(clients.status, true),
						targetIsNotesOnly ? not(isNotesOnly) : isNotesOnly,
					),
				}),
			]);

			if (!targetClient) {
				return { suggestedRealClients: [], suggestedNotesOnlyClients: [] };
			}

			if (targetIsNotesOnly) {
				const notesOnlyName = targetClient.fullName.toLowerCase();
				const suggestedRealClients = preferExactMatches(
					candidates
						.map((real) => ({
							...real,
							...matchNotesOnlyToReal(notesOnlyName, real),
						}))
						.filter((c) => c.isMatch),
				)
					.sort((a, b) => a.distance - b.distance)
					.slice(0, 5);
				return { suggestedRealClients, suggestedNotesOnlyClients: [] };
			}

			const suggestedNotesOnlyClients = preferExactMatches(
				candidates
					.map((notesOnly) => ({
						...notesOnly,
						...matchNotesOnlyToReal(
							notesOnly.fullName.toLowerCase(),
							targetClient,
						),
					}))
					.filter((c) => c.isMatch),
			);
			return {
				suggestedRealClients: [],
				suggestedNotesOnlyClients: suggestedNotesOnlyClients,
			};
		}),

	getMergeSuggestions: permissionProcedure("clients:merge").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getMergeSuggestions", async () => {
				const allClients = await ctx.db.query.clients.findMany({
					where: eq(clients.status, true),
				});

				const notesOnlyClients = allClients.filter((c) =>
					isNotesOnlyClientId(c.id),
				);
				const realClients = allClients.filter(
					(c) => !isNotesOnlyClientId(c.id),
				);

				const suggestions: {
					notesOnlyClient: typeof clients.$inferSelect;
					suggestedRealClients: (typeof clients.$inferSelect & {
						distance: number;
					})[];
				}[] = [];

				for (const notesOnly of notesOnlyClients) {
					const notesOnlyName = notesOnly.fullName.toLowerCase();

					const matchingRealClients = preferExactMatches(
						realClients
							.map((real) => ({
								...real,
								...matchNotesOnlyToReal(notesOnlyName, real),
							}))
							.filter((c) => c.isMatch),
					)
						.sort((a, b) => a.distance - b.distance)
						.slice(0, 5);

					if (matchingRealClients.length > 0) {
						suggestions.push({
							notesOnlyClient: notesOnly,
							suggestedRealClients: matchingRealClients,
						});
					}
				}

				return suggestions;
			});
		},
	),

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

	getDuplicateNames: permissionProcedure("issues:duplicate-names").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getDuplicateNames", () =>
				getDuplicateNamesList(ctx.db),
			);
		},
	),

	ignoreDuplicateNamePair: permissionProcedure("issues:duplicate-names")
		.input(z.object({ clientIdA: z.number(), clientIdB: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const idA = Math.min(input.clientIdA, input.clientIdB);
			const idB = Math.max(input.clientIdA, input.clientIdB);

			await ctx.db
				.insert(duplicateNameIgnore)
				.values({ clientIdA: idA, clientIdB: idB })
				.onDuplicateKeyUpdate({ set: { clientIdA: idA } });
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

	claimOutreach: permissionProcedure(["clients:referral:claim"])
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
			}

			const currentData = client.referralData ?? {};
			const isClaimed = currentData.outreachClaimedBy === ctx.session.user.name;

			if (!isClaimed && currentData.needsReachOut === "review") {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Client is marked for review and can no longer be claimed",
				});
			}

			ctx.logger.info(
				{
					clientId: input.clientId,
					claiming: !isClaimed,
					by: ctx.session.user.email,
				},
				"Setting outreach claim",
			);

			setAuditDetail(ctx, { claiming: !isClaimed });

			await ctx.db
				.update(clients)
				.set({
					referralData: {
						...currentData,
						outreachClaimedBy: isClaimed
							? undefined
							: (ctx.session.user.name ?? undefined),
					},
				})
				.where(eq(clients.id, input.clientId));
		}),

	logOutreachAttempt: protectedProcedure
		.input(z.object({ clientId: z.number(), notes: z.string().optional() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
			}

			assertPermissionOrBabyNetLimited(
				ctx.session.user,
				"clients:referral:fillout",
				client,
			);

			const currentData = client.referralData ?? {};
			const attempts = currentData.outreachAttempts ?? [];

			if (currentData.needsReachOut !== "reach_out") {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Client is not currently marked as needing outreach",
				});
			}

			if (attempts.length >= 3) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Outreach attempts are already exhausted for this client",
				});
			}

			const newAttempts = [
				...attempts,
				{
					attemptedAt: new Date().toISOString(),
					attemptedBy: ctx.session.user.name ?? undefined,
					notes: input.notes,
				},
			];

			ctx.logger.info(
				{
					clientId: input.clientId,
					attemptNumber: newAttempts.length,
					by: ctx.session.user.email,
				},
				"Logged outreach attempt",
			);

			await ctx.db
				.update(clients)
				.set({
					referralData: {
						...currentData,
						outreachAttempts: newAttempts,
					},
				})
				.where(eq(clients.id, input.clientId));

			if (newAttempts.length >= 3) {
				await invalidateCache(ctx, CACHE_KEY_DROP_LIST);
			}
		}),

	appendOutreachToNotes: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
			}

			assertPermissionOrBabyNetLimited(
				ctx.session.user,
				"clients:referral:fillout",
				client,
			);

			const attempts = client.referralData?.outreachAttempts ?? [];
			const lines = attempts.map((attempt, i) => {
				const date = formatInBusinessTime(
					attempt.attemptedAt,
					"MMM d, yyyy h:mm a",
				);
				const by = attempt.attemptedBy ? ` - ${attempt.attemptedBy}` : "";
				const detail = attempt.notes ? `: ${attempt.notes}` : "";
				return `Outreach attempt ${i + 1}: ${date}${by}${detail}`;
			});

			const existingNote = await ctx.db.query.notes.findFirst({
				where: eq(notes.clientId, input.clientId),
			});
			const existingContent = (existingNote?.content as JSONContent | null) ?? {
				type: "doc",
				content: [],
			};

			const merged = appendMissingLines(existingContent, lines);
			if (!merged) {
				setAuditDetail(ctx, { added: false, attemptCount: lines.length });
				return { added: false };
			}

			await saveNoteInternal(ctx, {
				clientId: input.clientId,
				contentJson: merged,
			});
			const appendedLines = (merged.content ?? [])
				.slice(existingContent.content?.length ?? 0)
				.map(extractTextFromContent);
			setAuditDetail(ctx, {
				added: true,
				count: appendedLines.length,
				lines: appendedLines,
			});
			return { added: true };
		}),

	logPrivatePayOutreachAttempt: permissionProcedure("issues:private-pay")
		.input(z.object({ clientId: z.number(), notes: z.string().optional() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
			}

			const currentData = client.referralData ?? {};
			const attempts = currentData.privatePayOutreachAttempts ?? [];
			const newAttempts = [
				...attempts,
				{
					attemptedAt: new Date().toISOString(),
					attemptedBy: ctx.session.user.name ?? undefined,
					notes: input.notes,
				},
			];

			ctx.logger.info(
				{
					clientId: input.clientId,
					attemptNumber: newAttempts.length,
					by: ctx.session.user.email,
				},
				"Logged private pay outreach attempt",
			);

			await ctx.db
				.update(clients)
				.set({
					referralData: {
						...currentData,
						privatePayOutreachAttempts: newAttempts,
					},
				})
				.where(eq(clients.id, input.clientId));

			await invalidateCache(ctx, CACHE_KEY_POSSIBLE_PRIVATE_PAY);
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

	// Approving queues the notice for the appointment sync to send; denying
	// keeps the row so the client is never queued again.
	decideSpecialAccommodations: permissionProcedure(
		"issues:special-accommodations",
	)
		.input(
			z.object({
				clientId: z.number(),
				decision: z.enum(["approved", "denied"]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await ctx.db
				.update(specialAccommodationsNotices)
				.set({ status: input.decision })
				.where(
					and(
						eq(specialAccommodationsNotices.clientId, input.clientId),
						eq(specialAccommodationsNotices.status, "pending"),
					),
				);
		}),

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

	createNotesOnly: permissionProcedure("clients:notes-only")
		.input(
			z.object({
				firstName: z
					.string({ error: "First name is required" })
					.min(1, "First name is required"),
				lastName: z
					.string({ error: "Last name is required" })
					.min(1, "Last name is required"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating notes only client");

			const id = Math.floor(10000 + Math.random() * 90000); // Random 5 digit number
			await ctx.db.insert(clients).values({
				id: id,
				hash: createHash("md5").update(String(id)).digest("hex"),
				dob: "1970-01-01",
				firstName: input.firstName,
				lastName: input.lastName,
				fullName: `${input.firstName} ${input.lastName}`,
				addedDate: localDateToDateOnly(new Date()),
			});

			const newClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, id),
			});

			if (!newClient) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to create client: could not retrieve new client.",
				});
			}

			setAuditDetail(ctx, {
				...input,
				clientId: id,
				hash: newClient.hash,
				fullName: newClient.fullName,
			});
			return newClient.hash;
		}),

	autismStop: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				autismStop: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.autismStop === false) {
				assertPermission(ctx.session.user, "clients:autismstop:disable");
			}

			ctx.logger.info(input, "Updating autism stop for client");

			await ctx.db
				.update(clients)
				.set({
					autismStop: input.autismStop,
				})
				.where(eq(clients.id, input.clientId));

			const updatedClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!updatedClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with ID ${input.clientId} not found`,
				});
			}

			return updatedClient;
		}),

	update: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				color: z.enum(CLIENT_COLOR_KEYS).optional(),
				schoolDistrict: z.string().optional(),
				latitude: z.string().optional(),
				longitude: z.string().optional(),
				flag: z.string().nullish().optional(),
				highPriority: z.boolean().optional(),
				alreadyDx: z.boolean().optional(),
				pause: z.boolean().optional(),
				babyNet: z.boolean().optional(),
				eiContactId: z.number().nullable().optional(),
				eiRemindersEnabled: z.boolean().optional(),
				interpreterId: z.number().nullable().optional(),
				interpreterRemindersEnabled: z.boolean().optional(),
				driveId: z.string().optional(),
				status: z.boolean().optional(),
				recordsNeeded: z.enum(["Needed", "Not Needed"]).optional(),
				babyNetERNeeded: z.boolean().optional(),
				babyNetERDownloaded: z.boolean().optional(),
				evaluationInProcess: z.boolean().optional(),
				asdAdhd: z.enum(ALLOWED_ASD_ADHD_VALUES).nullable().optional(),
				language: z.string().optional(),
				referralData: referralDataSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const currentClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!currentClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with ID ${input.clientId} not found`,
				});
			}

			if (
				input.status !== undefined &&
				input.status !== currentClient.status &&
				!isNotesOnlyClientId(input.clientId)
			) {
				throw new TRPCError({
					code: "NOT_IMPLEMENTED",
					message:
						"Imported client's status can only be edited at source data.",
				});
			}

			// A babynet-limited holder can make these specific changes without the
			// full permission, but only for a BabyNet client.
			const babyNetLimited =
				isBabyNetInsurance(currentClient) &&
				hasPermission(
					ctx.session.user.permissions,
					"clients:referral:babynet-limited",
				);

			const permissionsToCheck = [
				...(input.color !== undefined && input.color !== currentClient.color
					? (["clients:color"] as const)
					: []),
				...(input.schoolDistrict !== undefined &&
				input.schoolDistrict !== currentClient.schoolDistrict
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.latitude !== undefined &&
				input.latitude !== currentClient.latitude
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.longitude !== undefined &&
				input.longitude !== currentClient.longitude
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.flag !== undefined && input.flag !== currentClient.flag
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.highPriority !== undefined &&
				input.highPriority !== currentClient.highPriority
					? (["clients:priority"] as const)
					: []),
				...(input.alreadyDx !== undefined &&
				input.alreadyDx !== currentClient.alreadyDx
					? (["clients:alreadydx"] as const)
					: []),
				...(input.pause !== undefined && input.pause !== currentClient.pause
					? (["clients:pause"] as const)
					: []),
				...(input.babyNet !== undefined &&
				input.babyNet !== currentClient.babyNet
					? (["clients:babynet"] as const)
					: []),
				...((input.eiContactId !== undefined &&
					input.eiContactId !== currentClient.eiContactId) ||
				(input.eiRemindersEnabled !== undefined &&
					input.eiRemindersEnabled !== currentClient.eiRemindersEnabled) ||
				(input.interpreterId !== undefined &&
					input.interpreterId !== currentClient.interpreterId) ||
				(input.interpreterRemindersEnabled !== undefined &&
					input.interpreterRemindersEnabled !==
						currentClient.interpreterRemindersEnabled)
					? (["clients:ei-reminders"] as const)
					: []),
				...(input.driveId !== undefined &&
				input.driveId !== currentClient.driveId
					? (["clients:drive"] as const)
					: []),
				...(input.status !== undefined && input.status !== currentClient.status
					? (["clients:notes-only"] as const)
					: []),
				...((input.recordsNeeded !== undefined &&
					input.recordsNeeded !== currentClient.recordsNeeded) ||
				(input.babyNetERNeeded !== undefined &&
					input.babyNetERNeeded !== currentClient.babyNetERNeeded)
					? (["clients:records:needed"] as const)
					: []),
				...(input.babyNetERDownloaded !== undefined &&
				input.babyNetERDownloaded !== currentClient.babyNetERDownloaded
					? (["clients:records:babynet"] as const)
					: []),
				...(input.evaluationInProcess !== undefined &&
				input.evaluationInProcess !== currentClient.evaluationInProcess
					? (["clients:records:evaluation"] as const)
					: []),
				...(input.asdAdhd !== undefined &&
				input.asdAdhd !== currentClient.asdAdhd &&
				!babyNetLimited
					? (["clients:asdadhd"] as const)
					: []),
				...(input.language !== undefined &&
				input.language !== currentClient.language
					? (["clients:language"] as const)
					: []),
				...(input.referralData !== undefined &&
				JSON.stringify(input.referralData) !==
					JSON.stringify(currentClient.referralData)
					? (() => {
							const current = currentClient.referralData ?? {};
							const updates = input.referralData;

							// Check if reach_out status is being changed
							const reachOutChanged =
								updates.needsReachOut !== current.needsReachOut &&
								(updates.needsReachOut === "reach_out" ||
									(updates.needsReachOut === null &&
										current.needsReachOut === "reach_out"));

							if (reachOutChanged) {
								return babyNetLimited
									? []
									: (["clients:referral:infobox"] as const);
							}

							const reviewChanged =
								updates.needsReachOut !== current.needsReachOut &&
								(updates.needsReachOut === "review" ||
									current.needsReachOut === "review");

							if (reviewChanged && babyNetLimited) {
								return [];
							}

							return ["clients:referral:fillout"] as const;
						})()
					: []),
			];

			if (permissionsToCheck.length > 0) {
				assertPermission(ctx.session.user, permissionsToCheck);
			}

			ctx.logger.info(input, "Updating client");

			const updateData: {
				color?: (typeof CLIENT_COLOR_KEYS)[number];
				schoolDistrict?: string;
				latitude?: string;
				longitude?: string;
				highPriority?: boolean;
				alreadyDx?: boolean;
				pause?: boolean;
				babyNet?: boolean;
				eiContactId?: number | null;
				eiRemindersEnabled?: boolean;
				interpreterId?: number | null;
				interpreterRemindersEnabled?: boolean;
				flag?: string | null;
				driveId?: string | null;
				status?: boolean;
				recordsNeeded?: "Needed" | "Not Needed";
				babyNetERNeeded?: boolean;
				babyNetERDownloaded?: boolean;
				evaluationInProcess?: boolean;
				evaluationInProcessAt?: Date | null;
				asdAdhd?: (typeof ALLOWED_ASD_ADHD_VALUES)[number] | null;
				language?: string | null;
				referralData?: z.infer<typeof referralDataSchema>;
			} = {};
			let unlinkedDriveIdFromClientId: number | undefined;
			const punchSynced: string[] = [];

			if (input.color !== undefined) {
				updateData.color = input.color;
			}
			if (input.schoolDistrict !== undefined) {
				updateData.schoolDistrict = input.schoolDistrict;
			}
			if (input.latitude !== undefined) {
				updateData.latitude = input.latitude;
			}
			if (input.longitude !== undefined) {
				updateData.longitude = input.longitude;
			}
			if (input.flag !== undefined) {
				updateData.flag = input.flag;
			}
			if (input.highPriority !== undefined) {
				updateData.highPriority = input.highPriority;
			}
			if (input.alreadyDx !== undefined) {
				updateData.alreadyDx = input.alreadyDx;
			}
			if (input.pause !== undefined) {
				updateData.pause = input.pause;
			}
			if (input.babyNet !== undefined) {
				updateData.babyNet = input.babyNet;
			}
			if (input.eiContactId !== undefined) {
				updateData.eiContactId = input.eiContactId;
			}
			if (input.eiRemindersEnabled !== undefined) {
				updateData.eiRemindersEnabled = input.eiRemindersEnabled;
			}
			if (input.interpreterId !== undefined) {
				updateData.interpreterId = input.interpreterId;
			}
			if (input.interpreterRemindersEnabled !== undefined) {
				updateData.interpreterRemindersEnabled =
					input.interpreterRemindersEnabled;
			}
			if (input.driveId !== undefined) {
				const existingClient = await ctx.db.query.clients.findFirst({
					where: and(
						eq(clients.driveId, input.driveId),
						not(eq(clients.driveId, "N/A")),
						not(eq(clients.id, input.clientId)),
					),
				});

				// An archived notes-only client has no use for its folder, so
				// another client can take it over.
				const canTakeOver =
					existingClient &&
					isNotesOnlyClientId(existingClient.id) &&
					!existingClient.status;

				if (existingClient && !canTakeOver) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: `A client already has this folder linked: ${existingClient.fullName} (ID: ${existingClient.id})`,
					});
				}
				if (existingClient) {
					await ctx.db
						.update(clients)
						.set({ driveId: null })
						.where(eq(clients.id, existingClient.id));
					unlinkedDriveIdFromClientId = existingClient.id;
				}
				updateData.driveId = input.driveId;
			}
			if (input.status !== undefined) {
				updateData.status = input.status;
			}
			if (input.recordsNeeded !== undefined) {
				updateData.recordsNeeded = input.recordsNeeded;
			}
			if (input.babyNetERNeeded !== undefined) {
				updateData.babyNetERNeeded = input.babyNetERNeeded;
			}
			if (input.babyNetERDownloaded !== undefined) {
				updateData.babyNetERDownloaded = input.babyNetERDownloaded;
			}
			if (input.evaluationInProcess !== undefined) {
				updateData.evaluationInProcess = input.evaluationInProcess;
				// Stamp when the box was checked; clear it when unchecked.
				if (input.evaluationInProcess !== currentClient.evaluationInProcess) {
					updateData.evaluationInProcessAt = input.evaluationInProcess
						? new Date()
						: null;
				}
			}
			if (input.asdAdhd !== undefined) {
				updateData.asdAdhd = input.asdAdhd;

				if (
					ctx.session.user.accessToken &&
					ctx.session.user.refreshToken &&
					!isNotesOnlyClientId(input.clientId)
				) {
					try {
						await updatePunchData(ctx.session, input.clientId.toString(), {
							asdAdhd: input.asdAdhd ?? "",
						});
						punchSynced.push("asdAdhd");
					} catch (e) {
						ctx.logger.error(
							e,
							`Failed to update punchlist for client ${input.clientId}. This is normal if they are not on the punchlist.`,
						);
					}
				}
			}
			if (input.language !== undefined) {
				updateData.language = input.language;

				if (
					ctx.session.user.accessToken &&
					ctx.session.user.refreshToken &&
					!isNotesOnlyClientId(input.clientId)
				) {
					try {
						await updatePunchData(ctx.session, input.clientId.toString(), {
							language: input.language ?? undefined,
						});
						punchSynced.push("language");
					} catch (e) {
						ctx.logger.error(
							e,
							`Failed to update punchlist for client ${input.clientId}. This is normal if they are not on the punchlist.`,
						);
					}
				}
			}
			if (input.referralData !== undefined) {
				updateData.referralData = input.referralData;
			}

			const before: Record<string, unknown> = {};
			const after: Record<string, unknown> = {};
			for (const key of Object.keys(updateData)) {
				before[key] = currentClient[key as keyof typeof currentClient];
				after[key] = updateData[key as keyof typeof updateData];
			}
			const extras: Record<string, unknown> = {};
			if (unlinkedDriveIdFromClientId !== undefined) {
				extras.unlinkedDriveIdFromClientId = unlinkedDriveIdFromClientId;
			}
			if (punchSynced.length > 0) extras.punchSynced = punchSynced;
			const changes = diffValues(before, after);
			setAuditDetail(
				ctx,
				Object.keys(extras).length > 0
					? { ...(changes as Record<string, unknown> | undefined), ...extras }
					: changes,
			);

			await ctx.db
				.update(clients)
				.set(updateData)
				.where(eq(clients.id, input.clientId));

			if (
				input.schoolDistrict !== undefined &&
				input.schoolDistrict !== currentClient.schoolDistrict
			) {
				void pyFetch(`/rematch/client/${input.clientId}`, {
					method: "POST",
					session: ctx.headers,
				}).catch((err) =>
					ctx.logger.error(err, "Failed to trigger client rematch"),
				);
			}

			if (input.recordsNeeded === "Needed") {
				await ensurePendingExternalRecordRequest(ctx, input.clientId);
			}

			if (input.evaluationInProcess && !currentClient.evaluationInProcess) {
				const existingNote = await ctx.db.query.notes.findFirst({
					where: eq(notes.clientId, input.clientId),
				});
				const merged = insertLineIntoNotes(
					(existingNote?.content as JSONContent | null) ?? {
						type: "doc",
						content: [],
					},
					`School evaluation in process (checked ${formatInBusinessTime(new Date(), "M/d/yy")} by ${ctx.session.user.name ?? "unknown"}), check back later.`,
				);
				if (merged) {
					await saveNoteInternal(ctx, {
						clientId: input.clientId,
						contentJson: merged,
					});
				}
			}

			const updatedClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!updatedClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with ID ${input.clientId} not found`,
				});
			}

			return updatedClient;
		}),

	linkRelated: permissionProcedure("clients:related")
		.input(
			z.object({
				idA: z.number(),
				idB: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.idA === input.idB)
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "A client cannot be related to themselves",
				});

			ctx.logger.info(
				{ ...input, linkedBy: ctx.session.user.email },
				"Linking related clients",
			);

			return await ctx.db.transaction(async (tx) => {
				await tx
					.insert(clientRelated)
					.values([
						{ clientId: input.idA, relatedClientId: input.idB },
						{ clientId: input.idB, relatedClientId: input.idA },
					])
					.onDuplicateKeyUpdate({ set: { clientId: input.idA } });
			});
		}),

	unlinkRelated: permissionProcedure("clients:related")
		.input(
			z.object({
				idA: z.number(),
				idB: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.idA === input.idB)
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "A client cannot be related to themselves",
				});

			ctx.logger.info(
				{ ...input, unlinkedBy: ctx.session.user.email },
				"Unlinking related clients",
			);

			return await ctx.db.transaction(async (tx) => {
				await tx
					.delete(clientRelated)
					.where(
						or(
							and(
								eq(clientRelated.clientId, input.idA),
								eq(clientRelated.relatedClientId, input.idB),
							),
							and(
								eq(clientRelated.clientId, input.idB),
								eq(clientRelated.relatedClientId, input.idA),
							),
						),
					);
			});
		}),

	getSuggestedRelatedByPhone: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const target = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { phoneNumber: true },
			});

			if (!target?.phoneNumber) return [];

			const [matches, existingRelations] = await Promise.all([
				ctx.db.query.clients.findMany({
					where: and(
						eq(clients.phoneNumber, target.phoneNumber),
						ne(clients.id, input.clientId),
					),
					columns: { id: true, fullName: true, hash: true },
				}),
				ctx.db.query.clientRelated.findMany({
					where: eq(clientRelated.clientId, input.clientId),
					columns: { relatedClientId: true },
				}),
			]);

			const linkedIds = new Set(
				existingRelations.map((r) => r.relatedClientId),
			);
			return matches.filter((c) => !linkedIds.has(c.id));
		}),

	search: protectedProcedure
		.input(
			z.object({
				evaluatorNpi: z.number().optional(),
				office: z.string().optional(),
				appointmentType: z.enum(["EVAL", "DA", "DAEVAL"]).optional(),
				appointmentDate: z.date().optional(),
				nameSearch: z.string().optional(),
				insuranceFilter: z.array(z.string()).optional(),
				hideBabyNet: z.boolean().optional(),
				status: z.enum(["active", "inactive", "all"]).optional(),
				type: z.enum(["both", "real", "note"]).optional(),
				color: z.enum(CLIENT_COLOR_KEYS).optional(),
				privatePay: z.boolean().optional(),
				autismStop: z.boolean().optional(),
				sort: z
					.enum(["priority", "firstName", "lastName", "paExpiration"])
					.optional(),
				excludeIds: z.array(z.number()).optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const cacheKey = `clients:search:${createHash("sha256")
				.update(
					JSON.stringify({
						...input,
						excludeIds: (input.excludeIds ?? []).toSorted(),
					}),
				)
				.digest("hex")
				.slice(0, 16)}`;

			return fetchWithCache(
				ctx,
				cacheKey,
				async () => {
					const {
						evaluatorNpi,
						office,
						// Future implementation
						// appointmentType,
						// appointmentDate,
						nameSearch,
						insuranceFilter,
						hideBabyNet,
						status,
						type,
						color,
						privatePay,
						autismStop,
						sort,
						excludeIds,
					} = input;

					const effectiveStatus = status ?? "active";
					const effectiveType = type ?? "both";

					const effectiveSort = sort ?? "priority";

					const conditions = [];

					// When set, the name search matched by word substring; index
					// points at that condition so a second pass can swap in a
					// looser fuzzy prefilter for typo tolerance.
					let strictNameCondIndex: number | undefined;
					let fuzzyNameWords: string[] | undefined;

					if (excludeIds && excludeIds.length > 0) {
						conditions.push(not(inArray(clients.id, excludeIds)));
					}

					if (nameSearch) {
						const trimmedSearch = nameSearch.trim();

						// Try to parse as date first (MM/DD/YYYY, MM/DD/YY, MM-DD-YYYY, etc.)
						const dateRegex =
							/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$|^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/;
						const match = trimmedSearch.match(dateRegex);

						let dateStr: string | undefined;

						if (match) {
							const [_, m1, d1, y1, y2, m2, d2] = match;
							const month = m1 ?? m2;
							const day = d1 ?? d2;
							let year = y1 ?? y2;

							if (month && day && year) {
								if (year.length === 2) {
									const currentYear = new Date().getFullYear() % 100;
									year =
										(parseInt(year, 10) > currentYear ? "19" : "20") + year;
								}
								dateStr = `${year}-${month.padStart(2, "0")}-${day.padStart(
									2,
									"0",
								)}`;
								// Basic validation to ensure it's a real date
								const date = new Date(dateStr);
								if (Number.isNaN(date.getTime())) {
									dateStr = undefined;
								}
							}
						}

						if (dateStr) {
							conditions.push(sql`${clients.dob} = ${dateStr}`);
						} else {
							const idCondition = buildClientIdPrefixCondition(trimmedSearch);
							if (idCondition) {
								// Pure digits: match as ID prefix OR phone fragment
								conditions.push(
									or(
										idCondition,
										sql`REGEXP_REPLACE(${clients.phoneNumber}, '[^0-9]', '') LIKE ${`%${trimmedSearch}%`}`,
									),
								);
							} else if (trimmedSearch.length >= 3) {
								const hasLetters = /[a-zA-Z]/.test(trimmedSearch);
								const digitsOnly = trimmedSearch.replace(/\D/g, "");

								if (!hasLetters && digitsOnly.length >= 3) {
									// Digits with separators (e.g. "555-1234"): phone search
									conditions.push(
										sql`REGEXP_REPLACE(${clients.phoneNumber}, '[^0-9]', '') LIKE ${`%${digitsOnly}%`}`,
									);
								} else {
									const nameCondition =
										buildClientNameWordsCondition(trimmedSearch);
									if (nameCondition) {
										strictNameCondIndex = conditions.length;
										fuzzyNameWords = nameSearchWords(trimmedSearch);
										conditions.push(nameCondition);
									}
								}
							}
						}
					}

					const allOffices = await ctx.db.query.offices.findMany({
						where: (o, { eq }) => eq(o.archived, false),
					});

					// When filtering by closest office we only restrict to geocoded
					// clients in SQL here; the office match itself is done in JS
					// below, rather than a SQL CASE that inlines one correlated
					// drive-time subquery per office pair per row.
					const officeFilterActive = Boolean(office && allOffices.length > 0);
					if (officeFilterActive) {
						conditions.push(
							and(
								not(isNull(clients.latitude)),
								not(isNull(clients.longitude)),
							),
						);
					}

					if (effectiveStatus === "active") {
						conditions.push(eq(clients.status, true));
					} else if (effectiveStatus === "inactive") {
						conditions.push(eq(clients.status, false));
					}

					if (effectiveType === "real") {
						conditions.push(not(isNotesOnly));
					} else if (effectiveType === "note") {
						conditions.push(isNotesOnly);
					} else {
						// Archived (inactive) notes-only clients stay hidden unless the
						// user explicitly filters for Notes Only, regardless of status filter.
						conditions.push(or(not(isNotesOnly), eq(clients.status, true)));
					}

					if (hideBabyNet) {
						conditions.push(
							and(
								not(like(clients.primaryInsurance, "%BabyNet%")),
								or(
									sql`JSON_SEARCH(${clients.secondaryInsurance}, 'one', '%BabyNet%') IS NULL`,
									isNull(clients.secondaryInsurance),
								),
								not(eq(clients.babyNet, true)),
							),
						);
					}

					if (evaluatorNpi) {
						const clientIdsQuery = ctx.db
							.select({ id: clientsEvaluators.clientId })
							.from(clientsEvaluators)
							.where(eq(clientsEvaluators.evaluatorNpi, evaluatorNpi));

						conditions.push(inArray(clients.id, clientIdsQuery));
					}

					if (privatePay) {
						conditions.push(eq(clients.privatePay, true));
					}

					if (autismStop) {
						conditions.push(eq(clients.autismStop, true));
					}

					if (insuranceFilter && insuranceFilter.length > 0) {
						// Each short name matches itself plus its aliases.
						const aliasNames = (
							await Promise.all(
								insuranceFilter.map((v) =>
									resolveInsuranceAliasNames(ctx.db, v),
								),
							)
						).flat();
						conditions.push(
							or(
								inArray(clients.primaryInsurance, aliasNames),
								secondaryInsuranceIncludes(aliasNames),
								// Clients flagged BabyNet count as BabyNet even when no insurance field says so.
								insuranceFilter.some((v) => v.toLowerCase() === "babynet")
									? eq(clients.babyNet, true)
									: undefined,
							),
						);
					}

					let { sortReasonSQL, orderBySQL } = getPriorityInfo();

					if (effectiveSort === "priority") {
					} else if (effectiveSort === "firstName") {
						orderBySQL = [sql`${clients.firstName}`];
					} else if (effectiveSort === "lastName") {
						orderBySQL = [sql`${clients.lastName}`];
					} else if (effectiveSort === "paExpiration") {
						orderBySQL = [
							sql`CASE
            WHEN ${clients.precertExpires} IS NULL THEN 3
            WHEN ${clients.precertExpires} < NOW() THEN 2
            ELSE 1
        END`,
							sql`${clients.precertExpires}`,
						];
						sortReasonSQL = sql<string>`CASE
          WHEN ${clients.precertExpires} IS NULL THEN 'No PA'
          WHEN ${clients.precertExpires} < NOW() THEN 'Expired PA'
          ELSE 'Expiration date'
        END`.as("sortReason");
					}

					const selectedOffice =
						officeFilterActive && office
							? (allOffices.find((o) => o.key === office) ?? null)
							: null;

					// Closest-office filter: pull the candidate set (every filter
					// except the office and color), rank offices per client in JS,
					// then derive the color counts and apply the color filter in
					// memory so the counts still reflect the office filter.
					if (officeFilterActive) {
						if (!selectedOffice) return { clients: [], colorCounts: [] };

						const preColorRows = await ctx.db
							.select({
								...getTableColumns(clients),
								sortReason: sortReasonSQL,
							})
							.from(clients)
							.where(and(...conditions))
							.orderBy(...orderBySQL);

						const candidateIds = preColorRows.map((row) => row.id);
						const driveTimeRows = candidateIds.length
							? await ctx.db
									.select({
										clientId: officeDriveTimes.clientId,
										officeKey: officeDriveTimes.officeKey,
										distanceMiles: officeDriveTimes.distanceMiles,
									})
									.from(officeDriveTimes)
									.where(inArray(officeDriveTimes.clientId, candidateIds))
							: [];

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

						const finalRows: Array<
							(typeof preColorRows)[number] & { distanceToOffice: number }
						> = [];
						const countMap = new Map<
							(typeof preColorRows)[number]["color"],
							number
						>();
						for (const row of preColorRows) {
							if (!row.latitude || !row.longitude) continue;
							const lat = parseFloat(row.latitude);
							const lon = parseFloat(row.longitude);
							const driveMiles = driveMilesByClientId.get(row.id);
							if (
								getClosestOfficeKey(lat, lon, allOffices, driveMiles) !==
								selectedOffice.key
							) {
								continue;
							}
							countMap.set(row.color, (countMap.get(row.color) ?? 0) + 1);
							if (color && row.color !== color) continue;
							finalRows.push({
								...row,
								distanceToOffice: getOfficeDistanceMiles(
									lat,
									lon,
									selectedOffice,
									driveMiles?.get(selectedOffice.key),
								),
							});
						}

						return {
							clients: finalRows,
							colorCounts: [...countMap].map(([c, count]) => ({
								color: c,
								count,
							})),
						};
					}

					const countByColor = await ctx.db
						.select({
							color: clients.color,
							count: sql<number>`COUNT(*)`.as("count"),
						})
						.from(clients)
						.where(conditions.length > 0 ? and(...conditions) : undefined)
						.groupBy(clients.color);

					if (color) {
						conditions.push(eq(clients.color, color));
					}

					const filteredAndSortedClients = await ctx.db
						.select({
							...getTableColumns(clients),
							sortReason: sortReasonSQL,
							distanceToOffice: sql<null>`NULL`.as("distanceToOffice"),
						})
						.from(clients)
						.where(and(conditions.length > 0 ? and(...conditions) : undefined))
						.orderBy(...orderBySQL);

					// Typo-tolerant pass: pull clients whose name is within one edit
					// of the search words, drop the ones already matched exactly,
					// verify the rest in JS, and append them below the exact
					// matches so a misspelling still surfaces the client, ranked
					// lower. lazy: color counts stay exact-match only.
					let resultClients: typeof filteredAndSortedClients =
						filteredAndSortedClients;
					if (fuzzyNameWords && strictNameCondIndex !== undefined) {
						const exactIds = new Set(resultClients.map((c) => c.id));
						const fuzzyConditions = conditions.map((c, i) =>
							i === strictNameCondIndex
								? buildFuzzyNameWordsCondition(fuzzyNameWords)
								: c,
						);
						const fuzzyCandidates = await ctx.db
							.select({
								...getTableColumns(clients),
								sortReason: sortReasonSQL,
								distanceToOffice: sql<null>`NULL`.as("distanceToOffice"),
							})
							.from(clients)
							.where(and(...fuzzyConditions))
							.orderBy(...orderBySQL)
							.limit(100);
						const fuzzyMatches = fuzzyCandidates.filter(
							(row) =>
								!exactIds.has(row.id) &&
								fuzzyNameRowMatches(fuzzyNameWords, row.fullName),
						);
						resultClients = [...resultClients, ...fuzzyMatches];
					}

					return {
						clients: resultClients,
						colorCounts: countByColor,
					};
				},
				60,
			);
		}),

	replaceNotes: permissionProcedure("clients:merge")
		.input(
			z.object({
				clientId: z.number(),
				fakeClientId: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Merging notes only client");

			const { clientId, fakeClientId } = input;

			const [realClientNote] = await ctx.db
				.select()
				.from(notes)
				.where(eq(notes.clientId, clientId))
				.limit(1);

			const [fakeClientNote] = await ctx.db
				.select()
				.from(notes)
				.where(eq(notes.clientId, fakeClientId))
				.limit(1);

			const [realClient] = await ctx.db
				.select()
				.from(clients)
				.where(eq(clients.id, clientId))
				.limit(1);

			const [fakeClient] = await ctx.db
				.select()
				.from(clients)
				.where(eq(clients.id, fakeClientId))
				.limit(1);

			if (!fakeClientNote || !realClient || !fakeClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Client data does not exist for merge operation.",
				});
			}

			const fakeContent = fakeClientNote.content as JSONContent;
			const fakeTitle = fakeClientNote.title;

			const fakeHasContent =
				fakeContent?.content &&
				Array.isArray(fakeContent.content) &&
				fakeContent.content.length > 0;

			if (!fakeHasContent && !fakeTitle) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						'"Notes Only" client is empty. It must have content or a title to merge.',
				});
			}

			let mergedTitle: string | null;

			if (realClientNote?.title && fakeTitle) {
				mergedTitle = `${realClientNote.title} | ${fakeTitle}`;
			} else if (realClientNote?.title) {
				mergedTitle = realClientNote.title;
			} else if (fakeTitle) {
				mergedTitle = fakeTitle;
			} else {
				mergedTitle = null;
			}

			let mergedContent: JSONContent;
			// Default covers both "kept real" branches below.
			let mergeMode = "kept real";
			let fakeDriveIdMoved = false;

			if (realClientNote) {
				// Real note exists. Check if we need to merge content.
				const realContent = realClientNote.content as JSONContent;

				if (!realContent?.content || !Array.isArray(realContent.content)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message:
							"Imported client note content is not in the expected Tiptap format.",
					});
				}

				const realHasContent = realContent.content.length > 0;

				if (realHasContent && fakeHasContent) {
					mergeMode = "concatenated";
					// Both have content. Merge content with a separator.
					const separator = { type: "paragraph" }; // Using an empty paragraph as separator

					mergedContent = {
						type: "doc",
						content: [
							...(realContent.content || []),
							separator,
							...(fakeContent.content || []),
						],
					};
				} else if (realHasContent) {
					// Only real note has content (fake note has only title, or is empty content). Keep real content.
					mergedContent = realContent;
				} else if (fakeHasContent) {
					mergeMode = "used fake";
					// SOnly fake note has content (real note has only title, or is empty content). Use fake content.
					mergedContent = fakeContent;
				} else {
					// Neither has content (e.g., both have only titles). Keep real content structure, even though empty.
					mergedContent = realContent;
				}

				// Update the existing note.
				await ctx.db
					.update(notes)
					.set({
						content: mergedContent,
						updatedAt: new Date(),
						title: mergedTitle,
					})
					.where(eq(notes.clientId, clientId));
			} else {
				mergeMode = "created";
				// Real note does not exist. Create a new one.
				mergedContent = fakeHasContent
					? fakeContent
					: { type: "doc", content: [] };

				// Insert a new note entry for the real client.
				await ctx.db.insert(notes).values({
					clientId: clientId,
					content: mergedContent,
					title: mergedTitle,
				});
			}

			await ctx.db
				.update(clients)
				.set({ status: false })
				.where(eq(clients.id, fakeClientId));

			if (fakeClient.recordsNeeded) {
				await ctx.db
					.update(clients)
					.set({ recordsNeeded: fakeClient.recordsNeeded })
					.where(eq(clients.id, clientId));

				if (fakeClient.recordsNeeded === "Needed") {
					await ensurePendingExternalRecordRequest(ctx, clientId);
				}
			}

			if (fakeClient.asdAdhd) {
				await ctx.db
					.update(clients)
					.set({ asdAdhd: fakeClient.asdAdhd })
					.where(eq(clients.id, clientId));
			}

			if (fakeClient.referralData?.notes) {
				const realNotes = (realClient.referralData?.notes ?? "").trim();
				const fakeNotes = fakeClient.referralData.notes.trim();
				const mergedNotes = realNotes
					? `${realNotes} | ${fakeNotes}`
					: fakeNotes;
				await ctx.db
					.update(clients)
					.set({
						referralData: { ...realClient.referralData, notes: mergedNotes },
					})
					.where(eq(clients.id, clientId));
			}

			if (fakeClient.language) {
				await ctx.db
					.update(clients)
					.set({ language: fakeClient.language })
					.where(eq(clients.id, clientId));
			}

			if (
				fakeClient.driveId &&
				fakeClient.driveId !== "N/A" &&
				(!realClient.driveId || realClient.driveId === "N/A")
			) {
				await ctx.db
					.update(clients)
					.set({ driveId: fakeClient.driveId })
					.where(eq(clients.id, clientId));

				// The folder now belongs to the real client; free it so the unique
				// folder check doesn't block re-linking it later.
				await ctx.db
					.update(clients)
					.set({ driveId: null })
					.where(eq(clients.id, fakeClientId));
				fakeDriveIdMoved = true;

				if (ctx.session.user.accessToken && ctx.session.user.refreshToken) {
					try {
						await renameDriveFolder(
							ctx.session,
							fakeClient.driveId,
							clientId.toString(),
							realClient.fullName,
						);
					} catch (error) {
						ctx.logger.error(
							{ error, folderId: fakeClient.driveId, clientId },
							"Failed to rename drive folder during merge",
						);
					}
				}
			}

			setAuditDetail(ctx, {
				clientId,
				fakeClientId,
				mergedTitle,
				mergeMode,
				fakeClientArchived: true,
				fakeClientDriveIdFreed: fakeDriveIdMoved,
			});

			return {
				success: true,
				message: `Merged ${fakeClient.fullName}'s notes/title into ${realClient.fullName}.`,
			};
		}),

	// TODO: move this?
	getCsvFileInfo: permissionProcedure("clients:download").query(
		async ({ ctx }) => {
			const response = await pyFetch(`/download-info`, {
				session: ctx.headers,
			});

			if (!response.ok) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to fetch file info",
				});
			}

			return response.json() as Promise<Record<string, number | null>>;
		},
	),

	getScriptRunInfo: permissionProcedure("clients:download").query(
		async ({ ctx }) => {
			// Appointment reminders still log to a file on the API host; the
			// questionnaire scripts post their runs to script_run, so their last
			// run time is the latest log line of any run.
			const response = await pyFetch(`/script-run-info`, {
				session: ctx.headers,
			});

			if (!response.ok) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to fetch script run info",
				});
			}

			const fileInfo = (await response.json()) as Record<string, number | null>;

			const runs = await ctx.db
				.select({
					app: scriptRuns.app,
					lastLogAt: sql<Date>`max(${scriptRuns.lastLogAt})`.mapWith(
						scriptRuns.lastLogAt,
					),
				})
				.from(scriptRuns)
				.groupBy(scriptRuns.app);
			const lastRun = (app: string) => {
				const at = runs.find((r) => r.app === app)?.lastLogAt;
				return at ? at.getTime() / 1000 : null;
			};

			const result: Record<string, number | null> = {
				...fileInfo,
				qsend: lastRun("qsend"),
				qreceive: lastRun("qreceive"),
				records_request: lastRun("records-request"),
				piecework: lastRun("piecework"),
			};
			return result;
		},
	),

	downloadCsv: permissionProcedure("clients:download")
		.input(
			z.enum([
				"billing",
				"appointments",
				"demographic",
				"insurance",
				"chart",
				"referral",
				"quo",
			]),
		)
		.mutation(async ({ ctx, input }) => {
			const response = await pyFetch(`/download/${input}`, {
				session: ctx.headers,
			});

			if (!response.ok) {
				console.error(
					`FastAPI error: ${response.status} ${response.statusText}`,
				);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to download CSV from backend",
				});
			}

			return response.text();
		}),

	downloadSelectHealthForm: permissionProcedure("clients:pa-forms")
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { primaryInsurance: true, assessmentData: true },
			});

			let cptCodes: { code: string; units: number }[] = [];

			if (client?.primaryInsurance) {
				const matchedInsurance = await ctx.db
					.select({ additionalAppts: insurances.additionalAppts })
					.from(insurances)
					.leftJoin(
						insuranceAliases,
						eq(insuranceAliases.insuranceId, insurances.id),
					)
					.where(
						or(
							eq(insurances.shortName, client.primaryInsurance),
							eq(insuranceAliases.name, client.primaryInsurance),
						),
					)
					.limit(1);

				const totalMinutes = client.assessmentData?.minutes ?? 0;

				const apptConfig = matchedInsurance[0]?.additionalAppts;

				if (apptConfig?.maxUnitsPerDay && totalMinutes > 0) {
					const appts = calculateAdditionalAppointments(
						totalMinutes,
						apptConfig.maxUnitsPerDay,
						{
							max96130: apptConfig.max96130,
							max96131: apptConfig.max96131,
							max96136: apptConfig.max96136,
							max96137: apptConfig.max96137,
							maxAppt4Units: apptConfig.maxAppt4Units,
						},
					);
					cptCodes = aggregateBillingCodes(appts);
				}
			}

			const response = await pyFetch(`/forms/select-health/${input.clientId}`, {
				method: "POST",
				session: ctx.headers,
				json: { cptCodes },
			});

			if (!response.ok) {
				console.error(
					`FastAPI error: ${response.status} ${response.statusText}`,
				);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to generate Select Health form",
				});
			}

			const buffer = await response.arrayBuffer();
			return Buffer.from(buffer).toString("base64");
		}),

	getInsurancePolicies: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const [policies, client, allInsurances, ignore] = await Promise.all([
				ctx.db.query.clientInsurancePolicies.findMany({
					where: eq(clientInsurancePolicies.clientId, input),
					orderBy: (t, { asc, desc }) => [
						asc(t.policyType),
						desc(t.policyStartDate),
					],
				}),
				ctx.db.query.clients.findFirst({
					where: eq(clients.id, input),
					columns: {
						primaryInsurance: true,
						secondaryInsurance: true,
						medicaidOrganization: true,
						medicaidProviderId: true,
					},
				}),
				ctx.db.query.insurances.findMany({ with: { aliases: true } }),
				ctx.db.query.insuranceMismatchIgnore.findFirst({
					where: eq(insuranceMismatchIgnore.clientId, input),
				}),
			]);

			// The portal Provider ID, then Organization, is resolved through
			// insurance aliases. An unresolved name comes back unchanged, so it also
			// counts as a mismatch.
			const organizationInsurance = getMedicaidInsuranceShortName(
				client ?? { medicaidProviderId: null, medicaidOrganization: null },
				allInsurances,
			);
			const hasOrganizationMismatch =
				!!organizationInsurance &&
				!getInsuranceShortNamesList(
					client?.primaryInsurance ?? null,
					client?.secondaryInsurance ?? null,
					allInsurances,
				).includes(organizationInsurance);
			// An ignored mismatch stays hidden only while the insurance fields are
			// unchanged since it was ignored.
			const isIgnored =
				!!client &&
				!!ignore &&
				ignore.signature === getInsuranceMismatchSignature(client);
			const hasActivePolicy = policies.some((p) =>
				isPolicyActive(p.policyStartDate, p.policyEndDate),
			);

			return {
				policies,
				organizationInsurance,
				// Only flag a mismatch when the client has an active policy to check
				// against; a client with no active coverage has nothing to mismatch.
				organizationMismatch:
					hasOrganizationMismatch && hasActivePolicy && !isIgnored,
			};
		}),

	ignoreInsuranceMismatch: permissionProcedure("issues:insurance-mismatch")
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: {
					medicaidOrganization: true,
					medicaidProviderId: true,
					primaryInsurance: true,
					secondaryInsurance: true,
				},
			});
			if (!client) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Client not found" });
			}

			const signature = getInsuranceMismatchSignature(client);
			await ctx.db
				.insert(insuranceMismatchIgnore)
				.values({ clientId: input.clientId, signature })
				.onDuplicateKeyUpdate({ set: { signature } });
			setAuditDetail(ctx, { clientId: input.clientId, signature, ...client });
		}),

	// The sync covers every client on the punch list, not just the one being
	// viewed, and reads the punch list cache (60s). Running it more often than
	// the cache refreshes only repeats the same work, so views inside the window
	// skip it. Returns whether it ran so callers can skip a refetch.
	syncPunchData: protectedProcedure.mutation(async ({ ctx }) => {
		if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
			setAuditDetail(ctx, { synced: false, reason: "no Google tokens" });
			return { synced: false };
		}
		const updates = await syncPunchDataThrottled(ctx);
		const synced = updates !== null;
		setAuditDetail(
			ctx,
			synced ? { synced, updates } : { synced, reason: "throttled, skipped" },
		);
		return { synced };
	}),
});
