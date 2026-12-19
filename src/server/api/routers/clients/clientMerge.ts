import { createHash } from "node:crypto";
import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, ne, not, or } from "drizzle-orm";
import { z } from "zod";
import { fetchIssueList } from "~/lib/cache";
import { renameDriveFolder } from "~/lib/integrations/google";
import { getDuplicateNamesList } from "~/lib/issues/issue-lists";
import { isNotesOnlyClientId, localDateToDateOnly } from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import {
	isNotesOnly,
	matchNotesOnlyToReal,
	preferExactMatches,
} from "~/server/api/routers/clients/clientHelpers";
import { ensurePendingExternalRecordRequest } from "~/server/api/routers/clients/externalRecords";
import {
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	clientRelated,
	clients,
	duplicateNameIgnore,
	notes,
} from "~/server/db/schema";

// Merge suggestions, duplicate detection, notes-only clients, and
// related-client links. Merged into `clientRouter` in client.ts, so callers
// still use `api.client.<name>`.
export const clientMergeRouter = createTRPCRouter({
	getNotesOnlyClients: permissionProcedure("clients:merge").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getNotesOnlyClients", async () => {
				const notesOnlyClients = await ctx.db.query.clients.findMany({
					where: and(isNotesOnly, eq(clients.status, true)),
					orderBy: asc(clients.addedDate),
				});

				return notesOnlyClients;
			});
		},
	),

	getMergeSuggestionsForClient: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const targetIsNotesOnly = isNotesOnlyClientId(input.clientId);

			const [targetClient, candidates] = await Promise.all([
				ctx.db.query.clients.findFirst({
					where: eq(clients.id, input.clientId),
				}),
				ctx.db.query.clients.findMany({
					where: and(
						eq(clients.status, true),
						targetIsNotesOnly ? not(isNotesOnly) : isNotesOnly,
					),
				}),
			]);

			if (!targetClient) {
				return { suggestedRealClients: [], suggestedNotesOnlyClients: [] };
			}

			if (targetIsNotesOnly) {
				const notesOnlyName = targetClient.fullName.toLowerCase();
				const suggestedRealClients = preferExactMatches(
					candidates
						.map((real) => ({
							...real,
							...matchNotesOnlyToReal(notesOnlyName, real),
						}))
						.filter((c) => c.isMatch),
				)
					.sort((a, b) => a.distance - b.distance)
					.slice(0, 5);
				return { suggestedRealClients, suggestedNotesOnlyClients: [] };
			}

			const suggestedNotesOnlyClients = preferExactMatches(
				candidates
					.map((notesOnly) => ({
						...notesOnly,
						...matchNotesOnlyToReal(
							notesOnly.fullName.toLowerCase(),
							targetClient,
						),
					}))
					.filter((c) => c.isMatch),
			);
			return {
				suggestedRealClients: [],
				suggestedNotesOnlyClients: suggestedNotesOnlyClients,
			};
		}),

	getMergeSuggestions: permissionProcedure("clients:merge").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getMergeSuggestions", async () => {
				const allClients = await ctx.db.query.clients.findMany({
					where: eq(clients.status, true),
				});

				const notesOnlyClients = allClients.filter((c) =>
					isNotesOnlyClientId(c.id),
				);
				const realClients = allClients.filter(
					(c) => !isNotesOnlyClientId(c.id),
				);

				const suggestions: {
					notesOnlyClient: typeof clients.$inferSelect;
					suggestedRealClients: (typeof clients.$inferSelect & {
						distance: number;
					})[];
				}[] = [];

				for (const notesOnly of notesOnlyClients) {
					const notesOnlyName = notesOnly.fullName.toLowerCase();

					const matchingRealClients = preferExactMatches(
						realClients
							.map((real) => ({
								...real,
								...matchNotesOnlyToReal(notesOnlyName, real),
							}))
							.filter((c) => c.isMatch),
					)
						.sort((a, b) => a.distance - b.distance)
						.slice(0, 5);

					if (matchingRealClients.length > 0) {
						suggestions.push({
							notesOnlyClient: notesOnly,
							suggestedRealClients: matchingRealClients,
						});
					}
				}

				return suggestions;
			});
		},
	),

	getDuplicateNames: permissionProcedure("issues:duplicate-names").query(
		async ({ ctx }) => {
			return fetchIssueList(ctx, "getDuplicateNames", () =>
				getDuplicateNamesList(ctx.db),
			);
		},
	),

	ignoreDuplicateNamePair: permissionProcedure("issues:duplicate-names")
		.input(z.object({ clientIdA: z.number(), clientIdB: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const idA = Math.min(input.clientIdA, input.clientIdB);
			const idB = Math.max(input.clientIdA, input.clientIdB);

			await ctx.db
				.insert(duplicateNameIgnore)
				.values({ clientIdA: idA, clientIdB: idB })
				.onDuplicateKeyUpdate({ set: { clientIdA: idA } });
		}),

	createNotesOnly: permissionProcedure("clients:notes-only")
		.input(
			z.object({
				firstName: z
					.string({ error: "First name is required" })
					.min(1, "First name is required"),
				lastName: z
					.string({ error: "Last name is required" })
					.min(1, "Last name is required"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Creating notes only client");

			const id = Math.floor(10000 + Math.random() * 90000); // Random 5 digit number
			await ctx.db.insert(clients).values({
				id: id,
				hash: createHash("md5").update(String(id)).digest("hex"),
				dob: "1970-01-01",
				firstName: input.firstName,
				lastName: input.lastName,
				fullName: `${input.firstName} ${input.lastName}`,
				addedDate: localDateToDateOnly(new Date()),
			});

			const newClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, id),
			});

			if (!newClient) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to create client: could not retrieve new client.",
				});
			}

			setAuditDetail(ctx, {
				...input,
				clientId: id,
				hash: newClient.hash,
				fullName: newClient.fullName,
			});
			return newClient.hash;
		}),

	linkRelated: permissionProcedure("clients:related")
		.input(
			z.object({
				idA: z.number(),
				idB: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.idA === input.idB)
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "A client cannot be related to themselves",
				});

			ctx.logger.info(
				{ ...input, linkedBy: ctx.session.user.email },
				"Linking related clients",
			);

			return await ctx.db.transaction(async (tx) => {
				await tx
					.insert(clientRelated)
					.values([
						{ clientId: input.idA, relatedClientId: input.idB },
						{ clientId: input.idB, relatedClientId: input.idA },
					])
					.onDuplicateKeyUpdate({ set: { clientId: input.idA } });
			});
		}),

	unlinkRelated: permissionProcedure("clients:related")
		.input(
			z.object({
				idA: z.number(),
				idB: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.idA === input.idB)
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "A client cannot be related to themselves",
				});

			ctx.logger.info(
				{ ...input, unlinkedBy: ctx.session.user.email },
				"Unlinking related clients",
			);

			return await ctx.db.transaction(async (tx) => {
				await tx
					.delete(clientRelated)
					.where(
						or(
							and(
								eq(clientRelated.clientId, input.idA),
								eq(clientRelated.relatedClientId, input.idB),
							),
							and(
								eq(clientRelated.clientId, input.idB),
								eq(clientRelated.relatedClientId, input.idA),
							),
						),
					);
			});
		}),

	getSuggestedRelatedByPhone: protectedProcedure
		.input(z.object({ clientId: z.number() }))
		.query(async ({ ctx, input }) => {
			const target = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
				columns: { phoneNumber: true },
			});

			if (!target?.phoneNumber) return [];

			const [matches, existingRelations] = await Promise.all([
				ctx.db.query.clients.findMany({
					where: and(
						eq(clients.phoneNumber, target.phoneNumber),
						ne(clients.id, input.clientId),
					),
					columns: { id: true, fullName: true, hash: true },
				}),
				ctx.db.query.clientRelated.findMany({
					where: eq(clientRelated.clientId, input.clientId),
					columns: { relatedClientId: true },
				}),
			]);

			const linkedIds = new Set(
				existingRelations.map((r) => r.relatedClientId),
			);
			return matches.filter((c) => !linkedIds.has(c.id));
		}),

	replaceNotes: permissionProcedure("clients:merge")
		.input(
			z.object({
				clientId: z.number(),
				fakeClientId: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			ctx.logger.info(input, "Merging notes only client");

			const { clientId, fakeClientId } = input;

			const [realClientNote] = await ctx.db
				.select()
				.from(notes)
				.where(eq(notes.clientId, clientId))
				.limit(1);

			const [fakeClientNote] = await ctx.db
				.select()
				.from(notes)
				.where(eq(notes.clientId, fakeClientId))
				.limit(1);

			const [realClient] = await ctx.db
				.select()
				.from(clients)
				.where(eq(clients.id, clientId))
				.limit(1);

			const [fakeClient] = await ctx.db
				.select()
				.from(clients)
				.where(eq(clients.id, fakeClientId))
				.limit(1);

			if (!fakeClientNote || !realClient || !fakeClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Client data does not exist for merge operation.",
				});
			}

			const fakeContent = fakeClientNote.content as JSONContent;
			const fakeTitle = fakeClientNote.title;

			const fakeHasContent =
				fakeContent?.content &&
				Array.isArray(fakeContent.content) &&
				fakeContent.content.length > 0;

			if (!fakeHasContent && !fakeTitle) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						'"Notes Only" client is empty. It must have content or a title to merge.',
				});
			}

			let mergedTitle: string | null;

			if (realClientNote?.title && fakeTitle) {
				mergedTitle = `${realClientNote.title} | ${fakeTitle}`;
			} else if (realClientNote?.title) {
				mergedTitle = realClientNote.title;
			} else if (fakeTitle) {
				mergedTitle = fakeTitle;
			} else {
				mergedTitle = null;
			}

			let mergedContent: JSONContent;
			// Default covers both "kept real" branches below.
			let mergeMode = "kept real";
			let fakeDriveIdMoved = false;

			if (realClientNote) {
				// Real note exists. Check if we need to merge content.
				const realContent = realClientNote.content as JSONContent;

				if (!realContent?.content || !Array.isArray(realContent.content)) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message:
							"Imported client note content is not in the expected Tiptap format.",
					});
				}

				const realHasContent = realContent.content.length > 0;

				if (realHasContent && fakeHasContent) {
					mergeMode = "concatenated";
					// Both have content. Merge content with a separator.
					const separator = { type: "paragraph" }; // Using an empty paragraph as separator

					mergedContent = {
						type: "doc",
						content: [
							...(realContent.content || []),
							separator,
							...(fakeContent.content || []),
						],
					};
				} else if (realHasContent) {
					// Only real note has content (fake note has only title, or is empty content). Keep real content.
					mergedContent = realContent;
				} else if (fakeHasContent) {
					mergeMode = "used fake";
					// SOnly fake note has content (real note has only title, or is empty content). Use fake content.
					mergedContent = fakeContent;
				} else {
					// Neither has content (e.g., both have only titles). Keep real content structure, even though empty.
					mergedContent = realContent;
				}

				// Update the existing note.
				await ctx.db
					.update(notes)
					.set({
						content: mergedContent,
						updatedAt: new Date(),
						title: mergedTitle,
					})
					.where(eq(notes.clientId, clientId));
			} else {
				mergeMode = "created";
				// Real note does not exist. Create a new one.
				mergedContent = fakeHasContent
					? fakeContent
					: { type: "doc", content: [] };

				// Insert a new note entry for the real client.
				await ctx.db.insert(notes).values({
					clientId: clientId,
					content: mergedContent,
					title: mergedTitle,
				});
			}

			await ctx.db
				.update(clients)
				.set({ status: false })
				.where(eq(clients.id, fakeClientId));

			if (fakeClient.recordsNeeded) {
				await ctx.db
					.update(clients)
					.set({ recordsNeeded: fakeClient.recordsNeeded })
					.where(eq(clients.id, clientId));

				if (fakeClient.recordsNeeded === "Needed") {
					await ensurePendingExternalRecordRequest(ctx, clientId);
				}
			}

			if (fakeClient.asdAdhd) {
				await ctx.db
					.update(clients)
					.set({ asdAdhd: fakeClient.asdAdhd })
					.where(eq(clients.id, clientId));
			}

			if (fakeClient.referralData?.notes) {
				const realNotes = (realClient.referralData?.notes ?? "").trim();
				const fakeNotes = fakeClient.referralData.notes.trim();
				const mergedNotes = realNotes
					? `${realNotes} | ${fakeNotes}`
					: fakeNotes;
				await ctx.db
					.update(clients)
					.set({
						referralData: { ...realClient.referralData, notes: mergedNotes },
					})
					.where(eq(clients.id, clientId));
			}

			if (fakeClient.language) {
				await ctx.db
					.update(clients)
					.set({ language: fakeClient.language })
					.where(eq(clients.id, clientId));
			}

			if (
				fakeClient.driveId &&
				fakeClient.driveId !== "N/A" &&
				(!realClient.driveId || realClient.driveId === "N/A")
			) {
				await ctx.db
					.update(clients)
					.set({ driveId: fakeClient.driveId })
					.where(eq(clients.id, clientId));

				// The folder now belongs to the real client; free it so the unique
				// folder check doesn't block re-linking it later.
				await ctx.db
					.update(clients)
					.set({ driveId: null })
					.where(eq(clients.id, fakeClientId));
				fakeDriveIdMoved = true;

				if (ctx.session.user.accessToken && ctx.session.user.refreshToken) {
					try {
						await renameDriveFolder(
							ctx.session,
							fakeClient.driveId,
							clientId.toString(),
							realClient.fullName,
						);
					} catch (error) {
						ctx.logger.error(
							{ error, folderId: fakeClient.driveId, clientId },
							"Failed to rename drive folder during merge",
						);
					}
				}
			}

			setAuditDetail(ctx, {
				clientId,
				fakeClientId,
				mergedTitle,
				mergeMode,
				fakeClientArchived: true,
				fakeClientDriveIdFreed: fakeDriveIdMoved,
			});

			return {
				success: true,
				message: `Merged ${fakeClient.fullName}'s notes/title into ${realClient.fullName}.`,
			};
		}),
});
