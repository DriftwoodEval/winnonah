import { TRPCError } from "@trpc/server";
import { eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
	aggregateBillingCodes,
	calculateAdditionalAppointments,
} from "~/lib/billing";
import { syncPunchDataThrottled } from "~/lib/integrations/google";
import {
	getInsuranceMismatchSignature,
	getInsuranceShortNamesList,
	getMedicaidInsuranceShortName,
	isPolicyActive,
} from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clientInsurancePolicies,
	clients,
	insuranceAliases,
	insuranceMismatchIgnore,
	insurances,
	scriptRuns,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

// Procedures for downloads, script run info, insurance policies, and the
// punch-list sync. Merged into `clientRouter` in client.ts, so callers still
// use `api.client.<name>`.
export const clientFilesRouter = createTRPCRouter({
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
