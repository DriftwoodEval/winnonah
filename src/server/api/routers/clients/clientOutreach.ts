import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { subYears } from "date-fns";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { invalidateCache } from "~/lib/cache";
import { FAILURE_RESOLVED_AT } from "~/lib/failures";
import { appendMissingLines, extractTextFromContent } from "~/lib/notes-merge";
import { formatInBusinessTime, localDateToDateOnly } from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	CACHE_KEY_DROP_LIST,
	CACHE_KEY_POSSIBLE_PRIVATE_PAY,
} from "~/server/api/routers/clients/clientCacheKeys";
import { saveNoteInternal } from "~/server/api/routers/clients/notes";
import {
	assertPermission,
	assertPermissionOrBabyNetLimited,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clients,
	failures,
	notes,
	specialAccommodationsNotices,
} from "~/server/db/schema";

// Outreach logging and the actions that resolve client issues. Merged into
// `clientRouter` in client.ts, so callers still use `api.client.<name>`.
export const clientOutreachRouter = createTRPCRouter({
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
});
