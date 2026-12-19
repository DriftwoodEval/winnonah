import { eq } from "drizzle-orm";
import { z } from "zod";
import { fetchWithCache, invalidateCache } from "~/lib/cache";
import { additionalInsuranceAppointmentsSchema } from "~/lib/validations/config";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { CACHE_KEY_MISSING_APPOINTMENTS } from "~/server/api/routers/clients/clientCacheKeys";
import { CACHE_KEY_ALL_EVALUATORS } from "~/server/api/routers/scheduling/evaluator";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clients,
	evaluatorsToInsurances,
	insuranceAliases,
	insurances,
} from "~/server/db/schema";

const CACHE_KEY_ALL_INSURANCES = "insurances:all";

export const insuranceRouter = createTRPCRouter({
	getAll: protectedProcedure.query(async ({ ctx }) => {
		return fetchWithCache(ctx, CACHE_KEY_ALL_INSURANCES, async () => {
			const results = await ctx.db.query.insurances.findMany({
				orderBy: (insurances, { asc }) => [asc(insurances.shortName)],
				with: {
					aliases: true,
					evaluators: { with: { evaluator: { columns: { npi: true } } } },
				},
			});

			return results.map(({ evaluators, ...insurance }) => ({
				...insurance,
				evaluatorNpis: evaluators.map((link) => link.evaluator.npi),
			}));
		});
	}),

	getUniqueNamesFromClients: protectedProcedure.query(async ({ ctx }) => {
		const primaryInsurances = await ctx.db
			.selectDistinct({ name: clients.primaryInsurance })
			.from(clients);

		const secondaryInsurances = await ctx.db
			.selectDistinct({ name: clients.secondaryInsurance })
			.from(clients);

		const medicaidOrganizations = await ctx.db
			.selectDistinct({ name: clients.medicaidOrganization })
			.from(clients);

		const medicaidProviderIds = await ctx.db
			.selectDistinct({ name: clients.medicaidProviderId })
			.from(clients);

		const allNames = new Set<string>();
		for (const row of medicaidProviderIds) {
			if (row.name) allNames.add(row.name);
		}
		for (const row of primaryInsurances) {
			if (row.name) allNames.add(row.name);
		}
		for (const row of medicaidOrganizations) {
			if (row.name) allNames.add(row.name);
		}
		for (const row of secondaryInsurances) {
			if (row.name && Array.isArray(row.name)) {
				for (const name of row.name) {
					allNames.add(name);
				}
			}
		}

		return Array.from(allNames).sort();
	}),

	create: permissionProcedure("settings:insurances")
		.input(
			z.object({
				shortName: z.string().min(1),
				preAuthNeeded: z.boolean().default(false),
				preAuthLockin: z.boolean().default(false),
				ignoreBalance: z.boolean().default(false),
				appointmentsRequired: z.number().int().min(1).default(1),
				additionalAppts: additionalInsuranceAppointmentsSchema.optional(),
				aliases: z.array(z.string()).default([]),
				evaluatorNpis: z.array(z.number()).default([]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating insurance");

			const { aliases, evaluatorNpis, ...insuranceData } = input;

			const result = await ctx.db.transaction(async (tx) => {
				const [result] = await tx.insert(insurances).values(insuranceData);
				const insuranceId = result.insertId;

				if (aliases.length > 0) {
					await tx.insert(insuranceAliases).values(
						aliases.map((name) => ({
							name,
							insuranceId,
						})),
					);
				}

				if (evaluatorNpis.length > 0) {
					await tx.insert(evaluatorsToInsurances).values(
						evaluatorNpis.map((evaluatorNpi) => ({
							evaluatorNpi,
							insuranceId,
						})),
					);
				}

				return result;
			});

			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_INSURANCES,
				CACHE_KEY_MISSING_APPOINTMENTS,
				CACHE_KEY_ALL_EVALUATORS,
			);
			return result;
		}),

	update: permissionProcedure("settings:insurances")
		.input(
			z.object({
				id: z.number(),
				shortName: z.string().min(1),
				preAuthNeeded: z.boolean(),
				preAuthLockin: z.boolean(),
				ignoreBalance: z.boolean(),
				appointmentsRequired: z.number().int().min(1),
				additionalAppts: additionalInsuranceAppointmentsSchema.optional(),
				aliases: z.array(z.string()).default([]),
				evaluatorNpis: z.array(z.number()).default([]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const { id, aliases, evaluatorNpis, ...data } = input;

			const existing = await ctx.db.query.insurances.findFirst({
				where: eq(insurances.id, id),
				with: {
					aliases: true,
					evaluators: true,
				},
			});
			const {
				aliases: existingAliasLinks,
				evaluators: existingEvaluatorLinks,
				...existingData
			} = existing ?? {};
			setAuditDetail(
				ctx,
				diffValues(
					{
						...existingData,
						aliases: existingAliasLinks?.map((link) => link.name) ?? [],
						evaluatorNpis:
							existingEvaluatorLinks?.map((link) => link.evaluatorNpi) ?? [],
					},
					{ ...data, aliases, evaluatorNpis },
				),
			);

			ctx.logger.info(input, "Updating insurance");

			await ctx.db.transaction(async (tx) => {
				await tx.update(insurances).set(data).where(eq(insurances.id, id));

				// Simple sync: delete all and re-insert
				await tx
					.delete(insuranceAliases)
					.where(eq(insuranceAliases.insuranceId, id));

				if (aliases.length > 0) {
					await tx.insert(insuranceAliases).values(
						aliases.map((name) => ({
							name,
							insuranceId: id,
						})),
					);
				}

				await tx
					.delete(evaluatorsToInsurances)
					.where(eq(evaluatorsToInsurances.insuranceId, id));

				if (evaluatorNpis.length > 0) {
					await tx.insert(evaluatorsToInsurances).values(
						evaluatorNpis.map((evaluatorNpi) => ({
							evaluatorNpi,
							insuranceId: id,
						})),
					);
				}
			});

			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_INSURANCES,
				CACHE_KEY_MISSING_APPOINTMENTS,
				CACHE_KEY_ALL_EVALUATORS,
			);
		}),

	delete: permissionProcedure("settings:insurances")
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.insurances.findFirst({
				where: eq(insurances.id, input.id),
				with: { aliases: true, evaluators: true },
			});
			const { aliases, evaluators, ...insurance } = existing ?? {};
			// The database cascades the delete to the insurance's aliases and evaluator links.
			setAuditDetail(ctx, {
				...input,
				deletedInsurance: existing ? insurance : null,
				deletedAliases: aliases?.map((link) => link.name) ?? [],
				unlinkedEvaluatorNpis:
					evaluators?.map((link) => link.evaluatorNpi) ?? [],
			});

			ctx.logger.info(input, "Deleting insurance");

			await ctx.db.delete(insurances).where(eq(insurances.id, input.id));
			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_INSURANCES,
				CACHE_KEY_MISSING_APPOINTMENTS,
				CACHE_KEY_ALL_EVALUATORS,
			);
		}),
});
