import { createHash } from "node:crypto";
import {
	and,
	eq,
	getTableColumns,
	inArray,
	isNull,
	like,
	not,
	or,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import { fetchWithCache } from "~/lib/cache";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import { CLIENT_COLOR_KEYS } from "~/lib/colors";
import { getClosestOfficeKey, getOfficeDistanceMiles } from "~/lib/utils";
import {
	resolveInsuranceAliasNames,
	secondaryInsuranceIncludes,
} from "~/server/api/filters";
import {
	getPriorityInfo,
	isNotesOnly,
} from "~/server/api/routers/clients/clientHelpers";
import {
	buildClientIdPrefixCondition,
	buildClientNameWordsCondition,
	buildFuzzyNameWordsCondition,
} from "~/server/api/routers/clients/clientNameSearch";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
	clients,
	clientsEvaluators,
	officeDriveTimes,
} from "~/server/db/schema";

// Name and ID search over clients. Merged into `clientRouter` in client.ts, so
// callers still use `api.client.<name>`.
export const clientSearchRouter = createTRPCRouter({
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
});
