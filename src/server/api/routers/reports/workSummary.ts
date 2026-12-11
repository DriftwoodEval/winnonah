import { and, asc, count, eq, gte, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { MySqlColumn } from "drizzle-orm/mysql-core";
import { z } from "zod";
import {
	formatInBusinessTime,
	getInsuranceShortName,
	localDateToDateOnly,
} from "~/lib/utils";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, permissionProcedure } from "~/server/api/trpc";
import {
	appointmentCheckins,
	appointments,
	clientInsurancePolicies,
	clients,
	evaluatorCheckins,
	evaluators,
	pieceworkReportTracking,
	users,
	workSummaryConfig,
} from "~/server/db/schema";

function endOfDay(date: Date): Date {
	return new Date(date.getTime() + 24 * 60 * 60 * 1000);
}

function average(nums: number[]): number {
	if (nums.length === 0) return 0;
	return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function median(nums: number[]): number {
	if (nums.length === 0) return 0;
	const sorted = [...nums].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
		: (sorted[mid] ?? 0);
}

function buildColKey(
	daEval: string,
	asdAdhd: string | null,
	ageGroup: string,
): string {
	const isDA = daEval === "DA";
	const diagKey = asdAdhd === "ASD+ADHD" ? "ASD" : asdAdhd;
	const baseKey = !isDA && diagKey ? `${daEval}/${diagKey}` : daEval;
	return isDA ? baseKey : `${baseKey}/${ageGroup}`;
}

// Mirrors the key/fallback logic the client uses in calcEstimatedMinutes,
// so a single appointment's expected duration matches what the totals card shows.
function lookupExpectedDuration(
	daEval: string,
	asdAdhd: string | null,
	ageGroup: string,
	isDA: boolean,
	durations: Record<string, number>,
	globalDefaults: Record<string, number>,
): number | undefined {
	const diagKey = asdAdhd === "ASD+ADHD" ? "ASD" : asdAdhd;
	const baseKey = !isDA && diagKey ? `${daEval}/${diagKey}` : daEval;
	const ageSuffix = !isDA ? `/${ageGroup}` : "";
	const lookup = (d: Record<string, number>): number | undefined =>
		(ageSuffix ? d[`${baseKey}${ageSuffix}`] : undefined) ??
		(ageSuffix ? d[`${daEval}${ageSuffix}`] : undefined) ??
		d[baseKey] ??
		d[daEval] ??
		(ageSuffix ? d[`default${ageSuffix}`] : undefined) ??
		d.default;
	return lookup(durations) ?? lookup(globalDefaults);
}

export const workSummaryRouter = createTRPCRouter({
	getSummary: permissionProcedure("pages:work-summary")
		.input(z.object({ startDate: z.date(), endDate: z.date() }))
		.query(async ({ ctx, input }) => {
			const apptRows = await ctx.db
				.select({
					npi: evaluators.npi,
					providerName: evaluators.providerName,
					daEval: appointments.daEval,
					asdAdhd: appointments.asdAdhd,
					week: sql<number>`YEARWEEK(${appointments.startTime}, 1)`,
					ageGroup: sql<string>`CASE WHEN TIMESTAMPDIFF(YEAR, ${clients.dob}, ${appointments.startTime}) < 7 THEN 'young' ELSE 'older' END`,
					count: count(),
				})
				.from(appointments)
				.innerJoin(evaluators, eq(appointments.evaluatorNpi, evaluators.npi))
				.innerJoin(clients, eq(appointments.clientId, clients.id))
				.where(
					and(
						gte(appointments.startTime, input.startDate),
						lt(appointments.startTime, endOfDay(input.endDate)),
						eq(appointments.cancelled, false),
						eq(appointments.rescheduled, false),
						eq(appointments.placeholder, false),
						eq(appointments.billingOnly, false),
						isNotNull(appointments.daEval),
					),
				)
				.groupBy(
					evaluators.npi,
					evaluators.providerName,
					appointments.daEval,
					appointments.asdAdhd,
					sql`YEARWEEK(${appointments.startTime}, 1)`,
					sql`CASE WHEN TIMESTAMPDIFF(YEAR, ${clients.dob}, ${appointments.startTime}) < 7 THEN 'young' ELSE 'older' END`,
				);

			const evalDurationRows = await ctx.db
				.select({
					npi: evaluators.npi,
					appointmentDurations: evaluators.appointmentDurations,
				})
				.from(evaluators);

			const durationsMap = new Map<number, Record<string, number>>();
			for (const row of evalDurationRows) {
				durationsMap.set(
					row.npi,
					(row.appointmentDurations ?? {}) as Record<string, number>,
				);
			}

			const configRow = await ctx.db.query.workSummaryConfig.findFirst();
			const durationDefaults = (configRow?.appointmentDurationDefaults ??
				{}) as Record<string, number>;

			const byNpi: Record<
				number,
				{ name: string; weekData: Record<string, Record<number, number>> }
			> = {};
			for (const row of apptRows) {
				byNpi[row.npi] ??= { name: row.providerName, weekData: {} };
				const entry = byNpi[row.npi];
				if (!entry) continue;
				const key = buildColKey(
					row.daEval ?? "Unknown",
					row.asdAdhd,
					row.ageGroup,
				);
				entry.weekData[key] ??= {};
				const weekMap = entry.weekData[key];
				if (weekMap) weekMap[row.week] = (weekMap[row.week] ?? 0) + row.count;
			}

			const appointmentSummary = Object.entries(byNpi)
				.map(([npi, { name, weekData }]) => ({
					npi: Number(npi),
					name,
					durations: durationsMap.get(Number(npi)) ?? {},
					weeklyData: Object.fromEntries(
						Object.entries(weekData).map(([key, weekCounts]) => [
							key,
							Object.values(weekCounts),
						]),
					) as Record<string, number[]>,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

			const reportRows = await ctx.db
				.select({
					writerEmail: pieceworkReportTracking.writerEmail,
					writerName: users.name,
					count: count(),
				})
				.from(pieceworkReportTracking)
				.leftJoin(
					users,
					eq(users.email, pieceworkReportTracking.writerEmail ?? ""),
				)
				.where(
					and(
						gte(
							pieceworkReportTracking.trackedDate,
							localDateToDateOnly(input.startDate) as string,
						),
						lte(
							pieceworkReportTracking.trackedDate,
							localDateToDateOnly(input.endDate) as string,
						),
					),
				)
				.groupBy(pieceworkReportTracking.writerEmail, users.name);

			const reportSummary = reportRows
				.map((row) => ({
					name: row.writerName ?? row.writerEmail ?? "Unknown",
					count: row.count,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

			const startDateOnly = localDateToDateOnly(input.startDate) as string;
			const endDateOnly = localDateToDateOnly(input.endDate) as string;

			// Counts how many check-ins each person recorded for one kind of event.
			// Each event has its own timestamp and "by" email column.
			async function countCheckins(at: MySqlColumn, by: MySqlColumn) {
				return ctx.db
					.select({ email: by, count: count() })
					.from(appointmentCheckins)
					.where(
						and(
							isNotNull(at),
							isNotNull(by),
							gte(at, input.startDate),
							lt(at, endOfDay(input.endDate)),
						),
					)
					.groupBy(by);
			}

			async function countEvaluatorCheckins(at: MySqlColumn, by: MySqlColumn) {
				return ctx.db
					.select({ email: by, count: count() })
					.from(evaluatorCheckins)
					.where(
						and(
							isNotNull(at),
							isNotNull(by),
							gte(evaluatorCheckins.date, startDateOnly),
							lte(evaluatorCheckins.date, endDateOnly),
						),
					)
					.groupBy(by);
			}

			// A check-in is out of order when a later step has an earlier time than the
			// step before it. The person who entered the later step is counted.
			async function countOutOfOrder(
				at: MySqlColumn,
				by: MySqlColumn,
				before: MySqlColumn,
			) {
				return ctx.db
					.select({ email: by, count: count() })
					.from(appointmentCheckins)
					.where(
						and(
							isNotNull(by),
							gte(at, input.startDate),
							lt(at, endOfDay(input.endDate)),
							sql`${at} < ${before}`,
						),
					)
					.groupBy(by);
			}

			const [
				clientArrived,
				clientStarted,
				clientLeft,
				evaluatorArrived,
				evaluatorLeft,
				startedBeforeArrived,
				leftBeforeStarted,
			] = await Promise.all([
				countCheckins(
					appointmentCheckins.arrivedAt,
					appointmentCheckins.arrivedBy,
				),
				countCheckins(
					appointmentCheckins.startedAt,
					appointmentCheckins.startedBy,
				),
				countCheckins(appointmentCheckins.leftAt, appointmentCheckins.leftBy),
				countEvaluatorCheckins(
					evaluatorCheckins.arrivedAt,
					evaluatorCheckins.arrivedBy,
				),
				countEvaluatorCheckins(
					evaluatorCheckins.leftAt,
					evaluatorCheckins.leftBy,
				),
				countOutOfOrder(
					appointmentCheckins.startedAt,
					appointmentCheckins.startedBy,
					appointmentCheckins.arrivedAt,
				),
				countOutOfOrder(
					appointmentCheckins.leftAt,
					appointmentCheckins.leftBy,
					appointmentCheckins.startedAt,
				),
			]);

			type CheckinCounts = {
				clientArrived: number;
				clientStarted: number;
				clientLeft: number;
				evaluatorArrived: number;
				evaluatorLeft: number;
				outOfOrder: number;
			};
			const checkinsByEmail = new Map<string, CheckinCounts>();
			function addCounts(
				rows: { email: string | null; count: number }[],
				column: keyof CheckinCounts,
			) {
				for (const row of rows) {
					if (!row.email) continue;
					const entry = checkinsByEmail.get(row.email) ?? {
						clientArrived: 0,
						clientStarted: 0,
						clientLeft: 0,
						evaluatorArrived: 0,
						evaluatorLeft: 0,
						outOfOrder: 0,
					};
					entry[column] += row.count;
					checkinsByEmail.set(row.email, entry);
				}
			}
			addCounts(clientArrived, "clientArrived");
			addCounts(clientStarted, "clientStarted");
			addCounts(clientLeft, "clientLeft");
			addCounts(evaluatorArrived, "evaluatorArrived");
			addCounts(evaluatorLeft, "evaluatorLeft");
			addCounts(startedBeforeArrived, "outOfOrder");
			addCounts(leftBeforeStarted, "outOfOrder");

			const staffRows = await ctx.db
				.select({ email: users.email, name: users.name })
				.from(users);
			const staffNameByEmail = new Map(
				staffRows.map((row) => [row.email, row.name]),
			);

			const checkinSummary = [...checkinsByEmail.entries()]
				.map(([email, counts]) => ({
					name: staffNameByEmail.get(email) ?? email,
					...counts,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

			const timingRows = await ctx.db
				.select({
					npi: evaluators.npi,
					providerName: evaluators.providerName,
					daEval: appointments.daEval,
					asdAdhd: appointments.asdAdhd,
					ageGroup: sql<string>`CASE WHEN TIMESTAMPDIFF(YEAR, ${clients.dob}, ${appointments.startTime}) < 7 THEN 'young' ELSE 'older' END`,
					week: sql<number>`YEARWEEK(${appointments.startTime}, 1)`,
					scheduledStart: appointments.startTime,
					arrivedAt: appointmentCheckins.arrivedAt,
					startedAt: appointmentCheckins.startedAt,
					leftAt: appointmentCheckins.leftAt,
				})
				.from(appointments)
				.innerJoin(evaluators, eq(appointments.evaluatorNpi, evaluators.npi))
				.innerJoin(clients, eq(appointments.clientId, clients.id))
				.innerJoin(
					appointmentCheckins,
					eq(appointmentCheckins.appointmentId, appointments.id),
				)
				.where(
					and(
						gte(appointments.startTime, input.startDate),
						lt(appointments.startTime, endOfDay(input.endDate)),
						eq(appointments.cancelled, false),
						eq(appointments.rescheduled, false),
						eq(appointments.placeholder, false),
						eq(appointments.billingOnly, false),
						isNotNull(appointments.daEval),
						isNotNull(appointmentCheckins.startedAt),
					),
				);

			const timingByNpi: Record<
				number,
				{ name: string; durationDiffs: number[]; lateStarts: number[] }
			> = {};
			// Total logged minutes per evaluator per week, from actual check-in
			// timing only (not extrapolated to appointments without check-ins).
			const loggedWeeklyByNpi: Record<number, Record<number, number>> = {};
			for (const row of timingRows) {
				if (!row.daEval || !row.startedAt) continue;
				timingByNpi[row.npi] ??= {
					name: row.providerName,
					durationDiffs: [],
					lateStarts: [],
				};
				const entry = timingByNpi[row.npi];
				if (!entry) continue;

				if (row.leftAt) {
					const actualMinutes =
						(row.leftAt.getTime() - row.startedAt.getTime()) / 60000;
					const expectedMinutes = lookupExpectedDuration(
						row.daEval,
						row.asdAdhd,
						row.ageGroup,
						row.daEval === "DA",
						durationsMap.get(row.npi) ?? {},
						durationDefaults,
					);
					if (expectedMinutes !== undefined) {
						entry.durationDiffs.push(actualMinutes - expectedMinutes);
					}

					loggedWeeklyByNpi[row.npi] ??= {};
					const weekMap = loggedWeeklyByNpi[row.npi];
					if (weekMap) {
						weekMap[row.week] = (weekMap[row.week] ?? 0) + actualMinutes;
					}
				}

				const expectedStart =
					row.arrivedAt &&
					row.arrivedAt.getTime() > row.scheduledStart.getTime()
						? row.arrivedAt
						: row.scheduledStart;
				entry.lateStarts.push(
					(row.startedAt.getTime() - expectedStart.getTime()) / 60000,
				);
			}

			const timingSummary = Object.entries(timingByNpi)
				.map(([npi, { name, durationDiffs, lateStarts }]) => ({
					npi: Number(npi),
					name,
					avgDurationDiff: average(durationDiffs),
					medianDurationDiff: median(durationDiffs),
					durationSampleSize: durationDiffs.length,
					avgLateStart: average(lateStarts),
					medianLateStart: median(lateStarts),
					lateStartSampleSize: lateStarts.length,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

			const appointmentSummaryWithActuals = appointmentSummary.map((row) => ({
				...row,
				loggedWeeklyMinutes: Object.values(loggedWeeklyByNpi[row.npi] ?? {}),
			}));

			// Day-level lateness: an evaluator's check-in arrival time for the day
			// vs. their first scheduled appointment of that day.
			const firstApptRows = await ctx.db
				.select({
					npi: evaluators.npi,
					providerName: evaluators.providerName,
					startTime: appointments.startTime,
				})
				.from(appointments)
				.innerJoin(evaluators, eq(appointments.evaluatorNpi, evaluators.npi))
				.where(
					and(
						gte(appointments.startTime, input.startDate),
						lt(appointments.startTime, endOfDay(input.endDate)),
						eq(appointments.cancelled, false),
						eq(appointments.rescheduled, false),
						eq(appointments.placeholder, false),
						eq(appointments.billingOnly, false),
					),
				)
				.orderBy(asc(appointments.startTime));

			const firstApptByNpiDate = new Map<string, Date>();
			const nameByNpi = new Map<number, string>();
			for (const row of firstApptRows) {
				nameByNpi.set(row.npi, row.providerName);
				const key = `${row.npi}|${formatInBusinessTime(row.startTime, "yyyy-MM-dd")}`;
				if (!firstApptByNpiDate.has(key))
					firstApptByNpiDate.set(key, row.startTime);
			}

			const arrivalRows = await ctx.db
				.select({
					evaluatorNpi: evaluatorCheckins.evaluatorNpi,
					date: evaluatorCheckins.date,
					arrivedAt: evaluatorCheckins.arrivedAt,
				})
				.from(evaluatorCheckins)
				.where(
					and(
						isNotNull(evaluatorCheckins.arrivedAt),
						gte(
							evaluatorCheckins.date,
							localDateToDateOnly(input.startDate) as string,
						),
						lte(
							evaluatorCheckins.date,
							localDateToDateOnly(input.endDate) as string,
						),
					),
				);

			const dayLatenessByNpi: Record<number, number[]> = {};
			for (const row of arrivalRows) {
				if (!row.arrivedAt) continue;
				const firstAppt = firstApptByNpiDate.get(
					`${row.evaluatorNpi}|${row.date}`,
				);
				if (!firstAppt) continue;
				dayLatenessByNpi[row.evaluatorNpi] ??= [];
				dayLatenessByNpi[row.evaluatorNpi]?.push(
					(row.arrivedAt.getTime() - firstAppt.getTime()) / 60000,
				);
			}

			const dayLatenessSummary = Object.entries(dayLatenessByNpi)
				.map(([npi, lateness]) => ({
					npi: Number(npi),
					name: nameByNpi.get(Number(npi)) ?? "Unknown",
					avgLateness: average(lateness),
					medianLateness: median(lateness),
					sampleSize: lateness.length,
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

			return {
				appointments: appointmentSummaryWithActuals,
				reports: reportSummary,
				checkins: checkinSummary,
				timing: timingSummary,
				dayLateness: dayLatenessSummary,
				durationDefaults,
			};
		}),

	getDefaults: permissionProcedure("settings:evaluators").query(
		async ({ ctx }) => {
			const row = await ctx.db.query.workSummaryConfig.findFirst();
			return (row?.appointmentDurationDefaults ?? {}) as Record<string, number>;
		},
	),

	setDefaults: permissionProcedure("settings:evaluators")
		.input(z.record(z.string(), z.number().nonnegative().int()))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.workSummaryConfig.findFirst();
			setAuditDetail(
				ctx,
				diffValues(existing?.appointmentDurationDefaults ?? {}, input),
			);

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting appointment duration defaults",
			);
			await ctx.db
				.insert(workSummaryConfig)
				.values({ id: 1, appointmentDurationDefaults: input })
				.onDuplicateKeyUpdate({ set: { appointmentDurationDefaults: input } });
		}),

	/**
	 * Every real appointment (no placeholders or billing-only entries) with its
	 * check-in times and expected length, for the Database page.
	 * Filtering, sorting, and counts happen in the browser.
	 */
	listAppointments: permissionProcedure("pages:database").query(
		async ({ ctx }) => {
			const rows = await ctx.db
				.select({
					id: appointments.id,
					startTime: appointments.startTime,
					daEval: appointments.daEval,
					asdAdhd: appointments.asdAdhd,
					cancelled: appointments.cancelled,
					clientName: clients.fullName,
					clientHash: clients.hash,
					clientId: clients.id,
					clientDob: clients.dob,
					taHash: clients.taHash,
					clientActive: clients.status,
					sessionStartedAt: clients.sessionStartedAt,
					evaluatorNpi: evaluators.npi,
					evaluatorName: evaluators.providerName,
					evaluatorDurations: evaluators.appointmentDurations,
					ageGroup: sql<string>`CASE WHEN TIMESTAMPDIFF(YEAR, ${clients.dob}, ${appointments.startTime}) < 7 THEN 'young' ELSE 'older' END`,
					arrivedAt: appointmentCheckins.arrivedAt,
					startedAt: appointmentCheckins.startedAt,
					leftAt: appointmentCheckins.leftAt,
					arrivedBy: appointmentCheckins.arrivedBy,
					startedBy: appointmentCheckins.startedBy,
					leftBy: appointmentCheckins.leftBy,
					insuranceVerifiedDate: appointmentCheckins.insuranceVerifiedDate,
				})
				.from(appointments)
				.innerJoin(clients, eq(appointments.clientId, clients.id))
				.innerJoin(evaluators, eq(appointments.evaluatorNpi, evaluators.npi))
				.leftJoin(
					appointmentCheckins,
					eq(appointmentCheckins.appointmentId, appointments.id),
				)
				.where(
					and(
						eq(appointments.placeholder, false),
						eq(appointments.billingOnly, false),
					),
				)
				.orderBy(asc(appointments.startTime));

			const configRow = await ctx.db.query.workSummaryConfig.findFirst();
			const durationDefaults = (configRow?.appointmentDurationDefaults ??
				{}) as Record<string, number>;

			// Check-in staff are shown by name, the same way the work summary names them.
			const staffRows = await ctx.db
				.select({ email: users.email, name: users.name })
				.from(users);
			const staffNameByEmail = new Map(
				staffRows.map((row) => [row.email, row.name]),
			);
			const staffName = (email: string | null) =>
				email ? (staffNameByEmail.get(email) ?? email) : null;

			const knownInsurances = await ctx.db.query.insurances.findMany({
				with: { aliases: true },
			});
			// Insurance on file at each appointment's date, primary first.
			const policyRows = await ctx.db
				.select({
					clientId: clientInsurancePolicies.clientId,
					type: clientInsurancePolicies.policyType,
					start: clientInsurancePolicies.policyStartDate,
					end: clientInsurancePolicies.policyEndDate,
					privatePay: clientInsurancePolicies.privatePay,
					company: clientInsurancePolicies.insuranceCompanyName,
					policyCompany: clientInsurancePolicies.policyCompanyName,
					memberId: clientInsurancePolicies.insuranceNumber,
				})
				.from(clientInsurancePolicies);
			const policiesByClient = new Map<number, typeof policyRows>();
			for (const policy of policyRows) {
				const group = policiesByClient.get(policy.clientId);
				if (group) group.push(policy);
				else policiesByClient.set(policy.clientId, [policy]);
			}
			const typeRank = (type: string | null) =>
				type?.toUpperCase() === "PRIMARY"
					? 0
					: type?.toUpperCase() === "SECONDARY"
						? 1
						: 2;
			const insurancesOn = (clientId: number, day: string) =>
				(policiesByClient.get(clientId) ?? [])
					.filter((p) => p.start && p.start <= day && (!p.end || p.end >= day))
					.sort((a, b) => typeRank(a.type) - typeRank(b.type))
					.map((p) => ({
						// The short name when the company is a known insurance or alias.
						company:
							getInsuranceShortName(
								p.company ?? p.policyCompany,
								knownInsurances,
							) ?? (p.privatePay ? "Private pay" : "Unknown"),
						memberId: p.memberId,
					}));

			return rows.map(
				({
					evaluatorDurations,
					ageGroup,
					arrivedBy,
					startedBy,
					leftBy,
					clientId,
					clientDob,
					...row
				}) => {
					const scheduledStart = row.startTime.getTime();
					// Same rule as the work summary: lateness counts from arrival when the
					// client arrived after the scheduled time.
					const expectedStart = Math.max(
						scheduledStart,
						row.arrivedAt?.getTime() ?? 0,
					);
					return {
						...row,
						dob: clientDob,
						insurances: insurancesOn(
							clientId,
							formatInBusinessTime(row.startTime, "yyyy-MM-dd"),
						),
						arrivedByName: staffName(arrivedBy),
						startedByName: staffName(startedBy),
						leftByName: staffName(leftBy),
						status: row.cancelled ? "Cancelled" : "Scheduled",
						ageGroup,
						projectedMinutes: row.daEval
							? lookupExpectedDuration(
									row.daEval,
									row.asdAdhd,
									ageGroup,
									row.daEval === "DA",
									(evaluatorDurations ?? {}) as Record<string, number>,
									durationDefaults,
								)
							: undefined,
						loggedMinutes:
							row.startedAt && row.leftAt
								? (row.leftAt.getTime() - row.startedAt.getTime()) / 60000
								: undefined,
						lateStartMinutes: row.startedAt
							? (row.startedAt.getTime() - expectedStart) / 60000
							: undefined,
					};
				},
			);
		},
	),

	/** Marks an appointment's insurance as verified today, or clears it. */
	setInsuranceVerified: permissionProcedure("pages:database")
		.input(z.object({ appointmentId: z.string(), verified: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			const insuranceVerifiedDate = input.verified
				? formatInBusinessTime(new Date(), "yyyy-MM-dd")
				: null;
			setAuditDetail(ctx, {
				appointmentId: input.appointmentId,
				insuranceVerifiedDate,
			});
			await ctx.db
				.insert(appointmentCheckins)
				.values({ appointmentId: input.appointmentId, insuranceVerifiedDate })
				.onDuplicateKeyUpdate({ set: { insuranceVerifiedDate } });
			return { insuranceVerifiedDate };
		}),
});
