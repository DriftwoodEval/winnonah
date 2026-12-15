import { TRPCError } from "@trpc/server";
import {
	and,
	asc,
	count,
	eq,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { Session } from "next-auth";
import { z } from "zod";
import { fetchWithCache } from "~/lib/cache";
import { syncPunchDataThrottled } from "~/lib/integrations/google";
import { getClosestOfficeKey, getInsuranceShortNamesList } from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	asdAdhdFacetCondition,
	facetCondition,
	getClosestOfficeKeyByDriveTime,
	isUnsetText,
	NONE_FILTER_VALUE,
	resolveInsuranceAliasNames,
	secondaryInsuranceIncludes,
	splitNoneValue,
	toCountMap,
} from "~/server/api/filters";
import {
	type Context,
	createTRPCRouter,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clients,
	evaluators,
	officeDriveTimes,
	schedulingClients,
} from "~/server/db/schema";

const schedulingFilterSchema = z.object({
	color: z.array(z.string()).optional(),
	evaluator: z.array(z.string()).optional(),
	date: z.array(z.string()).optional(),
	time: z.array(z.string()).optional(),
	asdAdhd: z.array(z.string()).optional(),
	insuranceNames: z.array(z.string()).optional(),
	code: z.array(z.string()).optional(),
	location: z.array(z.string()).optional(),
	district: z.array(z.string()).optional(),
	paDate: z.array(z.string()).optional(),
});

type SchedulingFilterInput = z.infer<typeof schedulingFilterSchema>;
type SchedulingFilterField = keyof SchedulingFilterInput;

// District's display value mirrors the client-side formatting in
// getScheduledClientDisplayValues: shortName if the district is known,
// otherwise the fullName with the trailing "School District" stripped.
function districtDisplayName(district: {
	shortName: string | null;
	fullName: string;
}) {
	return (
		district.shortName ||
		district.fullName.replace(/ (County )?School District/, "")
	);
}

async function fetchSchedulingRefData(ctx: Context) {
	const [allOffices, allEvaluators, allDistricts, allInsurances] =
		await Promise.all([
			fetchWithCache(ctx, "offices:all", () => ctx.db.query.offices.findMany()),
			fetchWithCache(ctx, "evaluators:all", async () => {
				const evaluatorsWithOffices = await ctx.db.query.evaluators.findMany({
					where: ne(evaluators.archived, true),
					orderBy: (evaluators, { asc }) => [asc(evaluators.providerName)],
					with: {
						offices: { with: { office: true } },
						blockedSchoolDistricts: { with: { schoolDistrict: true } },
						blockedZipCodes: { with: { zipCode: true } },
						insurances: { with: { insurance: true } },
					},
				});

				return evaluatorsWithOffices.map((evaluator) => ({
					...evaluator,
					offices: evaluator.offices.map((link) => link.office),
					blockedDistricts: evaluator.blockedSchoolDistricts.map(
						(link) => link.schoolDistrict,
					),
					blockedZips: evaluator.blockedZipCodes.map((link) => link.zipCode),
					insurances: evaluator.insurances.map((link) => link.insurance),
				}));
			}),
			fetchWithCache(ctx, "school-districts:all", () =>
				ctx.db.query.schoolDistricts.findMany({
					orderBy: (schoolDistricts, { asc, sql }) => [
						sql`CASE WHEN ${schoolDistricts.shortName} IS NOT NULL THEN 0 ELSE 1 END`,
						asc(schoolDistricts.shortName),
						asc(schoolDistricts.fullName),
					],
				}),
			),
			fetchWithCache(ctx, "insurances:all", () =>
				ctx.db.query.insurances.findMany({
					orderBy: (insurances, { asc }) => [asc(insurances.shortName)],
					with: { aliases: true },
				}),
			),
		]);

	return { allOffices, allEvaluators, allDistricts, allInsurances };
}

// The closest office is the fallback location for a scheduling row that has no
// explicit office. The scheduling sheet is one small table fully loaded on
// every request, so rank each client's offices in JS from the cached drive
// times here and emit a plain `id -> key` CASE. Ranking it in SQL instead would
// make every grouped facet query re-run one correlated drive-time subquery per
// office pair per row.
async function computeClosestOfficeKeyCase(
	db: Context["db"],
	allOffices: Awaited<ReturnType<typeof fetchSchedulingRefData>>["allOffices"],
	archived: boolean,
) {
	const rows = await db
		.select({
			id: clients.id,
			latitude: clients.latitude,
			longitude: clients.longitude,
		})
		.from(schedulingClients)
		.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
		.where(eq(schedulingClients.archived, archived));

	const clientIds = rows.map((row) => row.id);
	const driveTimeRows = clientIds.length
		? await db
				.select({
					clientId: officeDriveTimes.clientId,
					officeKey: officeDriveTimes.officeKey,
					distanceMiles: officeDriveTimes.distanceMiles,
				})
				.from(officeDriveTimes)
				.where(inArray(officeDriveTimes.clientId, clientIds))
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

	const activeOffices = allOffices.filter((o) => !o.archived);
	const whenClauses = [];
	for (const row of rows) {
		if (!row.latitude || !row.longitude) continue;
		const key = getClosestOfficeKey(
			parseFloat(row.latitude),
			parseFloat(row.longitude),
			activeOffices,
			driveMilesByClientId.get(row.id),
		);
		if (key) whenClauses.push(sql`WHEN ${row.id} THEN ${key}`);
	}

	if (!whenClauses.length) return sql`NULL`;
	return sql`CASE ${clients.id} ${sql.join(whenClauses, sql` `)} END`;
}

// Builds the WHERE conditions for the derived, per-column filters shown on the
// scheduling sheet. `exclude` omits one field's own condition, used by
// facetCounts so a column's option counts reflect every *other* active filter.
async function buildSchedulingConditions(
	db: Context["db"],
	input: SchedulingFilterInput,
	refData: Awaited<ReturnType<typeof fetchSchedulingRefData>>,
	closestOfficeKeyCase: Awaited<ReturnType<typeof computeClosestOfficeKeyCase>>,
	exclude?: SchedulingFilterField,
) {
	const conditions = [];

	for (const field of ["color", "date", "time", "code"] as const) {
		const selected = input[field];
		if (exclude === field || !selected?.length) continue;
		const col = schedulingClients[field];
		conditions.push(
			facetCondition(selected, (v) => inArray(col, v), isUnsetText(col)),
		);
	}

	if (exclude !== "asdAdhd" && input.asdAdhd?.length) {
		conditions.push(asdAdhdFacetCondition(input.asdAdhd));
	}

	if (exclude !== "paDate" && input.paDate?.length) {
		conditions.push(
			facetCondition(
				input.paDate,
				(values) =>
					or(
						...values.map(
							(v) =>
								sql`DATE_FORMAT(${clients.precertExpires}, '%Y-%m-%d') = ${v}`,
						),
					),
				isNull(clients.precertExpires),
			),
		);
	}

	if (exclude !== "evaluator" && input.evaluator?.length) {
		conditions.push(
			facetCondition(
				input.evaluator,
				(values) => {
					const matchingNpis = refData.allEvaluators
						.filter((e) => values.includes(e.providerName.split(" ")[0] ?? ""))
						.map((e) => e.npi);
					return matchingNpis.length
						? inArray(schedulingClients.evaluator, matchingNpis)
						: undefined;
				},
				isNull(schedulingClients.evaluator),
			),
		);
	}

	if (exclude !== "location" && input.location?.length) {
		const officeKey = sql`COALESCE(${schedulingClients.office}, ${closestOfficeKeyCase})`;
		conditions.push(
			facetCondition(
				input.location,
				(values) => {
					const matchingKeys = refData.allOffices
						.filter((o) => values.includes(o.prettyName))
						.map((o) => o.key);
					return or(
						values.includes("Virtual")
							? eq(schedulingClients.office, "Virtual")
							: undefined,
						matchingKeys.length
							? sql`${officeKey} IN (${sql.join(
									matchingKeys.map((k) => sql`${k}`),
									sql`, `,
								)})`
							: undefined,
					);
				},
				sql`${officeKey} IS NULL`,
			),
		);
	}

	if (exclude !== "district" && input.district?.length) {
		const knownFullNames = refData.allDistricts.map((d) => d.fullName);
		conditions.push(
			facetCondition(
				input.district,
				(wantedDisplayNames) => {
					const matchingFullNames = refData.allDistricts
						.filter((d) => wantedDisplayNames.includes(districtDisplayName(d)))
						.map((d) => d.fullName);
					return or(
						matchingFullNames.length
							? inArray(clients.schoolDistrict, matchingFullNames)
							: undefined,
						// Clients whose schoolDistrict has no matching schoolDistricts row
						// fall back to their own stripped name, mirroring the facet count
						// fallback below.
						sql`(${
							knownFullNames.length
								? sql`${clients.schoolDistrict} NOT IN (${sql.join(
										knownFullNames.map((n) => sql`${n}`),
										sql`, `,
									)})`
								: sql`${clients.schoolDistrict} IS NOT NULL`
						}) AND REGEXP_REPLACE(${clients.schoolDistrict}, ' (County )?School District', '', 1, 1) IN (${sql.join(
							wantedDisplayNames.map((n) => sql`${n}`),
							sql`, `,
						)})`,
					);
				},
				isNull(clients.schoolDistrict),
			),
		);
	}

	if (exclude !== "insuranceNames" && input.insuranceNames?.length) {
		const matchNames = (
			await Promise.all(
				splitNoneValue(input.insuranceNames).values.map((v) =>
					resolveInsuranceAliasNames(db, v),
				),
			)
		).flat();
		conditions.push(
			facetCondition(
				input.insuranceNames,
				() =>
					matchNames.length
						? or(
								inArray(clients.primaryInsurance, matchNames),
								secondaryInsuranceIncludes(matchNames),
							)
						: undefined,
				sql`${clients.primaryInsurance} IS NULL AND (${clients.secondaryInsurance} IS NULL OR JSON_LENGTH(${clients.secondaryInsurance}) = 0)`,
			),
		);
	}

	return conditions;
}

async function fetchScheduledClients(
	ctx: Context & { session: Session },
	archived: boolean,
	input: SchedulingFilterInput,
) {
	const syncPunchIfNeeded = async () => {
		const anyScheduled = await ctx.db.query.schedulingClients.findFirst({
			where: eq(schedulingClients.archived, archived),
			columns: { clientId: true },
		});
		if (anyScheduled) await syncPunchDataThrottled(ctx);
	};
	// The sync only writes client and report fields, so the reference lists can
	// load alongside it. The scheduling rows below still wait for the sync.
	const [, refData] = await Promise.all([
		syncPunchIfNeeded(),
		fetchSchedulingRefData(ctx),
	]);
	const closestOfficeKeyCase = await computeClosestOfficeKeyCase(
		ctx.db,
		refData.allOffices,
		archived,
	);
	const conditions = await buildSchedulingConditions(
		ctx.db,
		input,
		refData,
		closestOfficeKeyCase,
	);

	const scheduledClients = await ctx.db
		.select({
			...getTableColumns(schedulingClients),
			client: {
				hash: clients.hash,
				fullName: clients.fullName,
				asdAdhd: clients.asdAdhd,
				primaryInsurance: clients.primaryInsurance,
				secondaryInsurance: clients.secondaryInsurance,
				schoolDistrict: clients.schoolDistrict,
				precertExpires: clients.precertExpires,
				dob: clients.dob,
				referralData: clients.referralData,
				closestOfficeKey: closestOfficeKeyCase.mapWith(String),
			},
		})
		.from(schedulingClients)
		.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
		.where(and(eq(schedulingClients.archived, archived), ...conditions))
		.orderBy(asc(schedulingClients.sort), asc(schedulingClients.createdAt));

	return {
		clients: scheduledClients.map((item) => ({
			...item,
			office: item.office ?? item.client.closestOfficeKey,
		})),
		evaluators: refData.allEvaluators,
		offices: refData.allOffices,
		schoolDistricts: refData.allDistricts,
		insurances: refData.allInsurances,
	};
}

async function fetchSchedulingFacetCounts(
	ctx: Context,
	archived: boolean,
	input: SchedulingFilterInput,
) {
	const refData = await fetchSchedulingRefData(ctx);
	const closestOfficeKeyCase = await computeClosestOfficeKeyCase(
		ctx.db,
		refData.allOffices,
		archived,
	);

	const baseWhere = async (exclude: SchedulingFilterField) =>
		and(
			eq(schedulingClients.archived, archived),
			...(await buildSchedulingConditions(
				ctx.db,
				input,
				refData,
				closestOfficeKeyCase,
				exclude,
			)),
		);

	const [
		colorRows,
		dateRows,
		timeRows,
		codeRows,
		asdAdhdRows,
		paDateRows,
		evaluatorRows,
		locationRows,
		districtRows,
		insuranceRows,
	] = await Promise.all([
		ctx.db
			.select({ value: schedulingClients.color, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("color"))
			.groupBy(schedulingClients.color),
		ctx.db
			.select({ value: schedulingClients.date, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("date"))
			.groupBy(schedulingClients.date),
		ctx.db
			.select({ value: schedulingClients.time, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("time"))
			.groupBy(schedulingClients.time),
		ctx.db
			.select({ value: schedulingClients.code, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("code"))
			.groupBy(schedulingClients.code),
		ctx.db
			.select({ value: clients.asdAdhd, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("asdAdhd"))
			.groupBy(clients.asdAdhd),
		ctx.db
			.select({
				value: sql<
					string | null
				>`DATE_FORMAT(${clients.precertExpires}, '%Y-%m-%d')`,
				count: count(),
			})
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("paDate"))
			.groupBy(sql`DATE_FORMAT(${clients.precertExpires}, '%Y-%m-%d')`),
		ctx.db
			.select({ npi: schedulingClients.evaluator, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("evaluator"))
			.groupBy(schedulingClients.evaluator),
		ctx.db
			.select({
				officeKey: sql<
					string | null
				>`COALESCE(${schedulingClients.office}, ${closestOfficeKeyCase})`.as(
					"officeKey",
				),
				count: count(),
			})
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("location"))
			// Group by the select alias, not the expression: only_full_group_by
			// does not treat a repeated CASE expression as matching the select
			// list, so repeating it here fails with error 1055.
			.groupBy(sql`officeKey`),
		ctx.db
			.select({ value: clients.schoolDistrict, count: count() })
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("district"))
			.groupBy(clients.schoolDistrict),
		ctx.db
			.select({
				primaryInsurance: clients.primaryInsurance,
				secondaryInsurance: clients.secondaryInsurance,
			})
			.from(schedulingClients)
			.innerJoin(clients, eq(schedulingClients.clientId, clients.id))
			.where(await baseWhere("insuranceNames")),
	]);

	const evaluatorCounts: Record<string, number> = {};
	for (const row of evaluatorRows) {
		if (row.npi === null) {
			evaluatorCounts[NONE_FILTER_VALUE] =
				(evaluatorCounts[NONE_FILTER_VALUE] ?? 0) + row.count;
			continue;
		}
		const evaluator = refData.allEvaluators.find((e) => e.npi === row.npi);
		const firstName = evaluator?.providerName.split(" ")[0];
		if (!firstName) continue;
		evaluatorCounts[firstName] = (evaluatorCounts[firstName] ?? 0) + row.count;
	}

	const locationCounts: Record<string, number> = {};
	for (const row of locationRows) {
		if (!row.officeKey) {
			locationCounts[NONE_FILTER_VALUE] =
				(locationCounts[NONE_FILTER_VALUE] ?? 0) + row.count;
			continue;
		}
		const display =
			row.officeKey === "Virtual"
				? "Virtual"
				: refData.allOffices.find((o) => o.key === row.officeKey)?.prettyName;
		if (!display) continue;
		locationCounts[display] = (locationCounts[display] ?? 0) + row.count;
	}

	const districtCounts: Record<string, number> = {};
	for (const row of districtRows) {
		if (!row.value) {
			districtCounts[NONE_FILTER_VALUE] =
				(districtCounts[NONE_FILTER_VALUE] ?? 0) + row.count;
			continue;
		}
		const district = refData.allDistricts.find((d) => d.fullName === row.value);
		const display = district
			? districtDisplayName(district)
			: row.value.replace(/ (County )?School District/, "");
		districtCounts[display] = (districtCounts[display] ?? 0) + row.count;
	}

	const insuranceCounts: Record<string, number> = {};
	for (const row of insuranceRows) {
		const names = getInsuranceShortNamesList(
			row.primaryInsurance,
			row.secondaryInsurance,
			refData.allInsurances,
		);
		if (names.length === 0) {
			insuranceCounts[NONE_FILTER_VALUE] =
				(insuranceCounts[NONE_FILTER_VALUE] ?? 0) + 1;
			continue;
		}
		for (const name of names) {
			insuranceCounts[name] = (insuranceCounts[name] ?? 0) + 1;
		}
	}

	return {
		color: toCountMap(colorRows),
		date: toCountMap(dateRows),
		time: toCountMap(timeRows),
		code: toCountMap(codeRows),
		asdAdhd: toCountMap(asdAdhdRows),
		paDate: toCountMap(paDateRows),
		evaluator: evaluatorCounts,
		location: locationCounts,
		district: districtCounts,
		insuranceNames: insuranceCounts,
	};
}

export const schedulingRouter = createTRPCRouter({
	get: protectedProcedure
		.input(schedulingFilterSchema)
		.query(async ({ ctx, input }) => fetchScheduledClients(ctx, false, input)),

	getArchived: protectedProcedure
		.input(schedulingFilterSchema)
		.query(async ({ ctx, input }) => fetchScheduledClients(ctx, true, input)),

	facetCounts: protectedProcedure
		.input(schedulingFilterSchema.extend({ archived: z.boolean() }))
		.query(async ({ ctx, input }) =>
			fetchSchedulingFacetCounts(ctx, input.archived, input),
		),

	add: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				code: z.string().optional(),
				office: z.string().optional(),
				// Added for frontend optimistic updates, not used in the database update
				optimisticClient: z.any().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const maxSortResult = await ctx.db
				.select({ maxSort: sql<number>`MAX(${schedulingClients.sort})` })
				.from(schedulingClients)
				.where(eq(schedulingClients.archived, false));
			const nextSort = (maxSortResult[0]?.maxSort ?? -1) + 1;

			let targetOffice = input.office;
			// Why the office was chosen, recorded in the audit log.
			let officeSource = input.office ? "provided" : "none";

			if (!targetOffice) {
				if (input.code === "96136") {
					const client = await ctx.db.query.clients.findFirst({
						where: eq(clients.id, input.clientId),
						columns: { latitude: true, longitude: true },
					});
					if (client?.latitude && client?.longitude) {
						targetOffice = await getClosestOfficeKeyByDriveTime(
							ctx.db,
							input.clientId,
							client.latitude,
							client.longitude,
						);
						officeSource = "closest office by drive time (code 96136)";
					} else {
						officeSource = "client has no coordinates (code 96136)";
					}
				} else if (input.code === "90791") {
					targetOffice = "Virtual";
					officeSource = "virtual (code 90791)";
				} else {
					const client = await ctx.db.query.clients.findFirst({
						where: eq(clients.id, input.clientId),
						columns: { referralData: true },
					});
					if (client?.referralData?.locationPreference === "virtual") {
						targetOffice = "Virtual";
						officeSource = "virtual (referral location preference)";
					}
				}
			}

			// Log the outcome instead of the raw input, which carries the whole
			// optimistic client and not the office that was actually chosen.
			setAuditDetail(ctx, {
				clientId: input.clientId,
				code: input.code ?? null,
				office: targetOffice ?? null,
				officeSource,
			});

			// Clients whose language is not English get the Interpreter color.
			const languageClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { language: true },
			});
			const language = languageClient?.language?.trim();
			const autoColor =
				language && language.toLowerCase() !== "english" ? "Interpreter" : null;

			await ctx.db
				.insert(schedulingClients)
				.values({
					clientId: input.clientId,
					code: input.code,
					office: targetOffice,
					color: autoColor,
					archived: false,
					sort: nextSort,
				})
				.onDuplicateKeyUpdate({
					set: {
						// Restoring from the archive re-runs the color rules. Otherwise keep
						// a color someone already picked. Must stay before `archived` below:
						// MySQL applies these assignments in order, so `archived` still
						// holds its old value here.
						color: sql`IF(${schedulingClients.archived}, ${autoColor}, COALESCE(${schedulingClients.color}, ${autoColor}))`,
						archived: false,
						code: input.code,
						office: targetOffice,
						createdAt: new Date(),
						sort: nextSort,
					},
				});
		}),

	// Drag-and-drop reorder to an arbitrary position. Resolves the target by clientId
	// (not a client-cached sort number) and locks both rows before shifting,
	// since this is a shared sheet other users can be reordering concurrently.
	reorder: protectedProcedure
		.input(z.object({ clientId: z.number(), overClientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{
					clientId: input.clientId,
					overClientId: input.overClientId,
					updatedBy: ctx.session.user.email,
				},
				"Reordering scheduling client",
			);

			await ctx.db.transaction(async (tx) => {
				const rows = await tx
					.select({
						clientId: schedulingClients.clientId,
						sort: schedulingClients.sort,
					})
					.from(schedulingClients)
					.where(
						and(
							inArray(schedulingClients.clientId, [
								input.clientId,
								input.overClientId,
							]),
							eq(schedulingClients.archived, false),
						),
					)
					.for("update");

				const client = rows.find((r) => r.clientId === input.clientId);
				const over = rows.find((r) => r.clientId === input.overClientId);
				if (!client || !over) {
					throw new TRPCError({ code: "NOT_FOUND" });
				}
				if (client.clientId === over.clientId || client.sort === over.sort) {
					return;
				}

				// Rows between the two positions each shift one place to make room.
				const movedDown = over.sort > client.sort;
				setAuditDetail(ctx, {
					clientId: input.clientId,
					overClientId: input.overClientId,
					sort: { from: client.sort, to: over.sort },
					shiftedRows: {
						sortRange: movedDown
							? [client.sort + 1, over.sort]
							: [over.sort, client.sort - 1],
						by: movedDown ? -1 : 1,
					},
				});

				if (movedDown) {
					await tx
						.update(schedulingClients)
						.set({ sort: sql`${schedulingClients.sort} - 1` })
						.where(
							and(
								eq(schedulingClients.archived, false),
								gt(schedulingClients.sort, client.sort),
								lte(schedulingClients.sort, over.sort),
							),
						);
				} else {
					await tx
						.update(schedulingClients)
						.set({ sort: sql`${schedulingClients.sort} + 1` })
						.where(
							and(
								eq(schedulingClients.archived, false),
								gte(schedulingClients.sort, over.sort),
								lt(schedulingClients.sort, client.sort),
							),
						);
				}

				await tx
					.update(schedulingClients)
					.set({ sort: over.sort })
					.where(eq(schedulingClients.clientId, input.clientId));
			});
		}),

	update: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				evaluatorNpi: z.number().nullable().optional(),
				date: z.string().optional(),
				time: z.string().optional(),
				office: z.string().optional(),
				notes: z.string().optional(),
				code: z.string().optional(),
				color: z.string().nullable().optional(),
				sort: z.number().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const updateData: {
				evaluator?: number | null;
				date?: string;
				time?: string;
				office?: string;
				notes?: string;
				code?: string;
				color?: string | null;
				sort?: number;
			} = {};

			if (input.evaluatorNpi !== undefined) {
				updateData.evaluator = input.evaluatorNpi;
			}
			if (input.date !== undefined) {
				updateData.date = input.date;
			}
			if (input.time !== undefined) {
				updateData.time = input.time;
			}
			if (input.office !== undefined) {
				updateData.office = input.office;
			}
			if (input.notes !== undefined) {
				updateData.notes = input.notes;
			}
			if (input.code !== undefined) {
				updateData.code = input.code;
			}
			if (input.color !== undefined) {
				updateData.color = input.color;
			}
			if (input.sort !== undefined) {
				updateData.sort = input.sort;
			}

			ctx.logger.info(
				{
					clientId: input.clientId,
					fields: Object.keys(updateData),
					updatedBy: ctx.session.user.email,
				},
				"Updating scheduling client",
			);

			await ctx.db
				.update(schedulingClients)
				.set(updateData)
				.where(eq(schedulingClients.clientId, input.clientId));
		}),

	archive: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, archivedBy: ctx.session.user.email },
				"Archiving scheduling client",
			);
			await ctx.db
				.update(schedulingClients)
				.set({ archived: true })
				.where(eq(schedulingClients.clientId, input.clientId));
		}),

	unarchive: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const maxSortResult = await ctx.db
				.select({ maxSort: sql<number>`MAX(${schedulingClients.sort})` })
				.from(schedulingClients)
				.where(eq(schedulingClients.archived, false));
			const nextSort = (maxSortResult[0]?.maxSort ?? -1) + 1;

			const existing = await ctx.db.query.schedulingClients.findFirst({
				where: eq(schedulingClients.clientId, input.clientId),
				columns: { code: true },
			});

			let newOffice: string | undefined;
			// Why the office was re-picked, recorded in the audit log.
			let officeSource = "kept (no automatic pick for this code)";
			if (existing?.code === "96136") {
				const client = await ctx.db.query.clients.findFirst({
					where: eq(clients.id, input.clientId),
					columns: { latitude: true, longitude: true },
				});
				if (client?.latitude && client?.longitude) {
					newOffice = await getClosestOfficeKeyByDriveTime(
						ctx.db,
						input.clientId,
						client.latitude,
						client.longitude,
					);
					officeSource = "closest office by drive time (code 96136)";
				} else {
					officeSource = "kept (client has no coordinates, code 96136)";
				}
			} else if (existing?.code === "90791") {
				newOffice = "Virtual";
				officeSource = "virtual (code 90791)";
			}

			setAuditDetail(ctx, {
				clientId: input.clientId,
				code: existing?.code ?? null,
				office: newOffice ?? null,
				officeSource,
			});

			if (newOffice !== undefined) {
				await ctx.db
					.update(schedulingClients)
					.set({
						archived: false,
						createdAt: new Date(),
						sort: nextSort,
						office: newOffice,
					})
					.where(eq(schedulingClients.clientId, input.clientId));
			} else {
				await ctx.db
					.update(schedulingClients)
					.set({ archived: false, createdAt: new Date(), sort: nextSort })
					.where(eq(schedulingClients.clientId, input.clientId));
			}
		}),
});
