import { TRPCError } from "@trpc/server";
import {
	and,
	desc,
	eq,
	isNotNull,
	isNull,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { fetchWithCache, invalidateCache } from "~/lib/cache";
import {
	REPORT_QUEUE_FOLDER_ID,
	REPORT_WRITERS_FOLDER_ID,
} from "~/lib/constants";
import {
	CACHE_KEY_PUNCHLIST,
	getDriveFolder,
	syncPunchData,
	updatePunchReportFields,
	updatePunchSecondReview,
} from "~/lib/integrations/google";
import type { PermissionsObject } from "~/lib/types";
import {
	canAccessReportsBeta,
	hasPermission,
	REPORT_FIELD_PERMISSIONS,
	reportPaidDate,
} from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	type Context,
	createTRPCRouter,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	clients,
	evaluators,
	pieceworkReportTracking,
	reportNoteHistory,
	reports,
	users,
} from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

type AuthedContext = Context & {
	session: NonNullable<Context["session"]>;
};

const BILLING_FIELDS = {
	billed: { at: "billedAt", by: "billedByEmail", punch: "billed" },
	firstReviewDone: {
		at: "firstReviewAt",
		by: "firstReviewByEmail",
		punch: "firstReviewDone",
	},
	// Mirrored to the punch list as the "MCS Review Needed" cell's color, not a
	// plain TRUE/FALSE column like the fields above, so these two are handled
	// separately in setBillingField.
	secondReviewNeeded: {
		at: "secondReviewNeededAt",
		by: "secondReviewByEmail",
		punch: null,
	},
	secondReviewDone: {
		at: "secondReviewDoneAt",
		by: "secondReviewDoneByEmail",
		punch: null,
	},
} as const;

const SECOND_REVIEW_FIELDS = [
	"secondReviewNeeded",
	"secondReviewDone",
] as const;

function assertReportsPage(user: {
	permissions: PermissionsObject;
	maxClaimedReports?: number | null;
}) {
	if (!canAccessReportsBeta(user)) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You don't have access to Reports",
		});
	}
}

const RECONCILE_THROTTLE_MS = 15_000;
let lastReconcileAt = 0;

/**
 * Keep report rows in step with the two systems still feeding them during the
 * transition: the Drive report-writing queue folder (which reports are ready to
 * claim) and the punch list (billing/review columns, via the shared
 * `syncPunchData`). Runs on every Reports page load, throttled so a burst of
 * loads does not hammer Google. Periodic Python jobs are the backstop for when
 * nobody is looking.
 */
async function reconcileReports(ctx: AuthedContext) {
	const now = Date.now();
	if (now - lastReconcileAt < RECONCILE_THROTTLE_MS) return;
	lastReconcileAt = now;

	await Promise.all([
		reconcileReportQueueState(ctx),
		syncPunchData(ctx).catch((error) => {
			ctx.logger.error(error, "Punch list sync failed on Reports load");
		}),
	]);
}

/**
 * Ask the Python sidecar to sync pool report rows to the live Drive queue folder
 * (promote "pending" -> "queued", demote unclaimed folders back, create rows for
 * folders with no report yet). Same job the cron runs; called here so a
 * just-moved folder shows the right status without waiting for it. Time-capped
 * so a slow Drive call cannot hang the page; a dropped call is picked up next
 * load or by the cron.
 */
async function reconcileReportQueueState(ctx: AuthedContext) {
	try {
		const res = await pyFetch(`/reports/reconcile`, {
			method: "POST",
			session: ctx.headers,
			signal: AbortSignal.timeout(4000),
		});
		if (!res.ok) {
			ctx.logger.error(
				{ status: res.status },
				"Report queue reconcile call failed",
			);
		}
	} catch (error) {
		ctx.logger.error(error, "Report queue reconcile call failed");
	}
}

const MAX_FOLDER_DEPTH = 15;
// Folder names and parents rarely change. A folder is served from cache for
// 2 hours (then refreshed in the background), and stays in Redis about 10, so
// hovering a report's folder link later the same day skips the walk up the tree.
const FOLDER_CACHE_SECONDS = 2 * 60 * 60;

/**
 * Limits a query to the reports a user may see. Without view-all, that is only
 * their own active reports.
 */
function visibleReports(user: AuthedContext["session"]["user"]): SQL[] {
	if (hasPermission(user.permissions, "reports:view-all")) return [];
	// Reports claimed before the user was linked only carry an email.
	const isOwn = eq(reports.writerUserId, user.id);
	return [
		isNull(reports.archivedAt),
		(user.email ? or(isOwn, eq(reports.writerEmail, user.email)) : undefined) ??
			isOwn,
		// "pending" reports (folder not yet in the writing queue) have no
		// writer to be theirs.
		ne(reports.status, "pending"),
	];
}

/** The matching reports the current user may see, with client, writer and eval details. */
async function selectReports(ctx: AuthedContext, where: SQL[]) {
	const { user } = ctx.session;

	// Reports claimed before the user was linked (or written outside the app)
	// only carry an email; match it back to a user so we can show a name.
	const writerByEmail = alias(users, "writer_by_email");

	// A report is keyed to the client, not one appointment, so the eval date
	// shown is the client's most recent qualifying eval appointment that has
	// already started (future appointments are ignored), mirroring
	// the rule that spawns the report row (reconcile_reports_from_appointments
	// in python/utils/database.py).
	const isReportEvalAppointment = sql`
		${appointments.clientId} = ${reports.clientId}
		AND (
			${appointments.daEval} IN ('EVAL', 'DAEVAL')
			OR (${appointments.daEval} = 'DA' AND ${appointments.asdAdhd} = 'ADHD')
		)
		AND ${appointments.cancelled} = 0
		AND ${appointments.rescheduled} = 0
		AND ${appointments.placeholder} = 0
		AND ${appointments.billingOnly} = 0
		AND ${appointments.startTime} <= ${new Date()}`;
	const evalAppointmentAt = sql<Date | null>`(
		SELECT MAX(${appointments.startTime})
		FROM ${appointments}
		WHERE ${isReportEvalAppointment}
	)`;
	// The evaluator on that same (most recent) eval appointment.
	const evalEvaluatorName = sql<string | null>`(
		SELECT ${evaluators.providerName}
		FROM ${appointments}
		JOIN ${evaluators} ON ${evaluators.npi} = ${appointments.evaluatorNpi}
		WHERE ${isReportEvalAppointment}
		ORDER BY ${appointments.startTime} DESC
		LIMIT 1
	)`;

	const rows = await ctx.db
		.select({
			id: reports.id,
			clientId: reports.clientId,
			clientFullName: clients.fullName,
			clientHash: clients.hash,
			clientDriveId: clients.driveId,
			clientActive: clients.status,
			clientAutismStop: clients.autismStop,
			clientPause: clients.pause,
			clientOutstandingBalance: clients.outstandingBalance,
			clientColor: clients.color,
			asdAdhd: reports.asdAdhd,
			selfWritten: reports.selfWritten,
			billablePiecework: reports.billablePiecework,
			status: reports.status,
			writerUserId: reports.writerUserId,
			writerEmail: reports.writerEmail,
			writerName: users.name,
			writerEmailName: writerByEmail.name,
			evaluatorName: evaluators.providerName,
			folderId: reports.folderId,
			folderName: reports.folderName,
			evalAppointmentAt,
			evalEvaluatorName,
			notes: reports.notes,
			claimedAt: reports.claimedAt,
			writerCompletedAt: reports.writerCompletedAt,
			approvedAt: reports.approvedAt,
			// Date the piecework payment covering this client ran.
			paidDate: pieceworkReportTracking.trackedDate,
			billed: reports.billed,
			firstReviewDone: reports.firstReviewDone,
			secondReviewNeeded: reports.secondReviewNeeded,
			secondReviewDone: reports.secondReviewDone,
			source: reports.source,
			archivedAt: reports.archivedAt,
			createdAt: reports.createdAt,
		})
		.from(reports)
		.innerJoin(clients, eq(reports.clientId, clients.id))
		.leftJoin(users, eq(reports.writerUserId, users.id))
		.leftJoin(writerByEmail, eq(reports.writerEmail, writerByEmail.email))
		.leftJoin(evaluators, eq(reports.evaluatorNpi, evaluators.npi))
		.leftJoin(
			pieceworkReportTracking,
			eq(pieceworkReportTracking.clientId, reports.clientId),
		)
		.where(and(...where, ...visibleReports(user)))
		// Oldest eval first, so the longest-waiting report is at the top.
		// Rows with no eval date (queue-folder-only) sort last.
		.orderBy(
			sql`${evalAppointmentAt} IS NULL`,
			sql`${evalAppointmentAt} ASC`,
			desc(reports.createdAt),
		);

	return rows.map(({ writerEmailName, ...r }) => ({
		...r,
		writerName: r.writerName ?? writerEmailName,
		paidDate: reportPaidDate(r.paidDate, r.writerCompletedAt),
		isMine: r.writerUserId === user.id,
	}));
}

export const reportsRouter = createTRPCRouter({
	list: protectedProcedure
		.input(
			z.object({
				tab: z.enum(["active", "archived"]).default("active"),
				kind: z.enum(["pool", "self", "all"]).default("all"),
			}),
		)
		.query(async ({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			await reconcileReports(ctx);

			// Without view-all, a user only sees their own active reports.
			const viewAll = hasPermission(
				ctx.session.user.permissions,
				"reports:view-all",
			);
			const tab = viewAll ? input.tab : "active";

			const where: SQL[] = [
				tab === "active"
					? isNull(reports.archivedAt)
					: isNotNull(reports.archivedAt),
			];
			if (input.kind === "pool") where.push(eq(reports.selfWritten, false));
			if (input.kind === "self") where.push(eq(reports.selfWritten, true));
			return selectReports(ctx, where);
		}),

	// One client's reports, active and archived, for the client page.
	getByClientId: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			return selectReports(ctx, [eq(reports.clientId, input.clientId)]);
		}),

	// Full Drive path of a report's client folder, for the folder link's hover.
	// Looked up from the client's stored folder (never a caller-supplied ID).
	clientDrivePath: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { driveId: true },
			});
			if (!client?.driveId || client.driveId === "N/A") return null;
			const { driveId } = client;
			// Each folder is cached on its own so clients share the upper levels.
			const ancestors: { id: string; name: string }[] = [];
			let currentId: string | undefined = driveId;
			while (currentId && ancestors.length < MAX_FOLDER_DEPTH) {
				const id: string = currentId;
				const folder = await fetchWithCache(
					ctx,
					`google:drive:folder:${id}`,
					() => getDriveFolder(ctx.session, id),
					FOLDER_CACHE_SECONDS,
				);
				ancestors.unshift({ id, name: folder.name });
				currentId = folder.parentId;
			}
			// The writer's folder is the direct child of the writers folder, named
			// after the writer (same match the claim flow uses to find it).
			const writersIndex = ancestors.findIndex(
				(a) => a.id === REPORT_WRITERS_FOLDER_ID,
			);
			const writerFolderName = ancestors[writersIndex + 1]?.name.toLowerCase();
			let inferredWriter: {
				id: string;
				name: string | null;
				email: string;
			} | null = null;
			if (writersIndex >= 0 && writerFolderName) {
				const candidates = await ctx.db.query.users.findMany({
					columns: { id: true, name: true, email: true },
					// Users capped at zero reports never write them. A null cap
					// means the default applies, so those users stay eligible.
					where: or(
						isNull(users.maxClaimedReports),
						ne(users.maxClaimedReports, 0),
					),
				});
				inferredWriter =
					candidates.find(
						(u) => u.name && writerFolderName.includes(u.name.toLowerCase()),
					) ?? null;
			}
			return {
				path: ancestors.map((a) => a.name).join(" / "),
				inferredWriter,
			};
		}),

	// Sets the writer on an unclaimed report, e.g. after confirming the writer
	// inferred from the client's Drive folder. Requires reports:approve.
	confirmWriter: protectedProcedure
		.input(z.object({ id: z.number(), writerUserId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			if (!hasPermission(ctx.session.user.permissions, "reports:approve")) {
				throw new TRPCError({ code: "FORBIDDEN" });
			}
			const writer = await ctx.db.query.users.findFirst({
				where: eq(users.id, input.writerUserId),
				columns: { email: true },
			});
			if (!writer) throw new TRPCError({ code: "NOT_FOUND" });
			const current = await ctx.db.query.reports.findFirst({
				where: eq(reports.id, input.id),
				columns: { writerUserId: true, writerEmail: true },
			});
			// The update only applies to an unclaimed report.
			setAuditDetail(ctx, {
				...input,
				writerEmail: writer.email,
				changed: !!current && current.writerUserId === null,
				previousWriterUserId: current?.writerUserId ?? null,
				previousWriterEmail: current?.writerEmail ?? null,
			});
			await ctx.db
				.update(reports)
				.set({ writerUserId: input.writerUserId, writerEmail: writer.email })
				.where(and(eq(reports.id, input.id), isNull(reports.writerUserId)));
			return { success: true };
		}),

	myReports: protectedProcedure.query(async ({ ctx }) => {
		assertReportsPage(ctx.session.user);
		await reconcileReports(ctx);
		return ctx.db
			.select({
				id: reports.id,
				clientFullName: clients.fullName,
				clientHash: clients.hash,
				status: reports.status,
				folderName: reports.folderName,
				claimedAt: reports.claimedAt,
				writerCompletedAt: reports.writerCompletedAt,
			})
			.from(reports)
			.innerJoin(clients, eq(reports.clientId, clients.id))
			.where(
				and(
					eq(reports.writerUserId, ctx.session.user.id),
					isNull(reports.archivedAt),
				),
			)
			.orderBy(desc(reports.createdAt));
	}),

	// The writer's only control: flip between "claimed" (still working) and
	// "submitted" (done). No intermediate "writing" step to click through.
	markWriterComplete: protectedProcedure
		.input(z.object({ id: z.number(), complete: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			const report = await requireEditableReport(ctx, input.id);
			await ctx.db
				.update(reports)
				.set(
					input.complete
						? {
								writerCompletedAt: new Date(),
								writerCompletedByEmail: ctx.session.user.email,
								status: "submitted",
							}
						: {
								writerCompletedAt: null,
								writerCompletedByEmail: null,
								status: "claimed",
							},
				)
				.where(eq(reports.id, report.id));
			return { success: true };
		}),

	// A short comment on the report. Every change is kept in reportNoteHistory.
	setNote: protectedProcedure
		.input(z.object({ id: z.number(), note: z.string().max(500) }))
		.mutation(async ({ ctx, input }) => {
			await requireEditableReport(ctx, input.id);
			const note = input.note.trim() || null;

			await ctx.db.transaction(async (tx) => {
				const current = await tx.query.reports.findFirst({
					where: eq(reports.id, input.id),
					columns: { notes: true },
				});
				if ((current?.notes ?? null) === note) return;

				await tx
					.update(reports)
					.set({ notes: note })
					.where(eq(reports.id, input.id));
				await tx.insert(reportNoteHistory).values({
					reportId: input.id,
					note,
					updatedBy: ctx.session.user.email,
				});
			});
			return { success: true };
		}),

	noteHistory: protectedProcedure
		.input(z.object({ id: z.number() }))
		.query(async ({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			return ctx.db
				.select({
					id: reportNoteHistory.id,
					note: reportNoteHistory.note,
					updatedBy: reportNoteHistory.updatedBy,
					updatedByName: users.name,
					createdAt: reportNoteHistory.createdAt,
				})
				.from(reportNoteHistory)
				.leftJoin(users, eq(reportNoteHistory.updatedBy, users.email))
				.where(eq(reportNoteHistory.reportId, input.id))
				.orderBy(desc(reportNoteHistory.createdAt), desc(reportNoteHistory.id));
		}),

	setBillingField: protectedProcedure
		.input(
			z.object({
				id: z.number(),
				field: z.enum([
					"billed",
					"firstReviewDone",
					"secondReviewNeeded",
					"secondReviewDone",
				]),
				value: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			assertReportsPage(ctx.session.user);
			const required = REPORT_FIELD_PERMISSIONS[input.field];
			if (!hasPermission(ctx.session.user.permissions, required)) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: `You don't have permission to change this (${required})`,
				});
			}

			const report = await ctx.db.query.reports.findFirst({
				where: eq(reports.id, input.id),
				columns: {
					id: true,
					clientId: true,
					status: true,
					writerCompletedAt: true,
					secondReviewNeeded: true,
					secondReviewDone: true,
					billed: true,
					firstReviewDone: true,
				},
			});
			if (!report) throw new TRPCError({ code: "NOT_FOUND" });

			const meta = BILLING_FIELDS[input.field];
			const updateSet: Partial<typeof reports.$inferInsert> = {
				[input.field]: input.value,
				[meta.at]: input.value ? new Date() : null,
				[meta.by]: input.value ? ctx.session.user.email : null,
			};
			const now = new Date();
			const email = ctx.session.user.email;
			// A finished second review implies it was needed.
			const secondReviewNeeded =
				input.field === "secondReviewNeeded"
					? input.value
					: report.secondReviewNeeded ||
						(input.field === "secondReviewDone" && input.value);
			if (
				input.field === "secondReviewDone" &&
				input.value &&
				!report.secondReviewNeeded
			) {
				updateSet.secondReviewNeeded = true;
				updateSet.secondReviewNeededAt = now;
				updateSet.secondReviewByEmail = email;
			}
			// Without the review being needed, it cannot be done.
			const secondReviewDone =
				input.field === "secondReviewDone"
					? input.value
					: report.secondReviewDone && secondReviewNeeded;
			if (
				input.field === "secondReviewNeeded" &&
				!input.value &&
				report.secondReviewDone
			) {
				updateSet.secondReviewDone = false;
				updateSet.secondReviewDoneAt = null;
				updateSet.secondReviewDoneByEmail = null;
			}
			// Billing or reviewing a report means the writer has finished it.
			if (
				input.value &&
				!report.writerCompletedAt &&
				["claimed", "submitted", "approved"].includes(report.status)
			) {
				updateSet.writerCompletedAt = now;
				updateSet.writerCompletedByEmail = email;
				if (report.status === "claimed") updateSet.status = "submitted";
			}
			const previous = report[input.field];
			// Columns the update changed besides the field itself and its at/by pair.
			const derived: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(updateSet)) {
				if (key !== input.field && key !== meta.at && key !== meta.by) {
					derived[key] = value;
				}
			}
			const punchMirror = meta.punch
				? { [meta.punch]: input.value }
				: (SECOND_REVIEW_FIELDS as readonly string[]).includes(input.field)
					? { needed: secondReviewNeeded, done: secondReviewDone }
					: null;
			setAuditDetail(ctx, {
				id: input.id,
				field: input.field,
				from: previous,
				to: input.value,
				derived,
				punchMirror,
			});
			await ctx.db
				.update(reports)
				.set(updateSet)
				.where(eq(reports.id, input.id));

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Updated report billing field",
			);

			// Dual-write out to the punch list during the transition. Best effort.
			try {
				if (meta.punch) {
					await updatePunchReportFields(ctx.session, String(report.clientId), {
						[meta.punch]: input.value,
					});
				} else if (
					(SECOND_REVIEW_FIELDS as readonly string[]).includes(input.field)
				) {
					await updatePunchSecondReview(ctx.session, String(report.clientId), {
						needed: secondReviewNeeded,
						done: secondReviewDone,
					});
				}
			} catch (error) {
				ctx.logger.error(error, "Failed to mirror billing field to punch list");
			}
			// Drop the punch-list cache so syncPunchData reads the value we just
			// wrote out, not a stale copy that would revert this edit.
			await invalidateCache(ctx, CACHE_KEY_PUNCHLIST);

			return { success: true };
		}),

	approveAndRelease: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			if (!hasPermission(ctx.session.user.permissions, "reports:approve")) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You don't have permission to reports:approve",
				});
			}

			const report = await ctx.db.query.reports.findFirst({
				where: eq(reports.id, input.id),
			});
			if (!report) throw new TRPCError({ code: "NOT_FOUND" });
			if (!["claimed", "submitted"].includes(report.status)) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Cannot approve a report that is "${report.status}".`,
				});
			}
			if (!report.writerCompletedAt) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Mark the report done before approving it.",
				});
			}

			const audit: Record<string, unknown> = {
				id: input.id,
				previousStatus: report.status,
				writerUserId: report.writerUserId,
				freedFolderId: null,
				notified: false,
			};
			setAuditDetail(ctx, audit);
			await ctx.db
				.update(reports)
				.set({
					status: "approved",
					approvedAt: new Date(),
					approvedByEmail: ctx.session.user.email,
				})
				.where(eq(reports.id, input.id));

			// Free the writer's claim slot and notify, mirroring google.approveReport.
			if (report.writerUserId && report.folderId) {
				const writer = await ctx.db.query.users.findFirst({
					where: eq(users.id, report.writerUserId),
					columns: { email: true, claimedReportFolder: true },
				});
				const current = writer?.claimedReportFolder ?? [];
				const remaining = current.filter((f) => f.id !== report.folderId);
				await ctx.db
					.update(users)
					.set({ claimedReportFolder: remaining.length > 0 ? remaining : null })
					.where(eq(users.id, report.writerUserId));
				audit.freedFolderId = report.folderId;
				audit.claimedBefore = current.length;
				audit.claimedAfter = remaining.length;
				audit.writerEmail = writer?.email ?? null;

				let queueCount = 0;
				try {
					const res = await pyFetch(`/folders/${REPORT_QUEUE_FOLDER_ID}`, {
						session: ctx.headers,
					});
					if (res.ok) {
						const data = (await res.json()) as { folders: unknown[] };
						queueCount = data.folders.length;
					}
				} catch (error) {
					ctx.logger.error(
						error,
						"Failed to fetch queue count for notification",
					);
				}

				try {
					const res = await pyFetch(`/notifications/report-approved`, {
						method: "POST",
						session: ctx.headers,
						json: {
							user_email: writer?.email,
							report_name: report.folderName,
							queue_count: queueCount,
						},
					});
					audit.notified = res.ok;
					audit.queueCount = queueCount;
				} catch (error) {
					ctx.logger.error(error, "Failed to send approval notification");
				}
			}

			return { success: true };
		}),

	// Undoes approveAndRelease: puts the report back to claimed/submitted and
	// restores the writer's claim slot. The slot is restored unconditionally,
	// even if that puts the writer back over their maxClaimedReports cap: the
	// cap only governs new voluntary claims, and this report was already
	// theirs a moment ago.
	unapprove: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			if (!hasPermission(ctx.session.user.permissions, "reports:approve")) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You don't have permission to reports:approve",
				});
			}

			const report = await ctx.db.query.reports.findFirst({
				where: eq(reports.id, input.id),
			});
			if (!report) throw new TRPCError({ code: "NOT_FOUND" });
			if (report.status !== "approved") {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Cannot undo approval on a report that is "${report.status}".`,
				});
			}

			const newStatus = report.writerCompletedAt ? "submitted" : "claimed";
			const audit: Record<string, unknown> = {
				id: input.id,
				previousApprovedByEmail: report.approvedByEmail,
				newStatus,
				writerUserId: report.writerUserId,
				restoredFolderId: null,
			};
			setAuditDetail(ctx, audit);
			await ctx.db
				.update(reports)
				.set({
					status: newStatus,
					approvedAt: null,
					approvedByEmail: null,
				})
				.where(eq(reports.id, input.id));

			if (report.writerUserId && report.folderId) {
				const writer = await ctx.db.query.users.findFirst({
					where: eq(users.id, report.writerUserId),
					columns: { claimedReportFolder: true, maxClaimedReports: true },
				});
				const current = writer?.claimedReportFolder ?? [];
				if (!current.some((f) => f.id === report.folderId)) {
					const cap = writer?.maxClaimedReports ?? null;
					audit.restoredFolderId = report.folderId;
					audit.claimedBefore = current.length;
					audit.claimedAfter = current.length + 1;
					audit.cap = cap;
					audit.overCap = cap !== null && cap > 0 && current.length + 1 > cap;
					await ctx.db
						.update(users)
						.set({
							claimedReportFolder: [
								...current,
								{ id: report.folderId, name: report.folderName ?? "" },
							],
						})
						.where(eq(users.id, report.writerUserId));
				}
			}

			return { success: true };
		}),

	archive: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			if (!hasPermission(ctx.session.user.permissions, "reports:approve")) {
				throw new TRPCError({ code: "UNAUTHORIZED" });
			}
			await ctx.db
				.update(reports)
				.set({ archivedAt: new Date() })
				.where(eq(reports.id, input.id));
			return { success: true };
		}),

	unarchive: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			if (!hasPermission(ctx.session.user.permissions, "reports:approve")) {
				throw new TRPCError({ code: "UNAUTHORIZED" });
			}
			const report = await ctx.db.query.reports.findFirst({
				where: eq(reports.id, input.id),
				columns: { clientId: true },
			});
			if (!report) throw new TRPCError({ code: "NOT_FOUND" });

			const openReport = await ctx.db.query.reports.findFirst({
				where: and(
					eq(reports.clientId, report.clientId),
					isNull(reports.archivedAt),
				),
				columns: { id: true },
			});
			if (openReport) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "This client already has an open report.",
				});
			}

			await ctx.db
				.update(reports)
				.set({ archivedAt: null })
				.where(eq(reports.id, input.id));
			return { success: true };
		}),
});

/**
 * Load a report the caller is allowed to edit writing progress on: the report's
 * own writer, or a user with reports:edit-any.
 */
async function requireEditableReport(ctx: AuthedContext, id: number) {
	assertReportsPage(ctx.session.user);
	const report = await ctx.db.query.reports.findFirst({
		where: eq(reports.id, id),
		columns: { id: true, writerUserId: true },
	});
	if (!report) throw new TRPCError({ code: "NOT_FOUND" });

	const canEditAny = hasPermission(
		ctx.session.user.permissions,
		"reports:edit-any",
	);
	if (!canEditAny && report.writerUserId !== ctx.session.user.id) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "You can only edit your own reports.",
		});
	}
	return report;
}
