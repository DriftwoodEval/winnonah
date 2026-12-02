import { TRPCError } from "@trpc/server";
import { and, eq, ne, sql } from "drizzle-orm";
import z from "zod";
import { env } from "~/env";
import { fetchWithCache, invalidateCache } from "~/lib/cache";
import { USER_COLOR_COUNT } from "~/lib/user-colors";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { CACHE_KEY_POSSIBLE_PRIVATE_PAY } from "~/server/api/routers/clients/client";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	blockedSchoolDistricts,
	blockedZipCodes,
	clients,
	evaluatorOffices,
	evaluators,
	evaluatorsToInsurances,
	zipCodes,
} from "~/server/db/schema";
import { PY_API_LONG_TIMEOUT_MS, pyFetch } from "~/server/py-api";

export const evaluatorInputSchema = z.object({
	npi: z.string().regex(/^\d{10}$/),
	providerName: z.string().min(1),
	email: z.email(),
	insurances: z.array(z.number()).default([]),
	outOfOfficePriority: z.boolean().default(false),
	districts: z.string().default(""),
	offices: z.array(z.string()).default([]),
	blockedDistricts: z.array(z.number()).default([]),
	blockedZips: z.array(z.string().regex(/^\d{5}$/)).default([]),
	appointmentDurations: z
		.record(z.string(), z.number().nonnegative().int())
		.default({}),
	allowedAppointmentTypes: z
		.array(z.string())
		.default(["DA", "EVAL", "DAEVAL"]),
	writesOwnReports: z.boolean().default(false),
	driveFolderId: z
		.string()
		.optional()
		.transform((v) => v?.trim() || null),
	evalDriveFolderId: z
		.string()
		.optional()
		.transform((v) => v?.trim() || null),
});

export const CACHE_KEY_ALL_EVALUATORS = "evaluators:all";

export const evaluatorRouter = createTRPCRouter({
	getAll: protectedProcedure.query(async ({ ctx }) => {
		return fetchWithCache(ctx, CACHE_KEY_ALL_EVALUATORS, async () => {
			const evaluatorsWithOffices = await ctx.db.query.evaluators.findMany({
				where: ne(evaluators.archived, true),
				orderBy: (evaluators, { asc }) => [asc(evaluators.providerName)],
				with: {
					offices: { with: { office: true } },
					blockedSchoolDistricts: { with: { schoolDistrict: true } },
					blockedZipCodes: { with: { zipCode: true } },
					insurances: { with: { insurance: true } },
					users: {
						columns: { id: true, name: true, email: true },
					},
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
		});
	}),

	// Lightweight list for color lookups and pickers.
	getColors: protectedProcedure.query(async ({ ctx }) => {
		return ctx.db.query.evaluators.findMany({
			where: ne(evaluators.archived, true),
			columns: { npi: true, providerName: true, email: true, color: true },
		});
	}),

	// Colors are assigned by admins.
	setColor: permissionProcedure("settings:evaluators")
		.input(
			z.object({
				npi: z.number().int(),
				color: z
					.number()
					.int()
					.min(0)
					.max(USER_COLOR_COUNT - 1)
					.nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.color !== null) {
				const holder = await ctx.db.query.evaluators.findFirst({
					where: and(
						eq(evaluators.color, input.color),
						ne(evaluators.npi, input.npi),
					),
					columns: { providerName: true },
				});
				if (holder) {
					throw new TRPCError({
						code: "CONFLICT",
						message: `That color is already used by ${holder.providerName}`,
					});
				}
			}
			await ctx.db
				.update(evaluators)
				.set({ color: input.color })
				.where(eq(evaluators.npi, input.npi));
			await invalidateCache(ctx, CACHE_KEY_ALL_EVALUATORS);
		}),

	getArchived: protectedProcedure.query(async ({ ctx }) => {
		const rows = await ctx.db.query.evaluators.findMany({
			where: eq(evaluators.archived, true),
			orderBy: (evaluators, { asc }) => [asc(evaluators.providerName)],
			with: {
				offices: { with: { office: true } },
				insurances: { with: { insurance: true } },
				blockedSchoolDistricts: { with: { schoolDistrict: true } },
				blockedZipCodes: { with: { zipCode: true } },
				users: { columns: { id: true, name: true, email: true } },
			},
		});
		return rows.map((evaluator) => ({
			...evaluator,
			offices: evaluator.offices.map((link) => link.office),
			insurances: evaluator.insurances.map((link) => link.insurance),
			blockedDistricts: evaluator.blockedSchoolDistricts.map(
				(link) => link.schoolDistrict,
			),
			blockedZips: evaluator.blockedZipCodes.map((link) => link.zipCode),
		}));
	}),

	getEligibleForClient: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			ctx.logger.info(
				{ clientId: input },
				"Fetching eligible evaluators for client",
			);

			const clientWithEvaluators = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input),
				with: {
					clientsEvaluators: {
						with: {
							evaluator: {
								with: {
									offices: { with: { office: true } },
									blockedSchoolDistricts: {
										with: { schoolDistrict: true },
									},
									blockedZipCodes: { with: { zipCode: true } },
									insurances: { with: { insurance: true } },
								},
							},
						},
					},
				},
			});

			if (!clientWithEvaluators) {
				return null;
			}

			// Map and format the data in a flattened structure
			const correctedEvaluatorsByClient = clientWithEvaluators.clientsEvaluators
				.filter((link) => !link.evaluator.archived)
				.map((link) => {
					const evaluator = link.evaluator;
					return {
						...evaluator,
						offices: evaluator.offices.map((officeLink) => officeLink.office),
						blockedDistricts: evaluator.blockedSchoolDistricts.map(
							(districtLink) => districtLink.schoolDistrict,
						),
						blockedZips: evaluator.blockedZipCodes.map(
							(zipLink) => zipLink.zipCode,
						),
						insurances: evaluator.insurances.map((link) => link.insurance),
					};
				})
				.sort((a, b) => a.providerName.localeCompare(b.providerName));

			return correctedEvaluatorsByClient;
		}),

	getEligibilityDebug: permissionProcedure("settings:evaluators")
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";
			const response = await pyFetch(
				`${env.PY_API}/clients/${input}/eligibility-debug`,
				{ headers: { Cookie: cookieHeader } },
			);

			if (!response.ok) {
				if (response.status === 404) return null;
				throw new Error(
					`Failed to fetch eligibility debug: ${response.status}`,
				);
			}

			return (await response.json()) as {
				clientContext: {
					isPrivatePay: boolean;
					standardizedInsurances: string[];
					schoolDistrict: string | null;
					zip: string | null;
					age: number | null;
					districtCheckSkipped: boolean;
					districtSkipReason: string | null;
				};
				evaluators: {
					npi: number;
					name: string | null;
					archived: boolean | null;
					insuranceEligible: boolean;
					insuranceReason: string;
					districtEligible: boolean;
					districtReason: string;
					eligible: boolean;
				}[];
			};
		}),

	create: permissionProcedure("settings:evaluators")
		.input(
			z.object({
				...evaluatorInputSchema.shape,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating evaluator");

			const npiAsInt = parseInt(input.npi, 10);
			const {
				offices,
				blockedDistricts,
				blockedZips,
				insurances: insuranceIds,
				...evaluatorData
			} = input;

			const result = await ctx.db.transaction(async (tx) => {
				await tx.insert(evaluators).values({
					...evaluatorData,
					npi: npiAsInt,
				});

				// Link offices
				if (offices.length > 0) {
					await tx.insert(evaluatorOffices).values(
						offices.map((officeKey) => ({
							evaluatorNpi: npiAsInt,
							officeKey,
						})),
					);
				}

				// Link insurances
				if (insuranceIds.length > 0) {
					await tx.insert(evaluatorsToInsurances).values(
						insuranceIds.map((insuranceId) => ({
							evaluatorNpi: npiAsInt,
							insuranceId,
						})),
					);
				}

				// Link blocked districts
				if (blockedDistricts.length > 0) {
					await tx.insert(blockedSchoolDistricts).values(
						blockedDistricts.map((schoolDistrictId) => ({
							evaluatorNpi: npiAsInt,
							schoolDistrictId,
						})),
					);
				}

				// Ensure zip codes exist and link them
				if (blockedZips.length > 0) {
					// Ensure all zip codes exist in the main table, ignoring duplicates
					await tx
						.insert(zipCodes)
						.values(blockedZips.map((zip) => ({ zip })))
						.onDuplicateKeyUpdate({ set: { zip: sql`zip` } });
					// Link the evaluator to the blocked zip codes
					await tx.insert(blockedZipCodes).values(
						blockedZips.map((zipCode) => ({
							evaluatorNpi: npiAsInt,
							zipCode,
						})),
					);
				}
			});

			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_EVALUATORS,
				CACHE_KEY_POSSIBLE_PRIVATE_PAY,
			);

			const cookieHeader = ctx.headers.get("cookie") ?? "";
			void pyFetch(`${env.PY_API}/rematch/evaluator/${npiAsInt}`, {
				method: "POST",
				signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
				headers: { Cookie: cookieHeader },
			}).catch((err) =>
				ctx.logger.error(err, "Failed to trigger evaluator rematch"),
			);

			return result;
		}),

	update: permissionProcedure("settings:evaluators")
		.input(evaluatorInputSchema)
		.mutation(async ({ ctx, input }) => {
			const npiAsInt = parseInt(input.npi, 10);
			const {
				offices,
				blockedDistricts,
				blockedZips,
				insurances: insuranceIds,
				...evaluatorData
			} = input;

			const existing = await ctx.db.query.evaluators.findFirst({
				where: eq(evaluators.npi, npiAsInt),
				with: {
					offices: true,
					blockedSchoolDistricts: true,
					blockedZipCodes: true,
					insurances: true,
				},
			});
			const {
				offices: existingOfficeLinks,
				blockedSchoolDistricts: existingBlockedDistrictLinks,
				blockedZipCodes: existingBlockedZipLinks,
				insurances: existingInsuranceLinks,
				...existingData
			} = existing ?? {};
			setAuditDetail(
				ctx,
				diffValues(
					{
						...existingData,
						offices: existingOfficeLinks?.map((link) => link.officeKey) ?? [],
						blockedDistricts:
							existingBlockedDistrictLinks?.map(
								(link) => link.schoolDistrictId,
							) ?? [],
						blockedZips:
							existingBlockedZipLinks?.map((link) => link.zipCode) ?? [],
						insurances:
							existingInsuranceLinks?.map((link) => link.insuranceId) ?? [],
					},
					{
						...evaluatorData,
						npi: npiAsInt,
						offices,
						blockedDistricts,
						blockedZips,
						insurances: insuranceIds,
					},
				),
			);

			ctx.logger.info(input, "Updating evaluator");

			const result = await ctx.db.transaction(async (tx) => {
				// Update core evaluator data
				await tx
					.update(evaluators)
					.set({ ...evaluatorData, npi: npiAsInt })
					.where(eq(evaluators.npi, npiAsInt));

				// Delete all existing relationships
				await tx
					.delete(evaluatorOffices)
					.where(eq(evaluatorOffices.evaluatorNpi, npiAsInt));
				await tx
					.delete(evaluatorsToInsurances)
					.where(eq(evaluatorsToInsurances.evaluatorNpi, npiAsInt));
				await tx
					.delete(blockedSchoolDistricts)
					.where(eq(blockedSchoolDistricts.evaluatorNpi, npiAsInt));
				await tx
					.delete(blockedZipCodes)
					.where(eq(blockedZipCodes.evaluatorNpi, npiAsInt));

				// Re-insert offices
				if (offices && offices.length > 0) {
					const officeRelationships = offices.map((officeKey) => ({
						evaluatorNpi: npiAsInt,
						officeKey: officeKey,
					}));
					await tx.insert(evaluatorOffices).values(officeRelationships);
				}

				// Re-insert insurances
				if (insuranceIds.length > 0) {
					await tx.insert(evaluatorsToInsurances).values(
						insuranceIds.map((insuranceId) => ({
							evaluatorNpi: npiAsInt,
							insuranceId,
						})),
					);
				}

				// Re-insert blocked districts
				if (blockedDistricts.length > 0) {
					await tx.insert(blockedSchoolDistricts).values(
						blockedDistricts.map((schoolDistrictId) => ({
							evaluatorNpi: npiAsInt,
							schoolDistrictId,
						})),
					);
				}

				// Ensure zip codes exist and re-insert blocked zips
				if (blockedZips.length > 0) {
					// Ensure all zip codes exist in the main table, ignoring duplicates
					await tx
						.insert(zipCodes)
						.values(blockedZips.map((zip) => ({ zip })))
						.onDuplicateKeyUpdate({ set: { zip: sql`zip` } });
					// Link the evaluator to the blocked zip codes
					await tx.insert(blockedZipCodes).values(
						blockedZips.map((zipCode) => ({
							evaluatorNpi: npiAsInt,
							zipCode,
						})),
					);
				}
			});

			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_EVALUATORS,
				CACHE_KEY_POSSIBLE_PRIVATE_PAY,
			);

			const cookieHeader = ctx.headers.get("cookie") ?? "";
			void pyFetch(`${env.PY_API}/rematch/evaluator/${npiAsInt}`, {
				method: "POST",
				signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
				headers: { Cookie: cookieHeader },
			}).catch((err) =>
				ctx.logger.error(err, "Failed to trigger evaluator rematch"),
			);

			return result;
		}),

	archive: permissionProcedure("settings:evaluators")
		.input(z.object({ npi: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, archivedBy: ctx.session.user.email },
				"Archiving evaluator",
			);
			const npiAsInt = parseInt(input.npi, 10);
			// The rematch runs in the background, so which rows it reassigns is not known here.
			setAuditDetail(ctx, {
				npi: npiAsInt,
				archived: true,
				rematchStarted: true,
			});
			await ctx.db
				.update(evaluators)
				.set({ archived: true })
				.where(eq(evaluators.npi, npiAsInt));
			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_EVALUATORS,
				CACHE_KEY_POSSIBLE_PRIVATE_PAY,
			);

			const cookieHeader = ctx.headers.get("cookie") ?? "";
			void pyFetch(`${env.PY_API}/rematch/evaluator/${npiAsInt}`, {
				method: "POST",
				signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
				headers: { Cookie: cookieHeader },
			}).catch((err) =>
				ctx.logger.error(err, "Failed to trigger evaluator rematch"),
			);
		}),

	unarchive: permissionProcedure("settings:evaluators")
		.input(z.object({ npi: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, unarchivedBy: ctx.session.user.email },
				"Unarchiving evaluator",
			);
			const npiAsInt = parseInt(input.npi, 10);
			// The rematch runs in the background, so which rows it reassigns is not known here.
			setAuditDetail(ctx, {
				npi: npiAsInt,
				archived: false,
				rematchStarted: true,
			});
			await ctx.db
				.update(evaluators)
				.set({ archived: false })
				.where(eq(evaluators.npi, npiAsInt));
			await invalidateCache(
				ctx,
				CACHE_KEY_ALL_EVALUATORS,
				CACHE_KEY_POSSIBLE_PRIVATE_PAY,
			);

			const cookieHeader = ctx.headers.get("cookie") ?? "";
			void pyFetch(`${env.PY_API}/rematch/evaluator/${npiAsInt}`, {
				method: "POST",
				signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
				headers: { Cookie: cookieHeader },
			}).catch((err) =>
				ctx.logger.error(err, "Failed to trigger evaluator rematch"),
			);
		}),

	delete: permissionProcedure("settings:evaluators")
		.input(z.object({ npi: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Deleting evaluator");

			const npiAsInt = parseInt(input.npi, 10);

			const deleted = await ctx.db.query.evaluators.findFirst({
				where: eq(evaluators.npi, npiAsInt),
			});
			setAuditDetail(ctx, { npi: npiAsInt, deleted: deleted ?? null });

			await ctx.db.delete(evaluators).where(eq(evaluators.npi, npiAsInt));

			try {
				await ctx.redis.del("evaluators:all");
				ctx.logger.debug({ cacheKey: "evaluators:all" }, "Cache invalidated");
			} catch (err) {
				ctx.logger.error(err);
			}
		}),

	getAllZipCodes: protectedProcedure.query(async ({ ctx }) => {
		return ctx.db.query.zipCodes.findMany({
			orderBy: (zipCodes, { asc }) => [asc(zipCodes.zip)],
		});
	}),

	getAllSchoolDistricts: protectedProcedure.query(async ({ ctx }) => {
		return fetchWithCache(ctx, "school-districts:all", async () => {
			return ctx.db.query.schoolDistricts.findMany({
				orderBy: (schoolDistricts, { asc }) => [asc(schoolDistricts.fullName)],
			});
		});
	}),

	getOutOfOfficePriority: protectedProcedure.query(async ({ ctx }) => {
		const evaluator = await ctx.db.query.evaluators.findFirst({
			where: eq(evaluators.email, ctx.session.user.email ?? ""),
			columns: {
				outOfOfficePriority: true,
			},
		});
		return evaluator?.outOfOfficePriority ?? false;
	}),

	setEvaluatorDashboard: permissionProcedure("settings:evaluators")
		.input(z.object({ npi: z.number().int(), enabled: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting evaluator dashboard evaluator",
			);
			const previousHolder = input.enabled
				? await ctx.db.query.evaluators.findFirst({
						where: eq(evaluators.evaluatorDashboard, true),
						columns: { npi: true, providerName: true },
					})
				: undefined;
			setAuditDetail(ctx, {
				...input,
				previousHolder:
					previousHolder && previousHolder.npi !== input.npi
						? previousHolder
						: null,
			});
			await ctx.db.transaction(async (tx) => {
				if (input.enabled) {
					// Clear any existing dashboard evaluator first
					await tx
						.update(evaluators)
						.set({ evaluatorDashboard: false })
						.where(eq(evaluators.evaluatorDashboard, true));
				}
				await tx
					.update(evaluators)
					.set({ evaluatorDashboard: input.enabled })
					.where(eq(evaluators.npi, input.npi));
			});
			await invalidateCache(ctx, CACHE_KEY_ALL_EVALUATORS);
		}),
});
