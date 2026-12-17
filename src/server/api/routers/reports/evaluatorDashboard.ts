import { EventEmitter } from "node:events";
import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { addWeeks } from "date-fns";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { extractTextFromTipTap } from "~/lib/diff-utils";
import {
	dateOnlyToLocalDate,
	evaluatorFirstName,
	formatInBusinessTime,
	hasPermission,
	localDateToDateOnly,
} from "~/lib/utils";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import {
	sameNoteContent,
	shouldSnapshotHistory,
} from "~/server/api/note-changes";
import {
	type Context,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointmentNoteHistory,
	appointmentNotes,
	appointments,
	clients,
	evaluators,
	users,
	workSummaryConfig,
} from "~/server/db/schema";

const apptNoteEmitter = new EventEmitter();
apptNoteEmitter.setMaxListeners(100);

async function resolveViewMode(
	ctx: Context & { session: NonNullable<Context["session"]> },
): Promise<"admin" | "evaluator"> {
	if (hasPermission(ctx.session.user.permissions, "evaluator-dashboard:admin"))
		return "admin";

	const ev = await ctx.db.query.evaluators.findFirst({
		where: and(
			eq(evaluators.email, ctx.session.user.email ?? ""),
			eq(evaluators.evaluatorDashboard, true),
		),
		columns: { npi: true },
	});
	if (ev) return "evaluator";

	throw new TRPCError({ code: "UNAUTHORIZED" });
}

async function getDashboardConfig(ctx: { db: Context["db"] }) {
	const [config, evaluator] = await Promise.all([
		ctx.db.query.workSummaryConfig.findFirst(),
		ctx.db.query.evaluators.findFirst({
			where: eq(evaluators.evaluatorDashboard, true),
			columns: { providerName: true },
		}),
	]);
	const firstName = evaluator
		? evaluatorFirstName(evaluator.providerName)
		: null;
	return {
		dueDateWeeks: config?.evaluatorDashboardDueDateWeeks ?? 4,
		showMarkComplete: config?.evaluatorDashboardShowMarkComplete ?? true,
		evaluatorFirstName: firstName,
	};
}

// Date-only due date: the override, else the last task (or appointment) date
// plus the configured number of weeks.
function computeEffectiveDueDate(
	row: {
		lastTaskCompletedDate: string | null;
		dueDateOverride: string | null;
		startTime: Date;
	},
	dueDateWeeks: number,
): string {
	// lastTaskCompletedDate/dueDateOverride are date-only columns (no
	// timezone); startTime is a true UTC instant, so its business-local
	// calendar day is the appointment's actual date as staff experienced it.
	const baseDateOnly =
		row.lastTaskCompletedDate ??
		formatInBusinessTime(row.startTime, "yyyy-MM-dd");
	const base = dateOnlyToLocalDate(baseDateOnly) as Date;
	// Sent as a date-only string so the browser doesn't shift the day by the
	// server/browser timezone difference.
	return (
		row.dueDateOverride ??
		(localDateToDateOnly(addWeeks(base, dueDateWeeks)) as string)
	);
}

// A row is past due once its due day has ended.
function isPastDue(effectiveDueDate: string): boolean {
	return effectiveDueDate < formatInBusinessTime(new Date(), "yyyy-MM-dd");
}

// Evaluators can't change a row once it is past due or locked by an admin. Admins always can.
async function assertEditable(
	ctx: { db: Context["db"] },
	viewMode: "admin" | "evaluator",
	appointmentId: string,
) {
	if (viewMode === "admin") return;
	const [row, config] = await Promise.all([
		ctx.db.query.appointments.findFirst({
			where: eq(appointments.id, appointmentId),
			columns: {
				startTime: true,
				lastTaskCompletedDate: true,
				dueDateOverride: true,
				evaluatorDashboardLocked: true,
			},
		}),
		getDashboardConfig(ctx),
	]);
	if (!row) throw new TRPCError({ code: "NOT_FOUND" });
	if (
		row.evaluatorDashboardLocked ||
		isPastDue(computeEffectiveDueDate(row, config.dueDateWeeks))
	)
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "This report is locked and can no longer be edited.",
		});
}

async function getDashboardEvaluatorEmail(ctx: {
	db: Context["db"];
}): Promise<string | null> {
	const ev = await ctx.db.query.evaluators.findFirst({
		where: eq(evaluators.evaluatorDashboard, true),
		columns: { email: true },
	});
	return ev?.email ?? null;
}

async function saveAppointmentNoteInternal(
	ctx: {
		db: Context["db"];
		session: { user: { email?: string | null } };
		logger: Context["logger"];
	},
	input: { appointmentId: string; contentJson?: JSONContent | string | null },
) {
	const changed = await ctx.db.transaction(async (tx) => {
		const current = await tx.query.appointmentNotes.findFirst({
			where: eq(appointmentNotes.appointmentId, input.appointmentId),
		});

		if (!current) {
			await tx.insert(appointmentNotes).values({
				appointmentId: input.appointmentId,
				content: input.contentJson ?? null,
				updatedBy: ctx.session.user.email,
			});
			return true;
		}

		const newContent =
			input.contentJson !== undefined
				? input.contentJson
				: (current.content as JSONContent | null);

		if (sameNoteContent(current.content, newContent)) return false;

		if (shouldSnapshotHistory(current, ctx.session.user.email)) {
			await tx.insert(appointmentNoteHistory).values({
				noteId: current.appointmentId,
				content: current.content as JSONContent,
				updatedBy: current.updatedBy,
			});
		} else {
			ctx.logger.info(
				{ appointmentId: input.appointmentId },
				"Skipping history log (squash edit)",
			);
		}

		await tx
			.update(appointmentNotes)
			.set({ content: newContent, updatedBy: ctx.session.user.email })
			.where(eq(appointmentNotes.appointmentId, input.appointmentId));

		return true;
	});

	if (changed) {
		const updated = await ctx.db.query.appointmentNotes.findFirst({
			where: eq(appointmentNotes.appointmentId, input.appointmentId),
		});
		if (updated) {
			apptNoteEmitter.emit("noteUpdate", {
				appointmentId: updated.appointmentId,
				contentJson: updated.content as JSONContent | null,
			});
		}
	}

	return { success: true };
}

export const evaluatorDashboardRouter = createTRPCRouter({
	getConfig: protectedProcedure.query(async ({ ctx }) => {
		await resolveViewMode(ctx);
		return getDashboardConfig(ctx);
	}),

	setConfig: permissionProcedure("settings:evaluators")
		.input(
			z.object({
				dueDateWeeks: z.number().int().min(0).max(52),
				showMarkComplete: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.workSummaryConfig.findFirst();
			setAuditDetail(
				ctx,
				diffValues(
					{
						dueDateWeeks: existing?.evaluatorDashboardDueDateWeeks,
						showMarkComplete: existing?.evaluatorDashboardShowMarkComplete,
					},
					input,
				),
			);

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Updating evaluator dashboard config",
			);
			await ctx.db
				.insert(workSummaryConfig)
				.values({
					id: 1,
					evaluatorDashboardDueDateWeeks: input.dueDateWeeks,
					evaluatorDashboardShowMarkComplete: input.showMarkComplete,
					appointmentDurationDefaults: {},
				})
				.onDuplicateKeyUpdate({
					set: {
						evaluatorDashboardDueDateWeeks: input.dueDateWeeks,
						evaluatorDashboardShowMarkComplete: input.showMarkComplete,
					},
				});
		}),

	getAppointments: protectedProcedure
		.input(
			z.object({
				tab: z.enum(["active", "archived"]).default("active"),
				preview: z.boolean().default(false),
			}),
		)
		.query(async ({ ctx, input }) => {
			const resolvedMode = await resolveViewMode(ctx);
			const viewMode =
				input.preview && resolvedMode === "admin" ? "evaluator" : resolvedMode;
			const config = await getDashboardConfig(ctx);

			const dashboardEvaluator = await ctx.db.query.evaluators.findFirst({
				where: eq(evaluators.evaluatorDashboard, true),
				columns: { npi: true },
			});

			if (!dashboardEvaluator) return [];

			const baseConditions = [
				eq(appointments.evaluatorNpi, dashboardEvaluator.npi),
				eq(appointments.cancelled, false),
				eq(appointments.rescheduled, false),
				eq(appointments.placeholder, false),
				eq(appointments.billingOnly, false),
			];

			if (viewMode === "evaluator") {
				baseConditions.push(isNull(appointments.evaluatorDashboardArchivedAt));
				baseConditions.push(isNull(appointments.reportCompletedAt));
			} else if (input.tab === "active") {
				baseConditions.push(isNull(appointments.evaluatorDashboardArchivedAt));
			} else {
				// admin archived tab: only archived rows
				baseConditions.push(
					isNotNull(appointments.evaluatorDashboardArchivedAt),
				);
			}

			const completedByEvaluator = alias(evaluators, "completed_by_evaluator");

			const rows = await ctx.db
				.select({
					id: appointments.id,
					startTime: appointments.startTime,
					daEval: appointments.daEval,
					asdAdhd: appointments.asdAdhd,
					clientFullName: clients.fullName,
					clientHash: clients.hash,
					lastTaskCompletedDate: appointments.lastTaskCompletedDate,
					dueDateOverride: appointments.dueDateOverride,
					lockedByAdmin: appointments.evaluatorDashboardLocked,
					reportCompletedAt: appointments.reportCompletedAt,
					reportCompletedByName: completedByEvaluator.providerName,
					evaluatorDashboardArchivedAt:
						appointments.evaluatorDashboardArchivedAt,
					noteContent: appointmentNotes.content,
				})
				.from(appointments)
				.innerJoin(clients, eq(appointments.clientId, clients.id))
				.leftJoin(
					appointmentNotes,
					eq(appointmentNotes.appointmentId, appointments.id),
				)
				.leftJoin(
					completedByEvaluator,
					eq(completedByEvaluator.email, appointments.reportCompletedByEmail),
				)
				.where(and(...baseConditions))
				.orderBy(appointments.startTime);

			return rows.map((row) => {
				const effectiveDueDate = computeEffectiveDueDate(
					row,
					config.dueDateWeeks,
				);

				const raw = row.noteContent;
				const noteContent =
					typeof raw === "string"
						? raw
						: raw && typeof raw === "object" && "content" in (raw as object)
							? extractTextFromTipTap(raw as JSONContent).trim()
							: (raw as string | null);

				return {
					...row,
					noteContent,
					effectiveDueDate,
					isAdmin: viewMode === "admin",
					// Evaluators see past due and admin-locked rows grayed out and
					// read-only.
					locked:
						viewMode === "evaluator" &&
						(row.lockedByAdmin || isPastDue(effectiveDueDate)),
				};
			});
		}),

	saveNote: protectedProcedure
		.input(
			z.object({
				appointmentId: z.string(),
				contentJson: z.union([z.string(), z.custom<JSONContent>()]).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const viewMode = await resolveViewMode(ctx);
			await assertEditable(ctx, viewMode, input.appointmentId);
			return saveAppointmentNoteInternal(ctx, input);
		}),

	onNoteUpdate: protectedProcedure
		.input(z.string())
		.subscription(async function* ({ input: appointmentId, ctx, signal }) {
			await resolveViewMode(ctx);

			const eventQueue: Array<{
				appointmentId: string;
				contentJson: JSONContent | null;
			}> = [];
			let resolveNext: (() => void) | null = null;

			const onUpdate = (data: {
				appointmentId: string;
				contentJson: JSONContent | null;
			}) => {
				if (data.appointmentId === appointmentId) {
					eventQueue.push(data);
					if (resolveNext) {
						resolveNext();
						resolveNext = null;
					}
				}
			};

			apptNoteEmitter.on("noteUpdate", onUpdate);

			try {
				while (!signal?.aborted) {
					if (eventQueue.length === 0) {
						await new Promise<void>((resolve) => {
							resolveNext = resolve;
							signal?.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
					}
					while (eventQueue.length > 0) {
						const event = eventQueue.shift();
						if (event) yield event;
					}
				}
			} finally {
				apptNoteEmitter.off("noteUpdate", onUpdate);
			}
		}),

	getNoteHistory: protectedProcedure
		.input(z.object({ appointmentId: z.string() }))
		.query(async ({ ctx, input }) => {
			await resolveViewMode(ctx);

			const history = await ctx.db
				.select({
					id: appointmentNoteHistory.id,
					content: appointmentNoteHistory.content,
					updatedBy: appointmentNoteHistory.updatedBy,
					createdAt: appointmentNoteHistory.createdAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(appointmentNoteHistory)
				.leftJoin(users, eq(appointmentNoteHistory.updatedBy, users.email))
				.where(eq(appointmentNoteHistory.noteId, input.appointmentId))
				.orderBy(desc(appointmentNoteHistory.createdAt));

			const current = await ctx.db
				.select({
					id: appointmentNotes.appointmentId,
					content: appointmentNotes.content,
					updatedBy: appointmentNotes.updatedBy,
					createdAt: appointmentNotes.updatedAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(appointmentNotes)
				.leftJoin(users, eq(appointmentNotes.updatedBy, users.email))
				.where(eq(appointmentNotes.appointmentId, input.appointmentId))
				.limit(1);

			if (!current[0]) return history;

			return [{ ...current[0], isCurrent: true }, ...history];
		}),

	setLastTaskCompletedDate: permissionProcedure("evaluator-dashboard:admin")
		.input(
			z.object({
				appointmentId: z.string(),
				date: z.string().date().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting last task completed date",
			);
			await ctx.db
				.update(appointments)
				.set({ lastTaskCompletedDate: input.date })
				.where(eq(appointments.id, input.appointmentId));
		}),

	setDueDateOverride: permissionProcedure("evaluator-dashboard:admin")
		.input(
			z.object({
				appointmentId: z.string(),
				date: z.string().date().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting due date override",
			);
			await ctx.db
				.update(appointments)
				.set({ dueDateOverride: input.date })
				.where(eq(appointments.id, input.appointmentId));
		}),

	markReportComplete: protectedProcedure
		.input(z.object({ appointmentId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const viewMode = await resolveViewMode(ctx);
			await assertEditable(ctx, viewMode, input.appointmentId);
			const evaluatorEmail = await getDashboardEvaluatorEmail(ctx);
			ctx.logger.info(
				{ ...input, completedBy: evaluatorEmail },
				"Marking report complete",
			);
			const completedAt = new Date();
			setAuditDetail(ctx, {
				...input,
				completedByEmail: evaluatorEmail,
				completedAt: completedAt.toISOString(),
			});
			await ctx.db
				.update(appointments)
				.set({
					reportCompletedAt: completedAt,
					reportCompletedByEmail: evaluatorEmail,
				})
				.where(eq(appointments.id, input.appointmentId));
		}),

	unmarkReportComplete: permissionProcedure("evaluator-dashboard:admin")
		.input(z.object({ appointmentId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Unmarking report complete",
			);
			await ctx.db
				.update(appointments)
				.set({ reportCompletedAt: null, reportCompletedByEmail: null })
				.where(eq(appointments.id, input.appointmentId));
		}),

	setLocked: permissionProcedure("evaluator-dashboard:admin")
		.input(z.object({ appointmentId: z.string(), locked: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting evaluator dashboard row locked",
			);
			await ctx.db
				.update(appointments)
				.set({ evaluatorDashboardLocked: input.locked })
				.where(eq(appointments.id, input.appointmentId));
		}),

	archiveRow: permissionProcedure("evaluator-dashboard:admin")
		.input(z.object({ appointmentId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, archivedBy: ctx.session.user.email },
				"Archiving evaluator dashboard row",
			);
			await ctx.db
				.update(appointments)
				.set({ evaluatorDashboardArchivedAt: new Date() })
				.where(eq(appointments.id, input.appointmentId));
		}),

	unarchiveRow: permissionProcedure("evaluator-dashboard:admin")
		.input(z.object({ appointmentId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, unarchivedBy: ctx.session.user.email },
				"Unarchiving evaluator dashboard row",
			);
			await ctx.db
				.update(appointments)
				.set({ evaluatorDashboardArchivedAt: null })
				.where(eq(appointments.id, input.appointmentId));
		}),
});
