import EventEmitter from "node:events";
import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getRecordsBlockers } from "~/lib/client-blockers";
import { NOTE_TEMPLATES } from "~/lib/constants";
import { FAILURE_RESOLVED_AT } from "~/lib/failures";
import { extractTextFromContent, insertLineIntoNotes } from "~/lib/notes-merge";
import { summarizeRecords } from "~/lib/records/records-status";
import { formatInBusinessTime } from "~/lib/utils";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import {
	sameNoteContent,
	shouldSnapshotHistory,
} from "~/server/api/note-changes";
import {
	assertPermissionOrBabyNetLimited,
	type Context,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	adminReview,
	adminReviewClaimHistory,
	clients,
	externalRecordHistory,
	externalRecordRequests,
	externalRecords,
	failures,
	notes,
	users,
} from "~/server/db/schema";
import { saveNoteInternal } from "./notes";

const externalRecordsEmitter = new EventEmitter();
externalRecordsEmitter.setMaxListeners(100);

/**
 * Copies a records note template line into the client's main notes, stamped with
 * the date and who chose it. Only templates present in `newContent` and absent from
 * `oldContent` are copied, so later edits to the records note don't repeat it.
 */
async function copyNewTemplatesToMainNotes(
	ctx: Pick<Context, "db" | "logger"> & {
		session: { user: { name?: string | null; email?: string | null } };
	},
	clientId: number,
	oldContent: unknown,
	newContent: unknown,
) {
	const oldText = oldContent ? extractTextFromContent(oldContent) : "";
	const newText = newContent ? extractTextFromContent(newContent) : "";
	const added = NOTE_TEMPLATES.filter(
		(t) => newText.includes(t.text) && !oldText.includes(t.text),
	);
	if (added.length === 0) return;

	const stamp = `(${formatInBusinessTime(new Date(), "M/d/yy")} by ${ctx.session.user.name ?? "unknown"})`;
	const existingNote = await ctx.db.query.notes.findFirst({
		where: eq(notes.clientId, clientId),
	});
	let content = (existingNote?.content as JSONContent | null) ?? {
		type: "doc",
		content: [],
	};
	for (const template of added) {
		content =
			insertLineIntoNotes(content, `${template.text} ${stamp}`) ?? content;
	}
	await saveNoteInternal(ctx, { clientId, contentJson: content });
}

/**
 * Whenever recordsNeeded is set to "Needed", this must be called so
 * records-request.py (which INNER JOINs against external_record_request)
 * can actually pick the client up. This includes charter-school clients:
 * records-request.py handles them too, matching against the charter-school
 * consent forms and the isCharter school-district contacts.
 *
 * A row from before the client's current session (a re-referral)
 * doesn't count as "already requested": records-request.py's own query
 * requires err.created_at >= sessionStartedAt, so a stale row would never
 * get acted on, and the client would never get a fresh row either.
 *
 * Within the current session, any existing row counts, whether it's still
 * pending or was already sent. This is idempotent, not a re-request: it must
 * not queue another send for a client whose records were already requested
 * this session. The explicit "request records again" action
 * (flagRecordRequest) is the only path that inserts a second row.
 */
export async function ensurePendingExternalRecordRequest(
	ctx: {
		db: Context["db"];
		session: { user: { email?: string | null } };
	},
	clientId: number,
) {
	const client = await ctx.db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: { sessionStartedAt: true },
	});

	const existingRequest = await ctx.db.query.externalRecordRequests.findFirst({
		where: and(
			eq(externalRecordRequests.clientId, clientId),
			client?.sessionStartedAt
				? gte(externalRecordRequests.createdAt, client.sessionStartedAt)
				: undefined,
		),
	});

	if (!existingRequest) {
		await ctx.db.insert(externalRecordRequests).values({
			clientId,
			createdBy: ctx.session.user.email,
		});
	}
}

const ADMIN_REVIEW_INSURANCE_SHORT_NAME = "SH";
const ADMIN_REVIEW_REVIEWER_EMAIL = "andrew@driftwoodeval.com";

/**
 * Records coming back for a client whose primary insurance is "SH" need
 * Andrew's admin review: enable it, assign it to him, and reopen it if it was
 * already submitted to notes.
 */
async function activateAdminReviewForShClient(
	ctx: { db: Context["db"]; session: { user: { email?: string | null } } },
	clientId: number,
) {
	const client = await ctx.db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: {},
		with: {
			primaryInsuranceDetails: { with: { insurance: true } },
		},
	});
	if (
		client?.primaryInsuranceDetails?.insurance.shortName !==
		ADMIN_REVIEW_INSURANCE_SHORT_NAME
	) {
		return;
	}

	const current = await ctx.db.query.adminReview.findFirst({
		where: eq(adminReview.clientId, clientId),
	});

	await ctx.db
		.insert(adminReview)
		.values({
			clientId,
			enabled: true,
			claimedUserEmail: ADMIN_REVIEW_REVIEWER_EMAIL,
			updatedBy: ctx.session.user.email,
		})
		.onDuplicateKeyUpdate({
			set: {
				enabled: true,
				claimedUserEmail: ADMIN_REVIEW_REVIEWER_EMAIL,
				submittedToNotesAt: null,
			},
		});

	if (current?.claimedUserEmail !== ADMIN_REVIEW_REVIEWER_EMAIL) {
		await ctx.db.insert(adminReviewClaimHistory).values({
			reviewId: clientId,
			userEmail: ADMIN_REVIEW_REVIEWER_EMAIL,
			setBy: ctx.session.user.email,
		});
	}
}

/**
 * Requires clients:records:requested, or the BabyNet-limited permission when
 * the client is a BabyNet client.
 */
/** The request row as it stands now, for audit diffs. Null when it is gone. */
const getRecordRequest = async (
	ctx: Context,
	requestId: number,
	clientId: number,
) => {
	const [row] = await ctx.db
		.select()
		.from(externalRecordRequests)
		.where(
			and(
				eq(externalRecordRequests.id, requestId),
				eq(externalRecordRequests.clientId, clientId),
			),
		)
		.limit(1);
	return row ?? null;
};

const assertCanManageRecordRequests = async (
	ctx: Pick<Context, "db"> & {
		session: NonNullable<Context["session"]>;
	},
	clientId: number,
) => {
	const client = await ctx.db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: {
			babyNet: true,
			primaryInsurance: true,
			secondaryInsurance: true,
		},
	});
	assertPermissionOrBabyNetLimited(
		ctx.session.user,
		"clients:records:requested",
		client ?? {},
	);
};

export const externalRecordRouter = createTRPCRouter({
	/**
	 * One row per client that has a records status set, a request, or records
	 * notes, for the Database page. Only requests from the client's current
	 * session count, the same rule the dashboard and records-request.py use.
	 * Filtering, sorting, and counts happen in the browser.
	 */
	listAll: permissionProcedure("pages:database").query(async ({ ctx }) => {
		const [clientRows, recordRows, requestRows, failureRows] =
			await Promise.all([
				ctx.db
					.select({
						id: clients.id,
						hash: clients.hash,
						fullName: clients.fullName,
						active: clients.status,
						recordsNeeded: clients.recordsNeeded,
						sessionStartedAt: clients.sessionStartedAt,
						dob: clients.dob,
						pause: clients.pause,
						autismStop: clients.autismStop,
						language: clients.language,
						referralData: clients.referralData,
					})
					.from(clients),
				ctx.db
					.select({
						clientId: externalRecords.clientId,
						hasContent:
							sql<number>`${externalRecords.content} IS NOT NULL`.mapWith(
								Boolean,
							),
						updatedAt: externalRecords.updatedAt,
					})
					.from(externalRecords),
				ctx.db
					.select({
						clientId: externalRecordRequests.clientId,
						requestedDate: externalRecordRequests.requestedDate,
						holdUntil: externalRecordRequests.holdUntil,
						createdAt: externalRecordRequests.createdAt,
					})
					.from(externalRecordRequests),
				ctx.db
					.select({
						clientId: failures.clientId,
						reason: failures.reason,
						daEval: failures.daEval,
					})
					.from(failures)
					.where(
						and(
							eq(failures.daEval, "Records"),
							lt(failures.reminded, FAILURE_RESOLVED_AT),
						),
					),
			]);

		const recordsByClientId = new Map(recordRows.map((r) => [r.clientId, r]));
		const requestsByClientId = new Map<number, typeof requestRows>();
		for (const request of requestRows) {
			const group = requestsByClientId.get(request.clientId);
			if (group) group.push(request);
			else requestsByClientId.set(request.clientId, [request]);
		}

		const failuresByClientId = new Map<number, typeof failureRows>();
		for (const failure of failureRows) {
			const group = failuresByClientId.get(failure.clientId);
			if (group) group.push(failure);
			else failuresByClientId.set(failure.clientId, [failure]);
		}

		const today = formatInBusinessTime(new Date(), "yyyy-MM-dd");

		return clientRows.flatMap((client) => {
			const record = recordsByClientId.get(client.id);
			const requests = (requestsByClientId.get(client.id) ?? []).filter(
				(request) =>
					!client.sessionStartedAt ||
					request.createdAt >= client.sessionStartedAt,
			);
			const hasContent = record?.hasContent ?? false;

			if (!client.recordsNeeded && !hasContent && requests.length === 0) {
				return [];
			}

			const summary = summarizeRecords({
				recordsNeeded: client.recordsNeeded,
				hasContent,
				requests,
				today,
			});

			return [
				{
					clientId: client.id,
					clientHash: client.hash,
					clientName: client.fullName,
					clientActive: client.active,
					recordsNeeded: client.recordsNeeded,
					status: summary.status,
					latestRequestedDate: summary.latestRequestedDate,
					requestCount: summary.requestCount,
					holdUntil: summary.holdUntil,
					// Reasons for not sending only matter until a request goes out.
					blockers:
						summary.requestCount > 0
							? []
							: getRecordsBlockers({
									client,
									failures: failuresByClientId.get(client.id) ?? [],
									hasContent,
									requests: requestsByClientId.get(client.id) ?? [],
									today,
								}),
					notesUpdatedAt: hasContent ? (record?.updatedAt ?? null) : null,
				},
			];
		});
	}),

	getExternalRecordByClientId: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input: clientId }) => {
			const [data, requests] = await Promise.all([
				ctx.db.query.externalRecords.findFirst({
					where: eq(externalRecords.clientId, clientId),
				}),
				ctx.db
					.select()
					.from(externalRecordRequests)
					.where(eq(externalRecordRequests.clientId, clientId))
					.orderBy(asc(externalRecordRequests.id)),
			]);

			if (!data && requests.length === 0) return null;

			return {
				clientId: data?.clientId ?? clientId,
				contentJson: data?.content ?? null,
				requests,
			};
		}),

	flagRecordRequest: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			await assertCanManageRecordRequests(ctx, input.clientId);
			ctx.logger.info(input, "Flagging record request");

			const requests = await ctx.db.transaction(async (tx) => {
				await tx.insert(externalRecordRequests).values({
					clientId: input.clientId,
					createdBy: ctx.session.user.email,
				});

				const existing = await tx.query.externalRecords.findFirst({
					where: eq(externalRecords.clientId, input.clientId),
				});
				if (!existing) {
					await tx.insert(externalRecords).values({
						clientId: input.clientId,
						updatedBy: ctx.session.user.email,
					});
				}

				return tx
					.select()
					.from(externalRecordRequests)
					.where(eq(externalRecordRequests.clientId, input.clientId))
					.orderBy(asc(externalRecordRequests.id));
			});

			externalRecordsEmitter.emit("externalRecordsNoteUpdate", {
				clientId: input.clientId,
				requests,
			});

			return requests;
		}),

	cancelRecordRequest: protectedProcedure
		.input(z.object({ requestId: z.number(), clientId: z.number() }))
		.mutation(async ({ ctx, input }) => {
			await assertCanManageRecordRequests(ctx, input.clientId);
			ctx.logger.info(input, "Cancelling record request");

			const before = await getRecordRequest(
				ctx,
				input.requestId,
				input.clientId,
			);
			// Only a still-pending (unsent) request can be cancelled. A row with a
			// requestedDate has already gone out and is part of the record. The
			// audit entry keeps the deleted row so the cancel can be undone by hand.
			setAuditDetail(ctx, {
				requestId: input.requestId,
				deleted: before?.requestedDate ? null : before,
			});
			await ctx.db
				.delete(externalRecordRequests)
				.where(
					and(
						eq(externalRecordRequests.id, input.requestId),
						eq(externalRecordRequests.clientId, input.clientId),
						sql`${externalRecordRequests.requestedDate} IS NULL`,
					),
				);

			const requests = await ctx.db
				.select()
				.from(externalRecordRequests)
				.where(eq(externalRecordRequests.clientId, input.clientId))
				.orderBy(asc(externalRecordRequests.id));

			externalRecordsEmitter.emit("externalRecordsNoteUpdate", {
				clientId: input.clientId,
				requests,
			});

			return requests;
		}),

	setRecordRequestDate: protectedProcedure
		.input(
			z.object({
				requestId: z.number(),
				clientId: z.number(),
				requestedDate: z.string().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertCanManageRecordRequests(ctx, input.clientId);
			ctx.logger.info(input, "Setting record request date");

			const before = await getRecordRequest(
				ctx,
				input.requestId,
				input.clientId,
			);
			setAuditDetail(ctx, {
				requestId: input.requestId,
				changes: diffValues(
					before,
					before && { ...before, requestedDate: input.requestedDate },
				),
			});

			await ctx.db
				.update(externalRecordRequests)
				.set({ requestedDate: input.requestedDate })
				.where(
					and(
						eq(externalRecordRequests.id, input.requestId),
						eq(externalRecordRequests.clientId, input.clientId),
					),
				);

			if (input.requestedDate !== null) {
				await ctx.db
					.update(failures)
					.set({ reminded: sql`reminded + ${FAILURE_RESOLVED_AT}` })
					.where(
						and(
							eq(failures.clientId, input.clientId),
							eq(failures.daEval, "Records"),
						),
					);
			}

			const requests = await ctx.db
				.select()
				.from(externalRecordRequests)
				.where(eq(externalRecordRequests.clientId, input.clientId))
				.orderBy(asc(externalRecordRequests.id));

			externalRecordsEmitter.emit("externalRecordsNoteUpdate", {
				clientId: input.clientId,
				requests,
			});

			return requests;
		}),

	setRecordRequestHoldUntil: protectedProcedure
		.input(
			z.object({
				requestId: z.number(),
				clientId: z.number(),
				holdUntil: z.string().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertCanManageRecordRequests(ctx, input.clientId);
			ctx.logger.info(input, "Setting record request hold until");

			const before = await getRecordRequest(
				ctx,
				input.requestId,
				input.clientId,
			);
			setAuditDetail(ctx, {
				requestId: input.requestId,
				changes: diffValues(
					before,
					before && { ...before, holdUntil: input.holdUntil },
				),
			});

			await ctx.db
				.update(externalRecordRequests)
				.set({ holdUntil: input.holdUntil })
				.where(
					and(
						eq(externalRecordRequests.id, input.requestId),
						eq(externalRecordRequests.clientId, input.clientId),
					),
				);
		}),

	setRecordRequestMessage: protectedProcedure
		.input(
			z.object({
				requestId: z.number(),
				clientId: z.number(),
				message: z.string().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertCanManageRecordRequests(ctx, input.clientId);
			ctx.logger.info(input, "Setting record request message");

			const before = await getRecordRequest(
				ctx,
				input.requestId,
				input.clientId,
			);
			setAuditDetail(ctx, {
				requestId: input.requestId,
				changes: diffValues(
					before,
					before && { ...before, customMessage: input.message },
				),
			});

			await ctx.db
				.update(externalRecordRequests)
				.set({ customMessage: input.message })
				.where(
					and(
						eq(externalRecordRequests.id, input.requestId),
						eq(externalRecordRequests.clientId, input.clientId),
					),
				);
		}),

	onExternalRecordNoteUpdate: protectedProcedure
		.input(z.number()) // clientId
		.subscription(async function* ({ input: clientId, signal }) {
			type ExternalRecordRequest = typeof externalRecordRequests.$inferSelect;
			// Create a promise-based queue for events
			const eventQueue: Array<{
				clientId: number;
				// biome-ignore lint/suspicious/noExplicitAny: JSON
				contentJson?: any;
				requests?: ExternalRecordRequest[];
			}> = [];
			let resolveNext: (() => void) | null = null;

			const onUpdate = (data: {
				clientId: number;
				// biome-ignore lint/suspicious/noExplicitAny: JSON
				contentJson?: any;
				requests?: ExternalRecordRequest[];
			}) => {
				// Only queue events for this specific client
				if (data.clientId === clientId) {
					eventQueue.push(data);
					if (resolveNext) {
						resolveNext();
						resolveNext = null;
					}
				}
			};

			externalRecordsEmitter.on("externalRecordsNoteUpdate", onUpdate);

			try {
				while (!signal?.aborted) {
					// Wait for an event if queue is empty
					if (eventQueue.length === 0) {
						await new Promise<void>((resolve) => {
							resolveNext = resolve;
							signal?.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
					}

					// Yield all queued events
					while (eventQueue.length > 0) {
						const event = eventQueue.shift();
						if (event) {
							yield event;
						}
					}
				}
			} finally {
				// Cleanup when subscription ends
				externalRecordsEmitter.off("externalRecordsNoteUpdate", onUpdate);
			}
		}),

	updateExternalRecordNote: permissionProcedure("clients:records:reviewed")
		.input(
			z.object({
				clientId: z.number(),
				contentJson: z.any().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				ctx.logger.info(
					{ clientId: input.clientId },
					"Updating external records note",
				);

				let recordsReceived = false;
				let previousContent: unknown = null;
				let savedContent: unknown = null;
				const changed = await ctx.db.transaction(async (tx) => {
					const currentRecordNote = await tx.query.externalRecords.findFirst({
						where: eq(externalRecords.clientId, input.clientId),
					});

					if (!currentRecordNote) {
						// No row yet (e.g. requests exist but record was never created) — insert it
						await tx.insert(externalRecords).values({
							clientId: input.clientId,
							content: input.contentJson,
							updatedBy: ctx.session.user.email,
						});
						recordsReceived = true;
						savedContent = input.contentJson;
						return true;
					}

					const newContent =
						input.contentJson !== undefined
							? input.contentJson
							: currentRecordNote.content;

					if (!sameNoteContent(currentRecordNote.content, newContent)) {
						previousContent = currentRecordNote.content;
						savedContent = newContent;
						if (currentRecordNote.content === null) {
							recordsReceived = true;
						}

						if (
							shouldSnapshotHistory(
								currentRecordNote,
								ctx.session.user.email,
							) &&
							currentRecordNote.content !== null
						) {
							await tx.insert(externalRecordHistory).values({
								externalRecordId: currentRecordNote.clientId,
								content: currentRecordNote.content,
								updatedBy: currentRecordNote.updatedBy,
							});
						} else {
							ctx.logger.debug(
								{ clientId: input.clientId },
								"Skipping history log (squash edit)",
							);
						}

						await tx
							.update(externalRecords)
							.set({
								content: input.contentJson,
								updatedBy: ctx.session.user.email,
							})
							.where(eq(externalRecords.clientId, input.clientId));

						const textContent = extractTextFromContent(newContent);
						if (textContent.includes("autism is listed in the records")) {
							await tx
								.update(clients)
								.set({ autismStop: true })
								.where(eq(clients.id, input.clientId));
						}

						return true;
					}

					ctx.logger.debug(
						{ clientId: input.clientId },
						"No changes detected in note",
					);
					return false;
				});

				if (recordsReceived) {
					await activateAdminReviewForShClient(ctx, input.clientId);
				}

				if (changed) {
					await copyNewTemplatesToMainNotes(
						ctx,
						input.clientId,
						previousContent,
						savedContent,
					);
					const updatedNote = await ctx.db.query.externalRecords.findFirst({
						where: eq(externalRecords.clientId, input.clientId),
					});

					if (updatedNote) {
						externalRecordsEmitter.emit("externalRecordsNoteUpdate", {
							clientId: updatedNote.clientId,
							contentJson: updatedNote.content,
						});
					}
				}

				return { success: true };
			} catch (error) {
				console.error("Update record error:", error);

				if (error instanceof TRPCError) {
					throw error;
				}

				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						error instanceof Error ? error.message : "Failed to update record",
					cause: error,
				});
			}
		}),

	createRecordNote: permissionProcedure("clients:records:reviewed")
		.input(
			z.object({
				clientId: z.number(),
				contentJson: z.any().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(
				{ clientId: input.clientId },
				`Creating external records note`,
			);

			const notePayload = {
				clientId: input.clientId,
				content: input.contentJson,
				updatedBy: ctx.session.user.email,
			};

			await ctx.db.insert(externalRecords).values(notePayload);

			const textContent = extractTextFromContent(input.contentJson);
			if (textContent.includes("autism is listed in the records")) {
				await ctx.db
					.update(clients)
					.set({ autismStop: true })
					.where(eq(clients.id, input.clientId));
			}

			await activateAdminReviewForShClient(ctx, input.clientId);
			await copyNewTemplatesToMainNotes(
				ctx,
				input.clientId,
				null,
				input.contentJson,
			);

			const newRecordNote = await ctx.db.query.externalRecords.findFirst({
				where: eq(externalRecords.clientId, input.clientId),
			});

			if (!newRecordNote) {
				throw new Error("Failed to retrieve the newly created record.");
			}

			externalRecordsEmitter.emit("externalRecordsNoteUpdate", {
				clientId: newRecordNote.clientId,
				contentJson: newRecordNote.content,
			});

			return newRecordNote;
		}),

	getHistory: protectedProcedure
		.input(z.object({ noteId: z.number() }))
		.query(async ({ ctx, input }) => {
			const history = await ctx.db
				.select({
					id: externalRecordHistory.id,
					content: externalRecordHistory.content,
					updatedBy: externalRecordHistory.updatedBy,
					createdAt: externalRecordHistory.createdAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(externalRecordHistory)
				.leftJoin(users, eq(externalRecordHistory.updatedBy, users.email))
				.where(eq(externalRecordHistory.externalRecordId, input.noteId))
				.orderBy(desc(externalRecordHistory.createdAt));

			const current = await ctx.db
				.select({
					id: externalRecords.clientId,
					content: externalRecords.content,
					updatedBy: externalRecords.updatedBy,
					createdAt: externalRecords.updatedAt,
					updatedByName: users.name,
					updatedByImage: users.image,
				})
				.from(externalRecords)
				.leftJoin(users, eq(externalRecords.updatedBy, users.email))
				.where(eq(externalRecords.clientId, input.noteId))
				.limit(1);

			if (!current[0]) return [];

			const currentVersion = {
				...current[0],
				id: -1,
				isCurrent: true,
			};

			return [currentVersion, ...history];
		}),
});
