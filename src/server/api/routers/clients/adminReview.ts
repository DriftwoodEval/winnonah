import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { env } from "~/env";
import {
	buildReviewBlock,
	extractTextFromContent,
	findDefaultInsertAt,
	mergeNotesContent,
} from "~/lib/notes-merge";
import { earliestReminderDate, hasPermission } from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	sameNoteContent,
	shouldSnapshotHistory,
} from "~/server/api/note-changes";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	adminReview,
	adminReviewClaimHistory,
	adminReviewHistory,
	clients,
	notes,
	roles,
	users,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";
import { saveNoteInternal } from "./notes";

export const adminReviewRouter = createTRPCRouter({
	getByClientId: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input: clientId }) => {
			const review = await ctx.db.query.adminReview.findFirst({
				where: eq(adminReview.clientId, clientId),
			});
			return review ?? null;
		}),

	update: permissionProcedure("clients:admin:review")
		.input(
			z.object({
				clientId: z.number(),
				contentJson: z.any(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ clientId: input.clientId, updatedBy: ctx.session.user.email },
				"Updating admin review",
			);

			await ctx.db.transaction(async (tx) => {
				const current = await tx.query.adminReview.findFirst({
					where: eq(adminReview.clientId, input.clientId),
				});

				if (!current) {
					await tx.insert(adminReview).values({
						clientId: input.clientId,
						content: input.contentJson,
						enabled: true,
						updatedBy: ctx.session.user.email,
					});
					return;
				}

				if (sameNoteContent(current.content, input.contentJson)) return;

				if (
					shouldSnapshotHistory(current, ctx.session.user.email) &&
					current.content !== null
				) {
					await tx.insert(adminReviewHistory).values({
						reviewId: current.clientId,
						content: current.content,
						updatedBy: current.updatedBy,
					});
				}

				await tx
					.update(adminReview)
					.set({
						content: input.contentJson,
						updatedBy: ctx.session.user.email,
					})
					.where(eq(adminReview.clientId, input.clientId));
			});

			return { success: true };
		}),

	setEnabled: permissionProcedure("clients:admin:review")
		.input(
			z.object({
				clientId: z.number(),
				enabled: z.boolean(),
				// "YYYY-MM-DD". Only kept while the review is off.
				remindOn: z.string().date().nullish(),
				// Who the review is assigned to when the reminder fires.
				remindUserEmail: z.string().email().nullish(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting admin review enabled",
			);

			if (!input.enabled && input.remindOn) {
				if (input.remindOn < earliestReminderDate()) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "The reminder date must be after today.",
					});
				}
				if (!input.remindUserEmail) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Choose who the reminder goes to.",
					});
				}
				// The recipient must be an active user who can work admin reviews.
				const [recipient] = await ctx.db
					.select({
						permissions: users.permissions,
						rolePermissions: roles.permissions,
					})
					.from(users)
					.leftJoin(roles, eq(users.roleId, roles.id))
					.where(
						and(
							eq(users.email, input.remindUserEmail),
							eq(users.archived, false),
						),
					)
					.limit(1);
				const canReview =
					!!recipient &&
					hasPermission(
						{ ...recipient.rolePermissions, ...recipient.permissions },
						"clients:admin:review",
					);
				if (!canReview) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "That user can't be assigned admin reviews.",
					});
				}
			}

			const current = await ctx.db.query.adminReview.findFirst({
				where: eq(adminReview.clientId, input.clientId),
			});

			const remindOn = input.enabled ? null : (input.remindOn ?? null);
			const remindUserEmail = remindOn ? (input.remindUserEmail ?? null) : null;
			const remindSetBy = remindOn ? (ctx.session.user.email ?? null) : null;
			let claimedBy: string | null = null;

			if (current) {
				const updates: Partial<typeof adminReview.$inferInsert> = {
					enabled: input.enabled,
					remindOn,
					remindUserEmail,
					remindSetBy,
				};
				if (input.enabled && !current.claimedUserEmail) {
					claimedBy = ctx.session.user.email ?? null;
					updates.claimedUserEmail = claimedBy;
				}
				if (input.enabled) {
					updates.submittedToNotesAt = null;
				}
				await ctx.db
					.update(adminReview)
					.set(updates)
					.where(eq(adminReview.clientId, input.clientId));
			} else {
				claimedBy = input.enabled ? (ctx.session.user.email ?? null) : null;
				await ctx.db.insert(adminReview).values({
					clientId: input.clientId,
					enabled: input.enabled,
					remindOn,
					remindUserEmail,
					remindSetBy,
					claimedUserEmail: claimedBy,
					updatedBy: ctx.session.user.email,
				});
			}

			if (claimedBy) {
				await ctx.db.insert(adminReviewClaimHistory).values({
					reviewId: input.clientId,
					userEmail: claimedBy,
					setBy: ctx.session.user.email,
				});
			}

			setAuditDetail(ctx, {
				enabled: input.enabled,
				autoClaimedFor: claimedBy,
				clearedSubmittedToNotes: input.enabled && !!current?.submittedToNotesAt,
				createdReview: !current,
			});

			return { success: true };
		}),

	setWaiting: permissionProcedure("clients:admin:review")
		.input(z.object({ clientId: z.number(), waiting: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting admin review waiting",
			);

			await ctx.db
				.update(adminReview)
				.set({ waiting: input.waiting })
				.where(eq(adminReview.clientId, input.clientId));

			return { success: true };
		}),

	setClaim: permissionProcedure("clients:admin:review")
		.input(z.object({ clientId: z.number(), userEmail: z.string().email() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, claimedBy: ctx.session.user.email },
				"Setting admin review claim",
			);

			await ctx.db.transaction(async (tx) => {
				await tx
					.update(adminReview)
					.set({ claimedUserEmail: input.userEmail })
					.where(eq(adminReview.clientId, input.clientId));

				await tx.insert(adminReviewClaimHistory).values({
					reviewId: input.clientId,
					userEmail: input.userEmail,
					setBy: ctx.session.user.email,
				});
			});

			if (
				input.userEmail !== ctx.session.user.email &&
				env.NODE_ENV === "production"
			) {
				try {
					const client = await ctx.db.query.clients.findFirst({
						where: eq(clients.id, input.clientId),
						columns: { fullName: true, hash: true },
					});

					const clientUrl = client?.hash
						? `https://${env.NEXT_PUBLIC_APP_DOMAIN}/clients/${client.hash}?tab=admin-review`
						: null;

					// Not awaited: the claim is already saved, so the user shouldn't
					// wait for the notification to send.
					void pyFetch(`/notifications/admin-review-claimed`, {
						method: "POST",
						session: ctx.headers,
						json: {
							user_email: input.userEmail,
							client_name: client?.fullName ?? "Unknown Client",
							claimer_name: ctx.session.user.name ?? ctx.session.user.email,
							client_url: clientUrl,
						},
					}).catch((error) =>
						ctx.logger.error(
							error,
							"Failed to send admin review claim notification",
						),
					);
				} catch (error) {
					ctx.logger.error(
						error,
						"Failed to send admin review claim notification",
					);
				}
			}

			return { success: true };
		}),

	getHistory: protectedProcedure
		.input(z.object({ reviewId: z.number() }))
		.query(async ({ ctx, input }) => {
			const history = await ctx.db
				.select({
					id: adminReviewHistory.id,
					content: adminReviewHistory.content,
					updatedBy: adminReviewHistory.updatedBy,
					createdAt: adminReviewHistory.createdAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(adminReviewHistory)
				.leftJoin(users, eq(adminReviewHistory.updatedBy, users.email))
				.where(eq(adminReviewHistory.reviewId, input.reviewId))
				.orderBy(desc(adminReviewHistory.createdAt));

			const current = await ctx.db
				.select({
					id: adminReview.clientId,
					content: adminReview.content,
					updatedBy: adminReview.updatedBy,
					createdAt: adminReview.updatedAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(adminReview)
				.leftJoin(users, eq(adminReview.updatedBy, users.email))
				.where(eq(adminReview.clientId, input.reviewId))
				.limit(1);

			if (!current[0]) return [];

			const currentVersion = {
				...current[0],
				id: -1,
				isCurrent: true,
			};

			return [currentVersion, ...history];
		}),

	getClaimHistory: permissionProcedure("clients:admin:review")
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const setByUsers = alias(users, "set_by_users");

			return ctx.db
				.select({
					id: adminReviewClaimHistory.id,
					userEmail: adminReviewClaimHistory.userEmail,
					userName: users.name,
					userImage: users.image,
					setBy: adminReviewClaimHistory.setBy,
					setByName: setByUsers.name,
					createdAt: adminReviewClaimHistory.createdAt,
				})
				.from(adminReviewClaimHistory)
				.leftJoin(users, eq(adminReviewClaimHistory.userEmail, users.email))
				.leftJoin(
					setByUsers,
					eq(adminReviewClaimHistory.setBy, setByUsers.email),
				)
				.where(eq(adminReviewClaimHistory.reviewId, input.clientId))
				.orderBy(desc(adminReviewClaimHistory.createdAt));
		}),

	submitToNotes: permissionProcedure("clients:admin:review")
		.input(
			z.object({
				clientId: z.number(),
				insertAt: z.number().int().min(0).optional(),
			}),
		)
		.mutation(async ({ ctx, input: { clientId, insertAt } }) => {
			ctx.logger.info(
				{ clientId, insertAt, submittedBy: ctx.session.user.email },
				"Submitting admin review to notes",
			);

			const review = await ctx.db.query.adminReview.findFirst({
				where: eq(adminReview.clientId, clientId),
			});

			if (review?.submittedToNotesAt) {
				return {
					success: false,
					reason: "Review has already been submitted to notes",
				};
			}

			if (!review?.content) {
				return { success: false, reason: "No review content to submit" };
			}

			const reviewContent = review.content as JSONContent;
			const reviewText = extractTextFromContent(reviewContent);
			if (!reviewText.trim()) {
				return { success: false, reason: "Review content is empty" };
			}

			const reviewBlock = buildReviewBlock(reviewContent, reviewText);

			const existingNote = await ctx.db.query.notes.findFirst({
				where: eq(notes.clientId, clientId),
			});

			const existingContent = (existingNote?.content as JSONContent | null) ?? {
				type: "doc",
				content: [],
			};

			const resolvedInsertAt =
				insertAt ?? findDefaultInsertAt(existingContent.content ?? []);

			const finalContent = mergeNotesContent(
				existingContent,
				reviewBlock,
				resolvedInsertAt,
			);

			await saveNoteInternal(ctx, { clientId, contentJson: finalContent });

			await ctx.db
				.update(adminReview)
				.set({ submittedToNotesAt: new Date(), enabled: false })
				.where(eq(adminReview.clientId, clientId));

			setAuditDetail(ctx, {
				insertAt: resolvedInsertAt,
				reviewTextLength: reviewText.length,
				createdNote: !existingNote,
				enabled: false,
			});

			return { success: true };
		}),

	getAllEnabled: permissionProcedure("clients:admin:review").query(
		async ({ ctx }) => {
			return ctx.db
				.select({
					clientId: clients.id,
					clientName: clients.fullName,
					clientHash: clients.hash,
					claimedUserEmail: adminReview.claimedUserEmail,
					claimedUserName: users.name,
					waiting: adminReview.waiting,
				})
				.from(adminReview)
				.innerJoin(clients, eq(adminReview.clientId, clients.id))
				.leftJoin(users, eq(adminReview.claimedUserEmail, users.email))
				.where(
					and(
						eq(adminReview.enabled, true),
						isNull(adminReview.submittedToNotesAt),
					),
				)
				.orderBy(desc(adminReview.updatedAt), asc(clients.fullName));
		},
	),

	getMyClaimedClients: protectedProcedure.query(async ({ ctx }) => {
		if (!ctx.session.user.email) return [];

		return ctx.db
			.select({
				clientId: clients.id,
				clientName: clients.fullName,
				clientHash: clients.hash,
				waiting: adminReview.waiting,
			})
			.from(adminReview)
			.innerJoin(clients, eq(adminReview.clientId, clients.id))
			.where(
				and(
					eq(adminReview.claimedUserEmail, ctx.session.user.email),
					eq(adminReview.enabled, true),
					isNull(adminReview.submittedToNotesAt),
				),
			)
			.orderBy(desc(adminReview.updatedAt), asc(clients.fullName));
	}),
});
