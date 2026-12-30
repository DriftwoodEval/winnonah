import { TRPCError } from "@trpc/server";
import { subDays } from "date-fns";
import { and, desc, eq, gte } from "drizzle-orm";
import z from "zod";
import { getDriveClient } from "~/lib/integrations/google";
import { setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, permissionProcedure } from "~/server/api/trpc";
import type { db as db_ } from "~/server/db";
import { clients, ddsFaxRequests } from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

/** How many days of sent faxes the Sent list keeps showing. */
const SENT_LIST_DAYS = 30;

type FileChoice = {
	selectedFileId: string | null;
	selectedFileName: string | null;
	coverNote: string | null;
};

/** Logs the request's file/cover-note choice before and after; setting one clears the other. */
async function setChoiceAuditDetail(
	ctx: Parameters<typeof setAuditDetail>[0] & { db: typeof db_ },
	id: number,
	after: FileChoice,
) {
	const before = await ctx.db.query.ddsFaxRequests.findFirst({
		where: eq(ddsFaxRequests.id, id),
		columns: { selectedFileId: true, selectedFileName: true, coverNote: true },
	});
	setAuditDetail(ctx, { id, before: before ?? null, after });
}

/** The client's Drive folder id, or null when they have none ("N/A" or unset). */
async function getDriveFolderId(db: typeof db_, clientId: number) {
	const client = await db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: { driveId: true },
	});
	return client?.driveId && client.driveId !== "N/A" ? client.driveId : null;
}

/**
 * The newest psychological evaluation PDF in the folder, from the Python
 * service (the same lookup the fax cron uses). Null when none is found or the
 * lookup fails: staff can still pick a file by hand.
 */
async function findLatestPsychEval(headers: Headers, folderId: string) {
	const res = await pyFetch(
		`/dds-requests/evaluation?folder_id=${encodeURIComponent(folderId)}`,
		{ session: headers },
	).catch(() => null);
	if (!res?.ok) return null;
	return (await res.json()) as { id: string; name: string } | null;
}

export const ddsQueueRouter = createTRPCRouter({
	decide: permissionProcedure("issues:dds-requests")
		.input(
			z.object({
				id: z.number(),
				status: z.enum(["approved", "denied"]),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.status === "approved") {
				const request = await ctx.db.query.ddsFaxRequests.findFirst({
					where: eq(ddsFaxRequests.id, input.id),
					columns: { clientId: true },
				});
				if (request?.clientId === null) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Pick a client for this fax before approving it",
					});
				}
			}
			await ctx.db
				.update(ddsFaxRequests)
				.set({
					status: input.status,
					decidedAt: new Date(),
					decidedBy: ctx.session.user.email,
				})
				.where(eq(ddsFaxRequests.id, input.id));
		}),

	/** Requests faxed to DDS in the last 30 days, newest first. */
	listSent: permissionProcedure("issues:dds-requests").query(({ ctx }) =>
		ctx.db
			.select({
				id: ddsFaxRequests.id,
				clientId: clients.id,
				clientHash: clients.hash,
				fullName: clients.fullName,
				fileName: ddsFaxRequests.selectedFileName,
				sentAt: ddsFaxRequests.sentAt,
			})
			.from(ddsFaxRequests)
			.innerJoin(clients, eq(clients.id, ddsFaxRequests.clientId))
			.where(
				and(
					eq(ddsFaxRequests.status, "sent"),
					gte(ddsFaxRequests.sentAt, subDays(new Date(), SENT_LIST_DAYS)),
				),
			)
			.orderBy(desc(ddsFaxRequests.sentAt), desc(ddsFaxRequests.id)),
	),

	/** PDFs in the client's Drive folder, newest first, for swapping the selection. */
	listClientPdfs: permissionProcedure("issues:dds-requests")
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const folderId = await getDriveFolderId(ctx.db, input.clientId);
			if (!folderId) return [];

			const response = await getDriveClient(ctx.session).files.list({
				q: `'${folderId}' in parents and mimeType = 'application/pdf' and trashed = false`,
				orderBy: "modifiedTime desc",
				pageSize: 100,
				fields: "files(id, name)",
			});
			return (response.data.files ?? []).flatMap((file) =>
				file.id && file.name ? [{ id: file.id, name: file.name }] : [],
			);
		}),

	/**
	 * Points a pending request at the right client when OCR matched the wrong
	 * one. The old file and note are replaced with the new client's latest
	 * psychological evaluation (none if not found), since they belonged to the
	 * old client.
	 */
	setClient: permissionProcedure("issues:dds-requests")
		.input(z.object({ id: z.number(), clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const request = await ctx.db.query.ddsFaxRequests.findFirst({
				where: eq(ddsFaxRequests.id, input.id),
				columns: {
					clientId: true,
					faxCategorizationId: true,
					status: true,
				},
			});
			if (request?.status !== "pending") {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Only pending requests can change client",
				});
			}
			const duplicate = await ctx.db.query.ddsFaxRequests.findFirst({
				where: and(
					eq(ddsFaxRequests.faxCategorizationId, request.faxCategorizationId),
					eq(ddsFaxRequests.clientId, input.clientId),
				),
				columns: { id: true },
			});
			if (duplicate) {
				throw new TRPCError({
					code: "CONFLICT",
					message: "That client already has a request for this fax",
				});
			}
			const folderId = await getDriveFolderId(ctx.db, input.clientId);
			const evaluation = folderId
				? await findLatestPsychEval(ctx.headers, folderId)
				: null;
			setAuditDetail(ctx, {
				id: input.id,
				before: { clientId: request.clientId },
				after: {
					clientId: input.clientId,
					selectedFileId: evaluation?.id ?? null,
				},
			});
			await ctx.db
				.update(ddsFaxRequests)
				.set({
					clientId: input.clientId,
					selectedFileId: evaluation?.id ?? null,
					selectedFileName: evaluation?.name ?? null,
					coverNote: null,
				})
				.where(eq(ddsFaxRequests.id, input.id));
		}),

	setFile: permissionProcedure("issues:dds-requests")
		.input(
			z.object({
				id: z.number(),
				fileId: z.string().min(1),
				fileName: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await setChoiceAuditDetail(ctx, input.id, {
				selectedFileId: input.fileId,
				selectedFileName: input.fileName,
				coverNote: null,
			});
			await ctx.db
				.update(ddsFaxRequests)
				.set({
					selectedFileId: input.fileId,
					selectedFileName: input.fileName,
					coverNote: null,
				})
				.where(eq(ddsFaxRequests.id, input.id));
		}),

	/** Sends the cover page alone with this note at its bottom, instead of a PDF. */
	setCoverNote: permissionProcedure("issues:dds-requests")
		.input(z.object({ id: z.number(), note: z.string().trim().min(1) }))
		.mutation(async ({ ctx, input }) => {
			await setChoiceAuditDetail(ctx, input.id, {
				selectedFileId: null,
				selectedFileName: null,
				coverNote: input.note,
			});
			await ctx.db
				.update(ddsFaxRequests)
				.set({
					selectedFileId: null,
					selectedFileName: null,
					coverNote: input.note,
				})
				.where(eq(ddsFaxRequests.id, input.id));
		}),
});
