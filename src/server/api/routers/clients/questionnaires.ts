import fs from "node:fs";
import path from "node:path";
import { URL } from "node:url";
import { TRPCError } from "@trpc/server";
import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	lt,
	max,
	min,
	ne,
	not,
	or,
} from "drizzle-orm";
import { z } from "zod";
import { env } from "~/env";
import { fetchIssueList, invalidateCache } from "~/lib/cache";
import { QUESTIONNAIRE_STATUSES } from "~/lib/constants";
import { updatePunchData } from "~/lib/integrations/google";
import {
	getDuplicateQuestionnaireLinksData,
	getJustAddedQuestionnairesList,
	getPartialBatteriesList,
} from "~/lib/issues/issue-lists";
import type { InsertingQuestionnaire } from "~/lib/models";
import {
	formatQuestionnaireHistoryEntry,
	NO_DISPLAYABLE_BULK_UPDATE,
	QUESTIONNAIRE_HISTORY_ACTIONS,
} from "~/lib/questionnaires/questionnaire-history";
import {
	REMINDER_PORTAL_LINK,
	reminderDeadlineDate,
	reminderDistancePhrase,
	reminderPluralization,
} from "~/lib/questionnaires/reminder-messages";
import { formatInBusinessTime, localDateToDateOnly } from "~/lib/utils";
import { lenientPythonConfigSchema } from "~/lib/validations/config";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { CACHE_KEY_MISSING_APPOINTMENTS } from "~/server/api/routers/clients/client";
import {
	assertPermission,
	type Context,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	assessmentTypes,
	auditLogs,
	clients,
	failures,
	inPersonAssessmentHistory,
	inPersonAssessments,
	pythonConfig,
	questionnaireReminderOverrideHistory,
	questionnaireReminderOverrides,
	questionnaireReminderSettings,
	questionnaireReminderTemplates,
	questionnaireRules,
	questionnaires,
	users,
} from "~/server/db/schema";
import { PY_API_LONG_TIMEOUT_MS, pyFetch } from "~/server/py-api";
import { getQuestionnaireEligibilityAge } from "~/server/services/questionnaire-age";
import { resolveApplicableRules } from "~/server/services/questionnaire-rules";

interface QuestionnaireDetails {
	name: string;
	site: string;
	ageRanges: {
		min: number;
		max: number;
	};
}

const QUESTIONNAIRES: QuestionnaireDetails[] = [
	{
		name: "DP-4",
		site: "WPS",
		ageRanges: {
			min: 0,
			max: 22,
		},
	},
	{
		name: "BASC Preschool",
		site: "QGlobal",
		ageRanges: { min: 0, max: 6 },
	},
	{ name: "BASC Child", site: "QGlobal", ageRanges: { min: 6, max: 12 } },
	{
		name: "BASC Adolescent",
		site: "QGlobal",
		ageRanges: { min: 12, max: 22 },
	},
	{
		name: "Conners EC",
		site: "MHS",
		ageRanges: { min: 0, max: 6 },
	},
	{
		name: "Conners 4",
		site: "MHS",
		ageRanges: { min: 6, max: 18 },
	},
	{
		name: "Conners 4 Self",
		site: "MHS",
		ageRanges: { min: 8, max: 18 },
	},
	{
		name: "ASRS (2-5 Years)",
		site: "MHS",
		ageRanges: { min: 2, max: 6 },
	},
	{
		name: "ASRS (6-18 Years)",
		site: "MHS",
		ageRanges: { min: 6, max: 19 },
	},
	{ name: "Vineland", site: "QGlobal", ageRanges: { min: 0, max: 80 } },
	{ name: "PAI", site: "Unknown", ageRanges: { min: 18, max: 99 } },
	{ name: "CAARS 2", site: "Unknown", ageRanges: { min: 18, max: 80 } },
	{ name: "SRS-2", site: "Unknown", ageRanges: { min: 19, max: 99 } },
	{ name: "SRS Self", site: "Unknown", ageRanges: { min: 19, max: 99 } },
	{ name: "ABAS 3", site: "Unknown", ageRanges: { min: 16, max: 89 } },
	{ name: "CAT-Q", site: "NovoPsych", ageRanges: { min: 16, max: 99 } },
];

function parseQuestionnairesFromBulkImport(text: string) {
	const lines = text.split("\n").filter((line) => line.trim() !== "");
	const items: { link: string; questionnaireType: string }[] = [];

	for (const line of lines) {
		// Regex to match: optional number with parenthesis, URL, dash, type
		const match = line.match(/(?:\d+\)\s+)?([^\s]+)\s+-\s+(.+)/);

		if (match) {
			const [, link, questionnaireType] = match;
			if (link !== undefined && questionnaireType !== undefined) {
				items.push({
					link: link.trim(),
					questionnaireType: questionnaireType.trim(),
				});
			}
		}
	}

	return items;
}

const QUESTIONNAIRE_TYPE_ALIASES: Record<string, string> = {
	DP4: "DP-4",
	SRS2: "SRS-2",
	"SRS 2": "SRS-2",
};

function normalizeQuestionnaireType(type: string): string {
	return QUESTIONNAIRE_TYPE_ALIASES[type] ?? type;
}

async function getCanonicalQuestionnaireNames(
	ctx: Context,
): Promise<Set<string>> {
	const types = await ctx.db.query.assessmentTypes.findMany({
		columns: { name: true },
	});

	if (types.length === 0) {
		return new Set(QUESTIONNAIRES.map((q) => q.name));
	}

	return new Set(types.map((t) => t.name));
}

const findLatestScreenshot = (
	qLink: string,
	screenshotDir: string,
): string | null => {
	try {
		const parsedUrl = new URL(qLink);

		const hostParts = parsedUrl.hostname.split(".");
		const domain =
			(hostParts.length > 1 ? hostParts[hostParts.length - 2] : hostParts[0]) ??
			"";

		const pathClean = parsedUrl.pathname
			.replace(/^\/+|\/+$/g, "")
			.replace(/[^\w-]+/g, "_");
		const queryClean = parsedUrl.search
			.replace(/^\?/, "")
			.replace(/[^\w-]+/g, "_");

		const urlIdentity =
			[pathClean, queryClean].filter(Boolean).join("_") || "unknown";

		if (!fs.existsSync(screenshotDir)) return null;

		const files = fs.readdirSync(screenshotDir);

		const matches = files
			.filter((file) => file.includes(domain) && file.includes(urlIdentity))
			.sort((a, b) => {
				const extractTS = (name: string) => {
					const parts = name.replace(".png", "").split("_");
					return parts.slice(-2).join("_");
				};

				// Sort descending (latest first)
				return extractTS(b).localeCompare(extractTS(a));
			});

		const latestFile = matches[0];
		return latestFile ? path.join(screenshotDir, latestFile) : null;
	} catch (_e) {
		return null;
	}
};

const questionnaireTypeInputSchema = z.object({
	name: z.string().min(1),
	site: z.string().min(1),
	minAge: z.number().int().min(0),
	maxAge: z.number().int().min(0),
	minutes: z.number().int().min(1).nullable().optional(),
	inPerson: z.boolean().optional().default(false),
});

const questionnaireRuleBaseSchema = z.object({
	daeval: z.enum(["DA", "EVAL", "DAEVAL"]),
	diagnosis: z.enum(["ASD", "ADHD", "LD"]).nullable(),
	minAge: z.number().int().min(0),
	maxAge: z.number().int().min(0),
	questionnaires: z.array(z.string().min(1)),
	inPersonAssessments: z.array(z.string().min(1)).optional().default([]),
});

const atLeastOneAssessment = (data: {
	questionnaires: string[];
	inPersonAssessments?: string[];
}) =>
	data.questionnaires.length > 0 || (data.inPersonAssessments?.length ?? 0) > 0;

const validDiagnosisForDaeval = (data: {
	daeval: "DA" | "EVAL" | "DAEVAL";
	diagnosis: "ASD" | "ADHD" | "LD" | null;
}) =>
	data.daeval === "DAEVAL"
		? data.diagnosis === "ASD" || data.diagnosis === "LD"
		: data.diagnosis === "ASD" || data.diagnosis === "ADHD";

const questionnaireRuleInputSchema = questionnaireRuleBaseSchema
	.refine(atLeastOneAssessment, {
		message: "At least one assessment is required",
	})
	.refine(validDiagnosisForDaeval, {
		message:
			"DA+Eval rules require ASD or LD; DA/Eval rules require ASD or ADHD",
		path: ["diagnosis"],
	});

async function checkAndUpdateQsBatteryStatus(
	ctx: Context,
	clientId: number,
	preloaded?: {
		client?: typeof clients.$inferSelect;
		allRules?: (typeof questionnaireRules.$inferSelect)[];
		clientQs?: (typeof questionnaires.$inferSelect)[];
	},
) {
	const session = ctx.session;
	if (!session) return;
	if (!session.user?.accessToken || !session.user?.refreshToken) return;

	const client =
		preloaded?.client ??
		(await ctx.db.query.clients.findFirst({
			where: eq(clients.id, clientId),
		}));
	if (!client) return;

	const allRules =
		preloaded?.allRules ??
		(await ctx.db.query.questionnaireRules.findMany({
			orderBy: [
				asc(questionnaireRules.daeval),
				asc(questionnaireRules.diagnosis),
				asc(questionnaireRules.minAge),
			],
		}));
	const clientQs =
		preloaded?.clientQs ??
		(await ctx.db.query.questionnaires.findMany({
			where: eq(questionnaires.clientId, clientId),
		}));

	const { rules: applicableRules } = await resolveApplicableRules(
		ctx.db,
		clientId,
		client,
		allRules,
		clientQs,
	);

	const daQTypes = new Set<string>();
	const evalQTypes = new Set<string>();
	for (const rule of applicableRules) {
		const qs = rule.questionnaires ?? [];
		if (rule.daeval === "DA" || rule.daeval === "DAEVAL") {
			for (const q of qs) daQTypes.add(q);
		}
		if (rule.daeval === "EVAL" || rule.daeval === "DAEVAL") {
			for (const q of qs) evalQTypes.add(q);
		}
	}

	if (daQTypes.size === 0 && evalQTypes.size === 0) return;

	const doneStatuses = new Set(["COMPLETED", "EXTERNAL"]);

	const isDaBatteryComplete =
		daQTypes.size > 0 &&
		[...daQTypes].every((type) =>
			clientQs.some(
				(q) =>
					q.questionnaireType === type &&
					q.status !== "ARCHIVED" &&
					doneStatuses.has(q.status ?? ""),
			),
		);

	const isEvalBatteryComplete =
		evalQTypes.size > 0 &&
		[...evalQTypes].every((type) =>
			clientQs.some(
				(q) =>
					q.questionnaireType === type &&
					q.status !== "ARCHIVED" &&
					doneStatuses.has(q.status ?? ""),
			),
		);

	const updates: { daDone?: boolean; evalDone?: boolean } = {};
	if (daQTypes.size > 0) updates.daDone = isDaBatteryComplete;
	if (evalQTypes.size > 0) updates.evalDone = isEvalBatteryComplete;

	try {
		await updatePunchData(session, clientId.toString(), updates);
		await invalidateCache(
			ctx,
			"google:sheets:punchlist",
			"google:sheets:missing-punchlist",
		);
	} catch (e) {
		ctx.logger.error(
			e,
			"Failed to update punchlist Qs Done columns after questionnaire status change",
		);
	}
}

export const questionnaireRouter = createTRPCRouter({
	getQuestionnaireList: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const foundClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!foundClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Client not found",
				});
			}

			const age = await getQuestionnaireEligibilityAge(
				ctx.db,
				input.clientId,
				foundClient.dob,
			);

			const types = await ctx.db.query.assessmentTypes.findMany({
				orderBy: [asc(assessmentTypes.name)],
				where: eq(assessmentTypes.inPerson, false),
			});

			if (types.length === 0) {
				return QUESTIONNAIRES.filter(
					(q) => q.ageRanges.min <= age && q.ageRanges.max >= age,
				);
			}

			return types.filter((t) => t.minAge <= age && t.maxAge >= age);
		}),

	/** Has the Python sidecar look in Drive for completed questionnaires' PDFs now. */
	checkPdfs: protectedProcedure
		.input(
			z
				.object({
					clientId: z.number().optional(),
					questionnaireId: z.number().optional(),
				})
				.refine((i) => i.clientId || i.questionnaireId),
		)
		.mutation(async ({ ctx, input }) => {
			const params = new URLSearchParams();
			if (input.clientId) params.set("client_id", String(input.clientId));
			if (input.questionnaireId)
				params.set("questionnaire_id", String(input.questionnaireId));

			const res = await pyFetch(
				`${env.PY_API}/questionnaires/check-pdfs?${params}`,
				{
					signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
					method: "POST",
					headers: { Cookie: ctx.headers.get("cookie") ?? "" },
				},
			);
			if (!res.ok) {
				ctx.logger.error(
					{ status: res.status },
					"Questionnaire PDF check failed",
				);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "The PDF check failed.",
				});
			}
			const result = (await res.json()) as { found: number; missing: number };
			setAuditDetail(ctx, {
				scope: input.questionnaireId
					? { questionnaireId: input.questionnaireId }
					: { clientId: input.clientId },
				found: result.found,
				missing: result.missing,
			});
			return result;
		}),

	getAllTypes: protectedProcedure.query(async ({ ctx }) => {
		return ctx.db.query.assessmentTypes.findMany({
			orderBy: [asc(assessmentTypes.name)],
		});
	}),

	createType: permissionProcedure("settings:questionnaireRules")
		.input(questionnaireTypeInputSchema)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating questionnaire type");
			return ctx.db.insert(assessmentTypes).values(input);
		}),

	updateType: permissionProcedure("settings:questionnaireRules")
		.input(z.object({ id: z.number() }).merge(questionnaireTypeInputSchema))
		.mutation(async ({ ctx, input }) => {
			const { id, ...data } = input;

			const existing = await ctx.db.query.assessmentTypes.findFirst({
				where: eq(assessmentTypes.id, id),
			});
			setAuditDetail(ctx, diffValues(existing ?? {}, data));

			ctx.logger.info(input, "Updating questionnaire type");
			await ctx.db
				.update(assessmentTypes)
				.set(data)
				.where(eq(assessmentTypes.id, id));
		}),

	deleteType: permissionProcedure("settings:questionnaireRules")
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.assessmentTypes.findFirst({
				where: eq(assessmentTypes.id, input.id),
			});
			setAuditDetail(ctx, { deleted: existing ?? null, id: input.id });

			ctx.logger.info(input, "Deleting questionnaire type");
			await ctx.db
				.delete(assessmentTypes)
				.where(eq(assessmentTypes.id, input.id));
		}),

	getAllRules: protectedProcedure.query(async ({ ctx }) => {
		return ctx.db.query.questionnaireRules.findMany({
			orderBy: [
				asc(questionnaireRules.daeval),
				asc(questionnaireRules.diagnosis),
				asc(questionnaireRules.minAge),
			],
		});
	}),

	getApplicableRules: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) return null;

			const allRules = await ctx.db.query.questionnaireRules.findMany({
				orderBy: [
					asc(questionnaireRules.daeval),
					asc(questionnaireRules.diagnosis),
					asc(questionnaireRules.minAge),
				],
			});
			const clientQs = await ctx.db.query.questionnaires.findMany({
				where: eq(questionnaires.clientId, input.clientId),
			});

			const { rules, ageInYears } = await resolveApplicableRules(
				ctx.db,
				input.clientId,
				client,
				allRules,
				clientQs,
			);

			return {
				ageInYears,
				asdAdhd: client.asdAdhd,
				rules,
			};
		}),

	createRule: permissionProcedure("settings:questionnaireRules")
		.input(questionnaireRuleInputSchema)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating questionnaire rule");
			return ctx.db.insert(questionnaireRules).values(input);
		}),

	updateRule: permissionProcedure("settings:questionnaireRules")
		.input(
			z
				.object({ id: z.number() })
				.merge(questionnaireRuleBaseSchema)
				.refine(atLeastOneAssessment, {
					message: "At least one assessment is required",
				})
				.refine(validDiagnosisForDaeval, {
					message:
						"DA+Eval rules require ASD or LD; DA/Eval rules require ASD or ADHD",
					path: ["diagnosis"],
				}),
		)
		.mutation(async ({ ctx, input }) => {
			const { id, ...data } = input;

			const existing = await ctx.db.query.questionnaireRules.findFirst({
				where: eq(questionnaireRules.id, id),
			});
			setAuditDetail(ctx, diffValues(existing ?? {}, data));

			ctx.logger.info(input, "Updating questionnaire rule");
			await ctx.db
				.update(questionnaireRules)
				.set(data)
				.where(eq(questionnaireRules.id, id));
		}),

	deleteRule: permissionProcedure("settings:questionnaireRules")
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.questionnaireRules.findFirst({
				where: eq(questionnaireRules.id, input.id),
			});
			setAuditDetail(ctx, { deleted: existing ?? null, id: input.id });

			ctx.logger.info(input, "Deleting questionnaire rule");
			await ctx.db
				.delete(questionnaireRules)
				.where(eq(questionnaireRules.id, input.id));
		}),

	/**
	 * Every non-archived questionnaire row across all clients, with the owning
	 * client's display fields, for the Database page. Filtering, sorting, and
	 * counts happen in the browser against this full list.
	 */
	listAll: permissionProcedure("pages:database").query(async ({ ctx }) => {
		const now = new Date();
		// Appointments still on the books, grouped per client: the earliest one
		// from now on, and the latest one before now.
		const activeAppointment = and(
			eq(appointments.cancelled, false),
			eq(appointments.placeholder, false),
			eq(appointments.billingOnly, false),
		);
		const upcomingQuery = ctx.db
			.select({
				clientId: appointments.clientId,
				startTime: min(appointments.startTime),
			})
			.from(appointments)
			.where(and(gte(appointments.startTime, now), activeAppointment))
			.groupBy(appointments.clientId);
		const pastQuery = ctx.db
			.select({
				clientId: appointments.clientId,
				startTime: max(appointments.startTime),
			})
			.from(appointments)
			.where(and(lt(appointments.startTime, now), activeAppointment))
			.groupBy(appointments.clientId);

		const [rows, upcomingAppointments, pastAppointments] = await Promise.all([
			ctx.db
				.select({
					id: questionnaires.id,
					clientId: clients.id,
					clientHash: clients.hash,
					clientName: clients.fullName,
					clientActive: clients.status,
					clientDriveId: clients.driveId,
					questionnaireType: questionnaires.questionnaireType,
					status: questionnaires.status,
					sent: questionnaires.sent,
					reminded: questionnaires.reminded,
					lastReminded: questionnaires.lastReminded,
					pdfFileId: questionnaires.pdfFileId,
					pdfCheckedAt: questionnaires.pdfCheckedAt,
					responseText: questionnaires.responseText,
				})
				.from(questionnaires)
				.innerJoin(clients, eq(questionnaires.clientId, clients.id))
				// A null status counts as active, and plain "!=" would drop those rows.
				.where(
					or(
						isNull(questionnaires.status),
						ne(questionnaires.status, "ARCHIVED"),
					),
				)
				.orderBy(desc(questionnaires.sent), desc(questionnaires.id)),
			upcomingQuery,
			pastQuery,
		]);

		const upcomingByClient = new Map(
			upcomingAppointments.map((a) => [a.clientId, a.startTime]),
		);
		const pastByClient = new Map(
			pastAppointments.map((a) => [a.clientId, a.startTime]),
		);
		// A client's next appointment, or their most recent one if none is upcoming.
		return rows.map((row) => {
			const upcoming = upcomingByClient.get(row.clientId);
			const past = pastByClient.get(row.clientId);
			return {
				...row,
				appointment: upcoming ?? past ?? null,
				appointmentIsPast: !upcoming && !!past,
			};
		});
	}),

	getSentQuestionnaires: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const clientWithQuestionnaires = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input),
				with: {
					questionnaires: {
						orderBy: desc(questionnaires.sent),
					},
				},
			});

			if (!clientWithQuestionnaires) {
				return null;
			}

			return clientWithQuestionnaires.questionnaires ?? null;
		}),

	/**
	 * Who changed what and when for a client's questionnaire rows, drawn from
	 * the shared `emr_audit_log` table (see `src/server/api/audit.ts`). Covers
	 * edits made in the app and the automated writes from the `questionnaires`
	 * TherapyAppointment sync and the posteval-pending cron sweep. Returns only
	 * the display fields, not the raw audit detail (that stays gated behind
	 * settings:audit-log:view).
	 */
	getQuestionnaireHistory: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const rows = await ctx.db
				.select({
					id: auditLogs.id,
					createdAt: auditLogs.createdAt,
					action: auditLogs.action,
					detail: auditLogs.detail,
					userId: auditLogs.userId,
					userEmail: auditLogs.userEmail,
					userName: users.name,
				})
				.from(auditLogs)
				.leftJoin(users, eq(auditLogs.userId, users.id))
				.where(
					and(
						eq(auditLogs.clientId, input),
						eq(auditLogs.success, true),
						inArray(auditLogs.action, QUESTIONNAIRE_HISTORY_ACTIONS),
					),
				)
				.orderBy(desc(auditLogs.createdAt))
				.limit(200);

			return rows
				.map((row) => ({
					id: row.id,
					createdAt: row.createdAt,
					actor: row.userId.startsWith("system:")
						? "Automatic"
						: (row.userName ?? row.userEmail),
					description: formatQuestionnaireHistoryEntry(row.action, row.detail),
				}))
				.filter((entry) => entry.description !== NO_DISPLAYABLE_BULK_UPDATE);
		}),

	getReminderSettings: protectedProcedure.query(async ({ ctx }) => {
		const settings = await ctx.db
			.select()
			.from(questionnaireReminderSettings)
			.limit(1);
		return (
			settings[0] ?? {
				id: 1,
				stage2OffsetDays: 14,
				stage3OffsetDays: 7,
				escalationSilenceDays: 3,
			}
		);
	}),

	updateReminderSettings: permissionProcedure("settings:questionnaireRules")
		.input(
			z.object({
				stage2OffsetDays: z.number().int().min(0),
				stage3OffsetDays: z.number().int().min(0),
				escalationSilenceDays: z.number().int().min(0),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db
				.select()
				.from(questionnaireReminderSettings)
				.limit(1);
			setAuditDetail(ctx, diffValues(existing[0] ?? {}, input));

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Updating questionnaire reminder settings",
			);
			return await ctx.db
				.insert(questionnaireReminderSettings)
				.values({ id: 1, ...input })
				.onDuplicateKeyUpdate({ set: input });
		}),

	getReminderTemplates: protectedProcedure.query(async ({ ctx }) => {
		return ctx.db
			.select()
			.from(questionnaireReminderTemplates)
			.orderBy(
				asc(questionnaireReminderTemplates.reminderIndex),
				asc(questionnaireReminderTemplates.variant),
			);
	}),

	updateReminderTemplate: permissionProcedure("settings:questionnaireRules")
		.input(z.object({ id: z.number(), message: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			const existing =
				await ctx.db.query.questionnaireReminderTemplates.findFirst({
					where: eq(questionnaireReminderTemplates.id, input.id),
				});
			setAuditDetail(
				ctx,
				diffValues(existing ?? {}, { message: input.message }),
			);

			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Updating questionnaire reminder template",
			);
			return await ctx.db
				.update(questionnaireReminderTemplates)
				.set({
					message: input.message,
					updatedBy: ctx.session.user.email,
				})
				.where(eq(questionnaireReminderTemplates.id, input.id));
		}),

	getReminderOverrides: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			return ctx.db
				.select()
				.from(questionnaireReminderOverrides)
				.where(eq(questionnaireReminderOverrides.clientId, input))
				.orderBy(desc(questionnaireReminderOverrides.sent));
		}),

	setReminderOverride: permissionProcedure(
		"clients:questionnaires:overridereminder",
	)
		.input(
			z.object({
				clientId: z.number(),
				sent: z.string(),
				reminderIndex: z.number().int().min(0).max(2),
				message: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Setting questionnaire reminder override",
			);
			const updatedBy = ctx.session.user.email;
			await ctx.db
				.insert(questionnaireReminderOverrides)
				.values({ ...input, updatedBy })
				.onDuplicateKeyUpdate({
					set: { message: input.message, updatedBy },
				});
			await ctx.db.insert(questionnaireReminderOverrideHistory).values({
				clientId: input.clientId,
				sent: input.sent,
				reminderIndex: input.reminderIndex,
				message: input.message,
				updatedBy,
			});
		}),

	clearReminderOverride: permissionProcedure(
		"clients:questionnaires:overridereminder",
	)
		.input(
			z.object({
				clientId: z.number(),
				sent: z.string(),
				reminderIndex: z.number().int().min(0).max(2),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ ...input, updatedBy: ctx.session.user.email },
				"Clearing questionnaire reminder override",
			);
			const updatedBy = ctx.session.user.email;
			await ctx.db
				.delete(questionnaireReminderOverrides)
				.where(
					and(
						eq(questionnaireReminderOverrides.clientId, input.clientId),
						eq(questionnaireReminderOverrides.sent, input.sent),
						eq(
							questionnaireReminderOverrides.reminderIndex,
							input.reminderIndex,
						),
					),
				);
			await ctx.db.insert(questionnaireReminderOverrideHistory).values({
				clientId: input.clientId,
				sent: input.sent,
				reminderIndex: input.reminderIndex,
				message: "",
				updatedBy,
			});
		}),

	// Computes the same $PLACEHOLDER values render_reminder_message() would
	// compute in the questionnaires repo (utils/messages.py), for a live,
	// accurate preview of the default/override message for one client's
	// batch without a round trip to the Python side. Keep in sync with that
	// function if the placeholder set changes.
	getReminderPreviewValues: protectedProcedure
		.input(z.object({ clientId: z.number(), sent: z.string() }))
		.query(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				with: { questionnaires: true },
			});
			const qs = client?.questionnaires ?? [];
			const activeStatuses = new Set([
				"PENDING",
				"POSTDA_PENDING",
				"POSTEVAL_PENDING",
			]);
			const linkCount = qs.filter(
				(q) => q.status && activeStatuses.has(q.status),
			).length;
			const completedCount = qs.filter((q) => q.status === "COMPLETED").length;
			const isPostda = qs.some((q) => q.status === "POSTDA_PENDING");
			const isPosteval = qs.some((q) => q.status === "POSTEVAL_PENDING");
			const variant: "DEFAULT" | "POSTDA" | "POSTEVAL" =
				isPosteval && isPostda ? "POSTDA" : isPosteval ? "POSTEVAL" : "DEFAULT";

			const settingsRows = await ctx.db
				.select()
				.from(questionnaireReminderSettings)
				.limit(1);
			const escalationDays = settingsRows[0]?.escalationSilenceDays ?? 3;

			const todayBusiness = formatInBusinessTime(new Date(), "yyyy-MM-dd");
			const distancePhrase = reminderDistancePhrase(input.sent, todayBusiness);
			const deadlineDate = reminderDeadlineDate(todayBusiness, escalationDays);

			const configRecord = await ctx.db.query.pythonConfig.findFirst({
				where: eq(pythonConfig.id, 1),
			});
			const configParsed = configRecord?.data
				? lenientPythonConfigSchema.safeParse(configRecord.data)
				: null;
			const staffName = configParsed?.success
				? configParsed.data.config.name
				: "";

			// The reminded counter is bumped for every active-pending questionnaire
			// on the client each time a reminder goes out, so a batch's rows should
			// all share the same count. Take the max as the batch's current stage.
			const remindedCount = qs
				.filter((q) => q.sent === input.sent)
				.reduce((max, q) => Math.max(max, q.reminded ?? 0), 0);

			return {
				variant,
				remindedCount,
				values: {
					$CLIENT_FNAME: client?.preferredName
						? `${client.preferredName} (${client.firstName})`
						: (client?.firstName ?? ""),
					$STAFF_NAME: staffName,
					...reminderPluralization(linkCount),
					$DISTANCE_PHRASE: distancePhrase,
					$DEADLINE_DATE: deadlineDate,
					$ESCALATION_DAYS: String(escalationDays),
					$PORTAL_LINK: REMINDER_PORTAL_LINK,
					$COMPLETED_COUNT: String(completedCount),
					$REMAINING_COUNT: String(linkCount),
				},
			};
		}),

	addQuestionnaire: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				questionnaireType: z
					.string()
					.min(1, { message: "Questionnaire type is required" }),
				link: z.url({ message: "Link must be a valid URL" }).optional(),
				sent: z.date().optional(),
				status: z.enum(QUESTIONNAIRE_STATUSES).default("PENDING"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.status === "EXTERNAL") {
				assertPermission(
					ctx.session.user,
					"clients:questionnaires:createexternal",
				);
			} else {
				assertPermission(ctx.session.user, "clients:questionnaires:create");
			}

			ctx.logger.info(input, "Creating questionnaire");

			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!client) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with id ${input.clientId} not found`,
				});
			}

			const sentDate = localDateToDateOnly(input.sent) ?? null;

			if (input.link !== undefined) {
				const linkSearch = await ctx.db.query.questionnaires.findFirst({
					where: eq(questionnaires.link, input.link),
				});

				if (linkSearch) {
					// If link exists for DIFFERENT client -> CONFLICT
					if (linkSearch.clientId !== input.clientId) {
						const existingClient = await ctx.db.query.clients.findFirst({
							where: eq(clients.id, linkSearch.clientId),
						});
						throw new TRPCError({
							code: "CONFLICT",
							message: `Questionnaire with link ${input.link} already exists for ${existingClient?.fullName}`,
						});
					}

					if (linkSearch.clientId === input.clientId) {
						if (linkSearch.status === "ARCHIVED") {
							setAuditDetail(ctx, {
								questionnaireId: linkSearch.id,
								questionnaireType: input.questionnaireType,
								reactivated: true,
								sent: sentDate,
								status: input.status,
							});
							await ctx.db
								.update(questionnaires)
								.set({
									questionnaireType: input.questionnaireType,
									sent: sentDate,
									status: input.status,
									reminded: 0,
									lastReminded: null,
								})
								.where(eq(questionnaires.id, linkSearch.id));
							await ctx.db
								.delete(failures)
								.where(
									and(
										eq(failures.clientId, input.clientId),
										or(
											eq(
												failures.reason,
												`Error assigning ${input.questionnaireType}`,
											),
											eq(
												failures.reason,
												`No link grabbed for ${input.questionnaireType}`,
											),
										),
									),
								);
							return await ctx.db.query.questionnaires.findFirst({
								where: eq(questionnaires.id, linkSearch.id),
							});
						} else {
							throw new TRPCError({
								code: "CONFLICT",
								message: `Questionnaire with link ${input.link} already exists for this client.`,
							});
						}
					}
				}
			}

			const result = await ctx.db.insert(questionnaires).values({
				clientId: input.clientId,
				questionnaireType: input.questionnaireType,
				link: input.link,
				sent: sentDate,
				status: input.status,
				reminded: 0,
				lastReminded: null,
			});

			const newId = result[0].insertId;

			await ctx.db
				.delete(failures)
				.where(
					and(
						eq(failures.clientId, input.clientId),
						or(
							eq(failures.reason, `Error assigning ${input.questionnaireType}`),
							eq(
								failures.reason,
								`No link grabbed for ${input.questionnaireType}`,
							),
						),
					),
				);

			const newQuestionnaire = await ctx.db.query.questionnaires.findFirst({
				where: eq(questionnaires.id, newId),
			});

			setAuditDetail(ctx, {
				questionnaireId: newId,
				questionnaireType: input.questionnaireType,
				sent: sentDate,
				status: input.status,
			});

			await invalidateCache(ctx, CACHE_KEY_MISSING_APPOINTMENTS);

			if (input.status === "COMPLETED" || input.status === "EXTERNAL") {
				await checkAndUpdateQsBatteryStatus(ctx, input.clientId);
			}

			return newQuestionnaire;
		}),

	addBulkQuestionnaires: permissionProcedure(
		"clients:questionnaires:createbulk",
	)
		.input(
			z.object({
				clientId: z.number(),
				text: z.string().min(1, { message: "Text input is required" }),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating bulk questionnaires");

			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});
			if (!client) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with id ${input.clientId} not found`,
				});
			}

			const parsedQuestionnaires = parseQuestionnairesFromBulkImport(
				input.text,
			).map((q) => ({
				...q,
				questionnaireType: normalizeQuestionnaireType(q.questionnaireType),
			}));

			if (parsedQuestionnaires.length === 0) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "No valid questionnaires found in the provided text",
				});
			}

			const canonicalNames = await getCanonicalQuestionnaireNames(ctx);
			const unrecognizedTypes = [
				...new Set(
					parsedQuestionnaires
						.map((q) => q.questionnaireType)
						.filter((type) => !canonicalNames.has(type)),
				),
			];

			if (unrecognizedTypes.length > 0) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Unrecognized questionnaire type(s): ${unrecognizedTypes.join(", ")}`,
				});
			}

			const questionnairesToInsert: InsertingQuestionnaire[] = [];
			const processedTypes = new Set<string>();
			const reactivated: string[] = [];
			const added: string[] = [];

			const existingRows = await ctx.db.query.questionnaires.findMany({
				where: and(
					eq(questionnaires.clientId, input.clientId),
					inArray(
						questionnaires.link,
						parsedQuestionnaires.map((q) => q.link),
					),
				),
			});
			const existingByLinkMap = new Map<
				string,
				(typeof existingRows)[number]
			>();
			for (const row of existingRows) {
				if (row.link && !existingByLinkMap.has(row.link)) {
					existingByLinkMap.set(row.link, row);
				}
			}

			for (const newQuestionnaire of parsedQuestionnaires) {
				const existingByLink = existingByLinkMap.get(newQuestionnaire.link);

				if (existingByLink) {
					if (
						existingByLink.status === "ARCHIVED" ||
						existingByLink.status === "JUST_ADDED"
					) {
						await ctx.db
							.update(questionnaires)
							.set({
								questionnaireType: newQuestionnaire.questionnaireType,
								status: "PENDING",
								sent: localDateToDateOnly(new Date()),
								reminded: 0,
								lastReminded: null,
							})
							.where(eq(questionnaires.id, existingByLink.id));
						// A repeated link later in the same text now counts as already active.
						existingByLink.status = "PENDING";
						processedTypes.add(newQuestionnaire.questionnaireType);
						reactivated.push(newQuestionnaire.questionnaireType);
					}
					// skip, link already exists in an active status
				} else {
					questionnairesToInsert.push({
						clientId: input.clientId,
						questionnaireType: newQuestionnaire.questionnaireType,
						link: newQuestionnaire.link,
						sent: localDateToDateOnly(new Date()) ?? null,
						status: "PENDING" as "PENDING",
						reminded: 0,
						lastReminded: null,
					});
					processedTypes.add(newQuestionnaire.questionnaireType);
					added.push(newQuestionnaire.questionnaireType);
				}
			}

			setAuditDetail(ctx, { added, reactivated });

			if (questionnairesToInsert.length > 0) {
				try {
					await ctx.db.transaction(async (tx) => {
						await tx.insert(questionnaires).values(questionnairesToInsert);
					});
				} catch (error) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to insert new questionnaires",
						cause: error,
					});
				}
			}

			for (const qType of processedTypes) {
				await ctx.db
					.delete(failures)
					.where(
						and(
							eq(failures.clientId, input.clientId),
							or(
								eq(failures.reason, `Error assigning ${qType}`),
								eq(failures.reason, `No link grabbed for ${qType}`),
							),
						),
					);
			}

			await invalidateCache(ctx, CACHE_KEY_MISSING_APPOINTMENTS);
			return {
				success: true,
			};
		}),

	updateQuestionnaire: permissionProcedure("clients:questionnaires:create")
		.input(
			z.object({
				id: z.number(),
				questionnaireType: z.string().min(1),
				link: z.url().optional(),
				sent: z.date().optional(),
				status: z.enum(QUESTIONNAIRE_STATUSES),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Updating questionnaire");

			if (input.link !== undefined) {
				const linkSearch = await ctx.db.query.questionnaires.findFirst({
					where: and(
						eq(questionnaires.link, input.link),
						not(eq(questionnaires.id, input.id)),
					),
				});

				if (linkSearch) {
					const existingClient = await ctx.db.query.clients.findFirst({
						where: eq(clients.id, linkSearch.clientId),
					});
					throw new TRPCError({
						code: "CONFLICT",
						message: `Questionnaire with link ${input.link} already exists for ${existingClient?.fullName}`,
					});
				}
			}

			const sentDate = localDateToDateOnly(input.sent) ?? null;

			const existing = await ctx.db.query.questionnaires.findFirst({
				where: eq(questionnaires.id, input.id),
			});

			const updateData = {
				questionnaireType: input.questionnaireType,
				link: input.link,
				sent: sentDate,
				status: input.status,
			};
			setAuditDetail(ctx, {
				questionnaireId: input.id,
				questionnaireType: input.questionnaireType,
				changes: diffValues(
					{
						questionnaireType: existing?.questionnaireType,
						link: existing?.link ?? null,
						sent: existing?.sent,
						status: existing?.status,
					},
					{
						...updateData,
						link: updateData.link ?? null,
					},
				),
			});

			await ctx.db
				.update(questionnaires)
				.set(updateData)
				.where(eq(questionnaires.id, input.id));

			if (existing && input.status !== "ARCHIVED") {
				await ctx.db
					.delete(failures)
					.where(
						and(
							eq(failures.clientId, existing.clientId),
							or(
								eq(
									failures.reason,
									`Error assigning ${input.questionnaireType}`,
								),
								eq(
									failures.reason,
									`No link grabbed for ${input.questionnaireType}`,
								),
							),
						),
					);
			}

			if (existing?.clientId !== undefined) {
				await checkAndUpdateQsBatteryStatus(ctx, existing.clientId);
			}

			return { success: true };
		}),

	deleteQuestionnaire: permissionProcedure("clients:questionnaires:create")
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Deleting questionnaire");

			const existing = await ctx.db.query.questionnaires.findFirst({
				where: eq(questionnaires.id, input.id),
			});

			setAuditDetail(ctx, {
				questionnaireId: input.id,
				questionnaireType: existing?.questionnaireType,
			});

			await ctx.db
				.update(questionnaires)
				.set({ status: "ARCHIVED" })
				.where(eq(questionnaires.id, input.id));

			return { success: true };
		}),

	bulkUpdateStatus: permissionProcedure("clients:questionnaires:create")
		.input(
			z.object({
				ids: z.array(z.number()).min(1),
				status: z.enum(QUESTIONNAIRE_STATUSES),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Bulk updating questionnaire status");

			const before = await ctx.db.query.questionnaires.findMany({
				where: inArray(questionnaires.id, input.ids),
				columns: {
					id: true,
					clientId: true,
					questionnaireType: true,
					status: true,
				},
			});

			setAuditDetail(ctx, {
				status: input.status,
				questionnaires: before.map((q) => ({
					questionnaireId: q.id,
					questionnaireType: q.questionnaireType,
					from: q.status,
					to: input.status,
				})),
			});

			await ctx.db
				.update(questionnaires)
				.set({ status: input.status })
				.where(inArray(questionnaires.id, input.ids));

			const uniqueClientIds = [...new Set(before.map((q) => q.clientId))];

			const [allRules, allClients, allClientQs] = await Promise.all([
				ctx.db.query.questionnaireRules.findMany({
					orderBy: [
						asc(questionnaireRules.daeval),
						asc(questionnaireRules.diagnosis),
						asc(questionnaireRules.minAge),
					],
				}),
				ctx.db.query.clients.findMany({
					where: inArray(clients.id, uniqueClientIds),
				}),
				ctx.db.query.questionnaires.findMany({
					where: inArray(questionnaires.clientId, uniqueClientIds),
				}),
			]);
			const clientsById = new Map(allClients.map((c) => [c.id, c]));
			const qsByClientId = new Map<
				number,
				(typeof questionnaires.$inferSelect)[]
			>();
			for (const q of allClientQs) {
				const group = qsByClientId.get(q.clientId);
				if (group) group.push(q);
				else qsByClientId.set(q.clientId, [q]);
			}

			for (const clientId of uniqueClientIds) {
				await checkAndUpdateQsBatteryStatus(ctx, clientId, {
					client: clientsById.get(clientId),
					allRules,
					clientQs: qsByClientId.get(clientId) ?? [],
				});
			}

			return { success: true };
		}),

	getDuplicateLinks: permissionProcedure(
		"issues:duplicate-questionnaires",
	).query(async ({ ctx }) => {
		return fetchIssueList(ctx, "getDuplicateLinks", () =>
			getDuplicateQuestionnaireLinksData(ctx.db),
		);
	}),

	getJustAdded: permissionProcedure("issues:just-added").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getJustAdded", () =>
				getJustAddedQuestionnairesList(ctx.db),
			);
		},
	),

	getPartialBatteries: permissionProcedure("issues:partial-battery").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getPartialBatteries", () =>
				getPartialBatteriesList(ctx),
			);
		},
	),

	getLatestScreenshot: protectedProcedure
		.input(z.object({ link: z.url() }))
		.query(async ({ input }) => {
			const screenshotDir = path.join(process.cwd(), "q-screenshots");
			const latestPath = findLatestScreenshot(input.link, screenshotDir);

			if (!latestPath) return { url: null, viaMhsPortal: false };

			const filename = path.basename(latestPath);
			const viaMhsPortal = filename.startsWith("COMPLETED_MHS_PORTAL_");

			return { url: `/api/screenshots/${filename}`, viaMhsPortal };
		}),

	getInPersonAssessments: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			return ctx.db
				.select({
					id: inPersonAssessments.id,
					clientId: inPersonAssessments.clientId,
					assessmentType: inPersonAssessments.assessmentType,
					status: inPersonAssessments.status,
					addedDate: inPersonAssessments.addedDate,
					appointmentId: inPersonAssessments.appointmentId,
					updatedAt: inPersonAssessments.updatedAt,
					appointmentStartTime: appointments.startTime,
					appointmentDaEval: appointments.daEval,
				})
				.from(inPersonAssessments)
				.leftJoin(
					appointments,
					eq(inPersonAssessments.appointmentId, appointments.id),
				)
				.where(eq(inPersonAssessments.clientId, input))
				.orderBy(asc(inPersonAssessments.assessmentType));
		}),

	getInPersonAssessmentHistory: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			return ctx.db
				.select({
					id: inPersonAssessmentHistory.id,
					assessmentType: inPersonAssessments.assessmentType,
					content: inPersonAssessmentHistory.content,
					createdAt: inPersonAssessmentHistory.createdAt,
				})
				.from(inPersonAssessmentHistory)
				.innerJoin(
					inPersonAssessments,
					eq(inPersonAssessmentHistory.assessmentId, inPersonAssessments.id),
				)
				.where(eq(inPersonAssessments.clientId, input))
				.orderBy(desc(inPersonAssessmentHistory.createdAt));
		}),

	addInPersonAssessment: permissionProcedure("clients:questionnaires:in-person")
		.input(
			z.object({
				clientId: z.number(),
				assessmentType: z.string().min(1),
				appointmentId: z.string().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await ctx.db
				.insert(inPersonAssessments)
				.ignore()
				.values({
					clientId: input.clientId,
					assessmentType: input.assessmentType,
					addedDate: localDateToDateOnly(new Date()),
					appointmentId: input.appointmentId,
				});
			await invalidateCache(ctx, CACHE_KEY_MISSING_APPOINTMENTS);
		}),

	updateInPersonAssessmentStatus: permissionProcedure(
		"clients:questionnaires:in-person",
	)
		.input(
			z.object({
				id: z.number(),
				status: z.enum(["EXTERNAL"]).nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await ctx.db
				.update(inPersonAssessments)
				.set({ status: input.status })
				.where(eq(inPersonAssessments.id, input.id));
		}),

	deleteInPersonAssessment: permissionProcedure(
		"clients:questionnaires:in-person",
	)
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.inPersonAssessments.findFirst({
				where: eq(inPersonAssessments.id, input.id),
				columns: {
					clientId: true,
					assessmentType: true,
					status: true,
					appointmentId: true,
				},
			});
			setAuditDetail(ctx, { id: input.id, deleted: existing ?? null });

			ctx.logger.info(
				{ ...input, deletedBy: ctx.session.user.email },
				"Deleting in-person assessment",
			);
			await ctx.db
				.delete(inPersonAssessments)
				.where(eq(inPersonAssessments.id, input.id));
		}),
});
