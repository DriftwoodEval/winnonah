import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import z from "zod";
import {
	CLIENT_CARD_FIELD_IDS,
	mergeClientCardFields,
} from "~/lib/clients/client-card";
import { pinnedListSchema } from "~/lib/pinned-list";
import {
	homePageSchema,
	homeWidgetSchema,
	MAX_HOME_PAGES,
	reportsColumnsSchema,
} from "~/lib/preferences";
import { type PermissionsObject, permissionsSchema } from "~/lib/types";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { patchPreferences, readPreferences } from "~/server/api/preferences";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import { invitations, roles, users } from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";
import { systemEmitter } from "~/server/services/systemEmitter";

export const userRouter = createTRPCRouter({
	getAll: protectedProcedure
		.input(z.object({ archived: z.boolean().optional() }).optional())
		.query(async ({ ctx, input }) => {
			const usersData = await ctx.db.query.users.findMany({
				where:
					input?.archived === undefined
						? undefined
						: eq(users.archived, input.archived),
				orderBy: (users, { asc }) => [asc(users.name)],
				with: { evaluator: true },
			});

			return usersData;
		}),

	getOne: protectedProcedure
		.input(z.object({ userId: z.string() }))
		.query(async ({ ctx, input }) => {
			const user = await ctx.db.query.users.findFirst({
				where: eq(users.id, input.userId),
			});

			if (!user) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${input.userId} not found`,
				});
			}

			return user;
		}),

	updateUser: permissionProcedure("settings:users:edit")
		.input(
			z.object({
				userId: z.string(),
				permissions: permissionsSchema.optional(),
				roleId: z.number().nullable().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const updateData: {
				permissions?: PermissionsObject;
				roleId?: number | null;
			} = {};

			if (input.permissions !== undefined)
				updateData.permissions = input.permissions;
			if (input.roleId !== undefined) updateData.roleId = input.roleId;

			if (Object.keys(updateData).length === 0) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "No data provided to update.",
				});
			}

			const existing = await ctx.db.query.users.findFirst({
				where: eq(users.id, input.userId),
			});
			const before: Record<string, unknown> = {};
			const after: Record<string, unknown> = {};
			for (const key of Object.keys(updateData)) {
				before[key] = existing?.[key as keyof typeof existing];
				after[key] = updateData[key as keyof typeof updateData];
			}
			setAuditDetail(ctx, diffValues(before, after));

			ctx.logger.info(input, "Updating user");

			await ctx.db
				.update(users)
				.set(updateData)
				.where(eq(users.id, input.userId));

			systemEmitter.emit("permissionChange", input.userId);
		}),

	updateUserArchiveStatus: permissionProcedure("settings:users:edit")
		.input(
			z.object({
				userId: z.string(),
				archived: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (ctx.session.user.id === input.userId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You cannot archive yourself.",
				});
			}

			ctx.logger.info(input, "Updating user archive status");

			await ctx.db
				.update(users)
				.set({
					archived: input.archived,
				})
				.where(eq(users.id, input.userId));
		}),

	createInvitation: permissionProcedure("settings:users:invite")
		.input(
			z.object({
				email: z.string().email(),
				permissions: permissionsSchema,
				roleId: z.number().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const role =
				input.roleId === undefined
					? null
					: await ctx.db.query.roles.findFirst({
							where: eq(roles.id, input.roleId),
							columns: { name: true },
						});
			setAuditDetail(ctx, {
				...input,
				roleName: role?.name ?? null,
				status: "pending",
			});

			ctx.logger.info(input, "Creating invitation");

			await ctx.db.insert(invitations).values({
				email: input.email,
				permissions: input.permissions,
				roleId: input.roleId,
			});

			try {
				await pyFetch(`/notifications/invite`, {
					method: "POST",
					session: ctx.headers,
					json: {
						invitee_email: input.email,
						inviter_name: ctx.session.user.name ?? ctx.session.user.email,
					},
				});
			} catch (error) {
				ctx.logger.error(error, "Failed to send invite email");
			}

			return {
				success: true,
				message: `Invitation created for ${input.email}`,
			};
		}),

	getPendingInvitations: protectedProcedure.query(async ({ ctx }) => {
		return await ctx.db.query.invitations.findMany({
			where: eq(invitations.status, "pending"),
			orderBy: (invitations, { desc }) => [desc(invitations.createdAt)],
		});
	}),

	deleteInvitation: permissionProcedure("settings:users:invite")
		.input(
			z.object({
				id: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const invitation = await ctx.db.query.invitations.findFirst({
				where: eq(invitations.id, input.id),
			});
			setAuditDetail(ctx, { ...input, deletedInvitation: invitation ?? null });

			ctx.logger.info(input, "Deleting invitation");

			return {
				success: await ctx.db
					.delete(invitations)
					.where(eq(invitations.id, input.id)),
			};
		}),

	setPhone: permissionProcedure("settings:users:edit")
		.input(
			z.object({
				userId: z.string(),
				phoneNumber: z
					.string()
					.regex(
						/^\+[1-9]\d{1,14}$/,
						"Must be E.164 format (e.g. +12125551234)",
					)
					.nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting user phone number",
			);
			await ctx.db
				.update(users)
				.set({ phoneNumber: input.phoneNumber })
				.where(eq(users.id, input.userId));
		}),

	setMaxClaimedReports: permissionProcedure("settings:users:edit")
		.input(
			z.object({
				userId: z.string(),
				maxClaimedReports: z.number().int().min(0).max(10).nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting max claimed reports",
			);
			await ctx.db
				.update(users)
				.set({ maxClaimedReports: input.maxClaimedReports })
				.where(eq(users.id, input.userId));
		}),

	setBlockedEvaluatorNpis: permissionProcedure("settings:users:edit")
		.input(
			z.object({
				userId: z.string(),
				npis: z.array(z.number()).nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.users.findFirst({
				where: eq(users.id, input.userId),
			});
			setAuditDetail(
				ctx,
				diffValues(existing?.blockedEvaluatorNpis ?? [], input.npis ?? []),
			);

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting blocked evaluator NPIs",
			);
			await ctx.db
				.update(users)
				.set({ blockedEvaluatorNpis: input.npis })
				.where(eq(users.id, input.userId));
		}),

	getSavedPlaces: protectedProcedure.query(async ({ ctx }) => {
		const userFromDb = await ctx.db.query.users.findFirst({
			where: eq(users.id, ctx.session.user.id),
		});

		if (!userFromDb) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: `User with ID ${ctx.session.user.id} not found`,
			});
		}

		const savedPlaces = JSON.parse(
			userFromDb.savedPlaces?.toString() || "{}",
		) as Record<string, { hash: string; index?: number }>;

		return savedPlaces;
	}),

	updateSavedPlaces: protectedProcedure
		.input(
			z.object({
				key: z.string(),
				clientId: z.number().optional(),
				hash: z.string(),
				index: z.number().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const userFromDb = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!userFromDb) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${ctx.session.user.id} not found`,
				});
			}

			const savedPlaces = JSON.parse(
				userFromDb.savedPlaces?.toString() || "{}",
			) as Record<string, string | { hash: string; index?: number }>;

			savedPlaces[input.key] = { hash: input.hash, index: input.index };

			await ctx.db
				.update(users)
				.set({
					savedPlaces: JSON.stringify(savedPlaces),
				})
				.where(eq(users.id, ctx.session.user.id));

			const updatedUser = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!updatedUser) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${ctx.session.user.id} not found`,
				});
			}

			const updatedSavedPlaces = JSON.parse(
				updatedUser.savedPlaces?.toString() || "{}",
			);

			return updatedSavedPlaces;
		}),

	deleteSavedPlace: protectedProcedure
		.input(z.object({ key: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const userFromDb = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!userFromDb) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${ctx.session.user.id} not found`,
				});
			}

			const savedPlaces = JSON.parse(
				userFromDb.savedPlaces?.toString() || "{}",
			);

			delete savedPlaces[input.key];

			await ctx.db
				.update(users)
				.set({
					savedPlaces: JSON.stringify(savedPlaces),
				})
				.where(eq(users.id, ctx.session.user.id));

			const updatedUser = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!updatedUser) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${ctx.session.user.id} not found`,
				});
			}

			const updatedSavedPlaces = JSON.parse(
				updatedUser.savedPlaces?.toString() || "{}",
			);

			return updatedSavedPlaces;
		}),

	getRecentClients: protectedProcedure.query(async ({ ctx }) => {
		const userFromDb = await ctx.db.query.users.findFirst({
			where: eq(users.id, ctx.session.user.id),
		});

		if (!userFromDb) return [];

		try {
			return (
				JSON.parse(userFromDb.recentClients ?? "[]") as Array<{
					hash: string;
					name: string;
				}>
			).slice(0, 10);
		} catch {
			return [];
		}
	}),

	trackClientView: protectedProcedure
		.input(
			z.object({ clientId: z.number(), hash: z.string(), name: z.string() }),
		)
		.mutation(async ({ ctx, input }) => {
			const userFromDb = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!userFromDb) return;

			let recent: Array<{ hash: string; name: string }> = [];
			try {
				recent = JSON.parse(userFromDb.recentClients ?? "[]");
			} catch {
				recent = [];
			}

			const deduped = recent.filter((c) => c.hash !== input.hash);
			const updated = [
				{ hash: input.hash, name: input.name },
				...deduped,
			].slice(0, 10);

			await ctx.db
				.update(users)
				.set({ recentClients: JSON.stringify(updated) })
				.where(eq(users.id, ctx.session.user.id));
		}),

	getHomeWidgets: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.homeWidgets ?? null;
	}),

	updateHomeWidgets: protectedProcedure
		.input(z.object({ widgets: z.array(homeWidgetSchema) }))
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(ctx, diffValues(prefs.homeWidgets ?? [], input.widgets));
			await patchPreferences(ctx.db, userId, { homeWidgets: input.widgets });
		}),

	/** Extra home pages the user saved; the main page is `getHomeWidgets`. */
	getHomePages: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.homePages ?? [];
	}),

	updateHomePages: protectedProcedure
		.input(z.object({ pages: z.array(homePageSchema).max(MAX_HOME_PAGES) }))
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(ctx, diffValues(prefs.homePages ?? [], input.pages));
			await patchPreferences(ctx.db, userId, { homePages: input.pages });
		}),

	getIssueListOrder: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.issueListOrder ?? null;
	}),

	updateIssueListOrder: protectedProcedure
		.input(z.object({ order: z.array(z.string()) }))
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(ctx, diffValues(prefs.issueListOrder ?? [], input.order));
			await patchPreferences(ctx.db, userId, { issueListOrder: input.order });
		}),

	getListFilters: protectedProcedure.query(async ({ ctx }) => {
		const userFromDb = await ctx.db.query.users.findFirst({
			where: eq(users.id, ctx.session.user.id),
		});

		return userFromDb?.listFilters ?? ({} as Record<string, string[]>);
	}),

	updateListFilters: protectedProcedure
		.input(
			z.object({
				key: z.string(),
				filters: z.array(z.string()),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const userFromDb = await ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
			});

			if (!userFromDb) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `User with ID ${ctx.session.user.id} not found`,
				});
			}

			const listFilters = userFromDb.listFilters ?? {};
			const previousFilters = listFilters[input.key] ?? [];
			listFilters[input.key] = input.filters;

			setAuditDetail(
				ctx,
				diffValues(
					{ key: input.key, filters: previousFilters },
					{ key: input.key, filters: input.filters },
				),
			);

			await ctx.db
				.update(users)
				.set({ listFilters })
				.where(eq(users.id, ctx.session.user.id));
		}),

	getPinnedList: protectedProcedure.query(async ({ ctx }) => {
		const userFromDb = await ctx.db.query.users.findFirst({
			where: eq(users.id, ctx.session.user.id),
		});

		return userFromDb?.pinnedList ?? null;
	}),

	setPinnedList: protectedProcedure
		.input(pinnedListSchema)
		.mutation(async ({ ctx, input }) => {
			await ctx.db
				.update(users)
				.set({ pinnedList: input })
				.where(eq(users.id, ctx.session.user.id));
		}),

	clearPinnedList: protectedProcedure.mutation(async ({ ctx }) => {
		await ctx.db
			.update(users)
			.set({ pinnedList: null })
			.where(eq(users.id, ctx.session.user.id));
	}),

	getDatabaseViews: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.databaseViews ?? {};
	}),

	// A view is saved as a JSON string so a new save replaces the old one
	// instead of merging into it key by key.
	setDatabaseView: protectedProcedure
		.input(
			z.object({
				table: z.enum(["questionnaires", "externalRecords", "appointments"]),
				view: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const prefs = await readPreferences(ctx.db, ctx.session.user.id);
			setAuditDetail(ctx, {
				table: input.table,
				previousView: prefs.databaseViews?.[input.table] ?? null,
				view: input.view,
			});
			await patchPreferences(ctx.db, ctx.session.user.id, {
				databaseViews: { [input.table]: input.view },
			});
		}),

	getReportsViews: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.reportsViews ?? null;
	}),

	setReportsViews: protectedProcedure
		.input(z.object({ views: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const prefs = await readPreferences(ctx.db, ctx.session.user.id);
			setAuditDetail(ctx, {
				previousViews: prefs.reportsViews ?? null,
				views: input.views,
			});
			await patchPreferences(ctx.db, ctx.session.user.id, {
				reportsViews: input.views,
			});
		}),

	getReportsColumns: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return prefs.reportsColumns ?? null;
	}),

	setReportsColumns: protectedProcedure
		.input(reportsColumnsSchema)
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(
				ctx,
				diffValues(prefs.reportsColumns ?? { order: [], hidden: [] }, input),
			);
			await patchPreferences(ctx.db, userId, { reportsColumns: input });
		}),

	getHeaderPreferences: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return {
			desktop: prefs.headerItems?.desktop ?? [],
			mobile: prefs.headerItems?.mobile ?? [],
		};
	}),

	updateHeaderPreferences: protectedProcedure
		.input(
			z.object({
				surface: z.enum(["desktop", "mobile"]),
				hiddenItems: z.array(z.string()),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(
				ctx,
				diffValues(
					{
						surface: input.surface,
						hiddenItems: prefs.headerItems?.[input.surface] ?? [],
					},
					{ surface: input.surface, hiddenItems: input.hiddenItems },
				),
			);
			await patchPreferences(ctx.db, userId, {
				headerItems: { [input.surface]: input.hiddenItems },
			});
		}),

	getClientCardFields: protectedProcedure.query(async ({ ctx }) => {
		const prefs = await readPreferences(ctx.db, ctx.session.user.id);
		return mergeClientCardFields(prefs.clientCardFields);
	}),

	updateClientCardFields: protectedProcedure
		.input(z.object({ fields: z.array(z.enum(CLIENT_CARD_FIELD_IDS)) }))
		.mutation(async ({ ctx, input }) => {
			const userId = ctx.session.user.id;
			const prefs = await readPreferences(ctx.db, userId);
			setAuditDetail(
				ctx,
				diffValues(mergeClientCardFields(prefs.clientCardFields), input.fields),
			);
			await patchPreferences(ctx.db, userId, {
				clientCardFields: input.fields,
			});
		}),

	getChangelogMarker: protectedProcedure.query(async ({ ctx }) => {
		const userFromDb = await ctx.db.query.users.findFirst({
			where: eq(users.id, ctx.session.user.id),
		});

		return userFromDb?.lastSeenChangelogMarker ?? null;
	}),

	markChangelogSeen: protectedProcedure
		.input(z.object({ marker: z.string() }))
		.mutation(async ({ ctx, input }) => {
			if (ctx.session.user.isImpersonating) return;

			await ctx.db
				.update(users)
				.set({ lastSeenChangelogMarker: input.marker })
				.where(eq(users.id, ctx.session.user.id));
		}),
});
