import { TRPCError } from "@trpc/server";
import { desc, eq, or, type SQL, sql } from "drizzle-orm";
import z from "zod";
import { hasPermission } from "~/lib/utils";
import {
	issueReportRecipientsSchema,
	issueReportSubmissionSchema,
} from "~/lib/validations/config";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import type { db } from "~/server/db";
import {
	issueReportScreenshots,
	issueReports,
	pythonConfig,
	users,
} from "~/server/db/schema";

const RECIPIENTS_CONFIG_ID = 4;
const EDIT_PERMISSION = "settings:issue-report:edit";

async function loadRecipients(database: typeof db) {
	const record = await database.query.pythonConfig.findFirst({
		where: eq(pythonConfig.id, RECIPIENTS_CONFIG_ID),
	});
	const parsed = issueReportRecipientsSchema.safeParse(record?.data);
	return parsed.success ? parsed.data : { recipients: [] };
}

function selectReports(database: typeof db, where?: SQL) {
	return database
		.select({
			id: issueReports.id,
			type: issueReports.type,
			subject: issueReports.subject,
			jiraKey: issueReports.jiraKey,
			jiraStatus: issueReports.jiraStatus,
			createdAt: issueReports.createdAt,
			reporterId: issueReports.reporterUserId,
			reporterName: users.name,
			ccEmails: issueReports.ccEmails,
		})
		.from(issueReports)
		.innerJoin(users, eq(users.id, issueReports.reporterUserId))
		.where(where)
		.orderBy(desc(issueReports.createdAt));
}

export const issueReportRouter = createTRPCRouter({
	// Any signed-in user can pick from the list when sending a report.
	getRecipients: protectedProcedure.query(({ ctx }) => loadRecipients(ctx.db)),

	setRecipients: protectedProcedure
		.input(issueReportRecipientsSchema)
		.mutation(async ({ ctx, input }) => {
			if (!hasPermission(ctx.session.user.permissions, EDIT_PERMISSION)) {
				throw new TRPCError({ code: "FORBIDDEN" });
			}
			setAuditDetail(ctx, diffValues(await loadRecipients(ctx.db), input));
			await ctx.db
				.insert(pythonConfig)
				.values({ id: RECIPIENTS_CONFIG_ID, data: input })
				.onDuplicateKeyUpdate({ set: { data: input } });
			return { success: true };
		}),

	submit: protectedProcedure
		.input(issueReportSubmissionSchema)
		.mutation(async ({ ctx, input }) => {
			const { user } = ctx.session;
			// While viewing as another user, the report belongs to the real signed-in user.
			const reporterId = user.isImpersonating ? user.impersonatorId : user.id;
			const reporterEmail = user.isImpersonating
				? user.impersonatorEmail
				: user.email;
			if (!reporterId) throw new TRPCError({ code: "UNAUTHORIZED" });

			const { recipients } = await loadRecipients(ctx.db);
			const allowedEmails = new Set(recipients.map((r) => r.email));
			const ownEmail = reporterEmail?.toLowerCase();
			const ccEmails = input.ccEmails.filter(
				(email) => allowedEmails.has(email) && email !== ownEmail,
			);

			// The background worker creates the Jira ticket and sends the email.
			await ctx.db.transaction(async (tx) => {
				const [{ insertId }] = await tx.insert(issueReports).values({
					reporterUserId: reporterId,
					type: input.type,
					subject: input.subject,
					body: user.isImpersonating
						? `${input.body}\n\n(Sent while viewing as ${user.name ?? user.email ?? user.id}.)`
						: input.body,
					priority: input.priority,
					pageUrl: input.pageUrl,
					userAgent: input.userAgent,
					recentErrors: input.recentErrors,
					ccEmails: ccEmails.map((email) => email.toLowerCase()),
				});
				if (input.screenshots.length > 0) {
					await tx.insert(issueReportScreenshots).values(
						input.screenshots.map((screenshot) => ({
							reportId: insertId,
							pageUrl: screenshot.pageUrl,
							base64: screenshot.base64,
						})),
					);
				}
			});
			return { success: true };
		}),

	// Reports the user submitted, plus ones they were CC'd on (read-only).
	listMine: protectedProcedure.query(async ({ ctx }) => {
		const { id, email } = ctx.session.user;
		// CC addresses are stored lowercased, so the match ignores case.
		const ccedOn = email
			? sql`JSON_CONTAINS(${issueReports.ccEmails}, JSON_QUOTE(${email.toLowerCase()}))`
			: sql`false`;
		const rows = await selectReports(
			ctx.db,
			or(eq(issueReports.reporterUserId, id), ccedOn),
		);
		return rows.map(({ reporterId, ccEmails: _ccEmails, ...row }) => ({
			...row,
			sharedWithYou: reporterId !== id,
		}));
	}),

	// One full report with its screenshots. Visible to the sender, anyone CC'd, and admins.
	get: protectedProcedure
		.input(z.object({ id: z.number().int() }))
		.query(async ({ ctx, input }) => {
			const { id: userId, email } = ctx.session.user;
			const [row] = await ctx.db
				.select({ report: issueReports, reporterName: users.name })
				.from(issueReports)
				.innerJoin(users, eq(users.id, issueReports.reporterUserId))
				.where(eq(issueReports.id, input.id));
			const report = row?.report;
			const ccedOn = !!email && report?.ccEmails.includes(email.toLowerCase());
			const allowed =
				report &&
				(report.reporterUserId === userId ||
					ccedOn ||
					hasPermission(ctx.session.user.permissions, EDIT_PERMISSION));
			if (!report || !allowed) throw new TRPCError({ code: "NOT_FOUND" });

			const screenshots = await ctx.db
				.select({
					id: issueReportScreenshots.id,
					pageUrl: issueReportScreenshots.pageUrl,
					base64: issueReportScreenshots.base64,
				})
				.from(issueReportScreenshots)
				.where(eq(issueReportScreenshots.reportId, report.id))
				.orderBy(issueReportScreenshots.id);
			return {
				id: report.id,
				type: report.type,
				subject: report.subject,
				body: report.body,
				priority: report.priority,
				pageUrl: report.pageUrl,
				userAgent: report.userAgent,
				recentErrors: report.recentErrors,
				jiraKey: report.jiraKey,
				jiraStatus: report.jiraStatus,
				createdAt: report.createdAt,
				reporterName: row.reporterName,
				screenshots,
			};
		}),

	// Every report from every user, for issue report admins.
	listAll: protectedProcedure.query(({ ctx }) => {
		if (!hasPermission(ctx.session.user.permissions, EDIT_PERMISSION)) {
			throw new TRPCError({ code: "FORBIDDEN" });
		}
		return selectReports(ctx.db);
	}),
});
