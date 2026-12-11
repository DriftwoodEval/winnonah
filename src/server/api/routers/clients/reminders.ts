import { asc, desc, eq } from "drizzle-orm";
import z from "zod";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
	appointmentReminderSettings,
	appointments,
	clients,
	reminderLogs,
	reminderReplies,
	reminderTemplates,
} from "~/server/db/schema";

export const reminderRouter = createTRPCRouter({
	getSettings: protectedProcedure.query(async ({ ctx }) => {
		const settings = await ctx.db
			.select()
			.from(appointmentReminderSettings)
			.limit(1);
		return settings[0] ?? null;
	}),

	updateSettings: protectedProcedure
		.input(
			z.object({
				quietWindowStart: z.string().optional(),
				quietWindowEnd: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db
				.select()
				.from(appointmentReminderSettings)
				.limit(1);
			setAuditDetail(ctx, diffValues(existing[0] ?? {}, input));

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Updating reminder settings",
			);
			return await ctx.db
				.insert(appointmentReminderSettings)
				.values({ id: 1, ...input })
				.onDuplicateKeyUpdate({ set: input });
		}),

	getTemplates: protectedProcedure.query(({ ctx }) => {
		return ctx.db
			.select()
			.from(reminderTemplates)
			.orderBy(asc(reminderTemplates.name));
	}),

	upsertTemplate: protectedProcedure
		.input(
			z.object({
				id: z.number().optional(),
				name: z.string(),
				triggerKeyword: z.string().optional().nullable(),
				triggerDaEval: z.enum(["EVAL", "DA", "DAEVAL"]).optional().nullable(),
				triggerLocationKey: z.array(z.string()).optional().nullable(),
				minAgeYears: z.number().int().min(0).optional().nullable(),
				maxAgeYears: z.number().int().min(0).optional().nullable(),
				messageTemplate: z.string(),
				confirmationReply: z.string().optional().nullable(),
				sendOffsetHours: z.number().min(1),
				isActive: z.boolean(),
				isNoReplyFollowUp: z.boolean(),
				isConfirmedFollowUp: z.boolean(),
				isEiReminder: z.boolean(),
				isInterpreterReminder: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const { id, ...data } = input;

			if (id) {
				const existing = await ctx.db.query.reminderTemplates.findFirst({
					where: eq(reminderTemplates.id, id),
				});
				setAuditDetail(ctx, diffValues(existing ?? {}, data));
			}

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Upserting reminder template",
			);
			if (id) {
				return await ctx.db
					.update(reminderTemplates)
					.set(data)
					.where(eq(reminderTemplates.id, id));
			}
			return await ctx.db.insert(reminderTemplates).values(data);
		}),

	deleteTemplate: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.reminderTemplates.findFirst({
				where: eq(reminderTemplates.id, input.id),
			});
			setAuditDetail(ctx, { id: input.id, deleted: existing ?? null });

			ctx.logger.info(
				{ ...input, deletedBy: ctx.session.user.email },
				"Deleting reminder template",
			);
			return ctx.db
				.delete(reminderTemplates)
				.where(eq(reminderTemplates.id, input.id));
		}),

	getLogs: protectedProcedure
		.input(
			z.object({
				limit: z.number().default(50),
				offset: z.number().default(0),
			}),
		)
		.query(async ({ ctx, input }) => {
			return ctx.db
				.select({
					id: reminderLogs.id,
					sentAt: reminderLogs.sentAt,
					clientFirstName: clients.firstName,
					clientLastName: clients.lastName,
					clientHash: clients.hash,
					clientId: reminderLogs.clientId,
					appointmentStart: appointments.startTime,
					templateName: reminderTemplates.name,
				})
				.from(reminderLogs)
				.innerJoin(clients, eq(reminderLogs.clientId, clients.id))
				.innerJoin(
					appointments,
					eq(reminderLogs.appointmentId, appointments.id),
				)
				.innerJoin(
					reminderTemplates,
					eq(reminderLogs.reminderTemplateId, reminderTemplates.id),
				)
				.orderBy(desc(reminderLogs.sentAt))
				.limit(input.limit)
				.offset(input.offset);
		}),

	getReplyLogs: protectedProcedure
		.input(
			z.object({
				limit: z.number().default(50),
				offset: z.number().default(0),
			}),
		)
		.query(async ({ ctx, input }) => {
			return ctx.db
				.select({
					id: reminderReplies.id,
					receivedAt: reminderReplies.receivedAt,
					clientFirstName: clients.firstName,
					clientLastName: clients.lastName,
					clientHash: clients.hash,
					clientId: reminderReplies.clientId,
					appointmentStart: appointments.startTime,
					incomingText: reminderReplies.incomingText,
					isConfirmation: reminderReplies.isConfirmation,
					confirmationReplyText: reminderReplies.confirmationReplyText,
				})
				.from(reminderReplies)
				.innerJoin(clients, eq(reminderReplies.clientId, clients.id))
				.innerJoin(
					appointments,
					eq(reminderReplies.appointmentId, appointments.id),
				)
				.orderBy(desc(reminderReplies.receivedAt))
				.limit(input.limit)
				.offset(input.offset);
		}),
});
