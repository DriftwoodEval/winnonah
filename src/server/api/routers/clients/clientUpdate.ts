import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { and, eq, not } from "drizzle-orm";
import { z } from "zod";
import { CLIENT_COLOR_KEYS } from "~/lib/colors";
import { ALLOWED_ASD_ADHD_VALUES } from "~/lib/constants";
import { updatePunchData } from "~/lib/integrations/google";
import { insertLineIntoNotes } from "~/lib/notes-merge";
import {
	formatInBusinessTime,
	hasPermission,
	isBabyNetInsurance,
	isNotesOnlyClientId,
} from "~/lib/utils";
import { referralDataSchema } from "~/lib/validations/config";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { ensurePendingExternalRecordRequest } from "~/server/api/routers/clients/externalRecords";
import { saveNoteInternal } from "~/server/api/routers/clients/notes";
import {
	assertPermission,
	createTRPCRouter,
	protectedProcedure,
} from "~/server/api/trpc";
import { clients, notes } from "~/server/db/schema";
import { pyFetch } from "~/server/py-api";

// Edits to a client record. Merged into `clientRouter` in client.ts, so callers
// still use `api.client.<name>`.
export const clientUpdateRouter = createTRPCRouter({
	update: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				color: z.enum(CLIENT_COLOR_KEYS).optional(),
				schoolDistrict: z.string().optional(),
				latitude: z.string().optional(),
				longitude: z.string().optional(),
				flag: z.string().nullish().optional(),
				highPriority: z.boolean().optional(),
				alreadyDx: z.boolean().optional(),
				pause: z.boolean().optional(),
				babyNet: z.boolean().optional(),
				eiContactId: z.number().nullable().optional(),
				eiRemindersEnabled: z.boolean().optional(),
				interpreterId: z.number().nullable().optional(),
				interpreterRemindersEnabled: z.boolean().optional(),
				driveId: z.string().optional(),
				status: z.boolean().optional(),
				recordsNeeded: z.enum(["Needed", "Not Needed"]).optional(),
				babyNetERNeeded: z.boolean().optional(),
				babyNetERDownloaded: z.boolean().optional(),
				evaluationInProcess: z.boolean().optional(),
				asdAdhd: z.enum(ALLOWED_ASD_ADHD_VALUES).nullable().optional(),
				language: z.string().optional(),
				referralData: referralDataSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const currentClient = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input.clientId),
			});

			if (!currentClient) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: `Client with ID ${input.clientId} not found`,
				});
			}

			if (
				input.status !== undefined &&
				input.status !== currentClient.status &&
				!isNotesOnlyClientId(input.clientId)
			) {
				throw new TRPCError({
					code: "NOT_IMPLEMENTED",
					message:
						"Imported client's status can only be edited at source data.",
				});
			}

			// A babynet-limited holder can make these specific changes without the
			// full permission, but only for a BabyNet client.
			const babyNetLimited =
				isBabyNetInsurance(currentClient) &&
				hasPermission(
					ctx.session.user.permissions,
					"clients:referral:babynet-limited",
				);

			const permissionsToCheck = [
				...(input.color !== undefined && input.color !== currentClient.color
					? (["clients:color"] as const)
					: []),
				...(input.schoolDistrict !== undefined &&
				input.schoolDistrict !== currentClient.schoolDistrict
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.latitude !== undefined &&
				input.latitude !== currentClient.latitude
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.longitude !== undefined &&
				input.longitude !== currentClient.longitude
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.flag !== undefined && input.flag !== currentClient.flag
					? (["clients:schooldistrict"] as const)
					: []),
				...(input.highPriority !== undefined &&
				input.highPriority !== currentClient.highPriority
					? (["clients:priority"] as const)
					: []),
				...(input.alreadyDx !== undefined &&
				input.alreadyDx !== currentClient.alreadyDx
					? (["clients:alreadydx"] as const)
					: []),
				...(input.pause !== undefined && input.pause !== currentClient.pause
					? (["clients:pause"] as const)
					: []),
				...(input.babyNet !== undefined &&
				input.babyNet !== currentClient.babyNet
					? (["clients:babynet"] as const)
					: []),
				...((input.eiContactId !== undefined &&
					input.eiContactId !== currentClient.eiContactId) ||
				(input.eiRemindersEnabled !== undefined &&
					input.eiRemindersEnabled !== currentClient.eiRemindersEnabled) ||
				(input.interpreterId !== undefined &&
					input.interpreterId !== currentClient.interpreterId) ||
				(input.interpreterRemindersEnabled !== undefined &&
					input.interpreterRemindersEnabled !==
						currentClient.interpreterRemindersEnabled)
					? (["clients:ei-reminders"] as const)
					: []),
				...(input.driveId !== undefined &&
				input.driveId !== currentClient.driveId
					? (["clients:drive"] as const)
					: []),
				...(input.status !== undefined && input.status !== currentClient.status
					? (["clients:notes-only"] as const)
					: []),
				...((input.recordsNeeded !== undefined &&
					input.recordsNeeded !== currentClient.recordsNeeded) ||
				(input.babyNetERNeeded !== undefined &&
					input.babyNetERNeeded !== currentClient.babyNetERNeeded)
					? (["clients:records:needed"] as const)
					: []),
				...(input.babyNetERDownloaded !== undefined &&
				input.babyNetERDownloaded !== currentClient.babyNetERDownloaded
					? (["clients:records:babynet"] as const)
					: []),
				...(input.evaluationInProcess !== undefined &&
				input.evaluationInProcess !== currentClient.evaluationInProcess
					? (["clients:records:evaluation"] as const)
					: []),
				...(input.asdAdhd !== undefined &&
				input.asdAdhd !== currentClient.asdAdhd &&
				!babyNetLimited
					? (["clients:asdadhd"] as const)
					: []),
				...(input.language !== undefined &&
				input.language !== currentClient.language
					? (["clients:language"] as const)
					: []),
				...(input.referralData !== undefined &&
				JSON.stringify(input.referralData) !==
					JSON.stringify(currentClient.referralData)
					? (() => {
							const current = currentClient.referralData ?? {};
							const updates = input.referralData;

							// Check if reach_out status is being changed
							const reachOutChanged =
								updates.needsReachOut !== current.needsReachOut &&
								(updates.needsReachOut === "reach_out" ||
									(updates.needsReachOut === null &&
										current.needsReachOut === "reach_out"));

							if (reachOutChanged) {
								return babyNetLimited
									? []
									: (["clients:referral:infobox"] as const);
							}

							const reviewChanged =
								updates.needsReachOut !== current.needsReachOut &&
								(updates.needsReachOut === "review" ||
									current.needsReachOut === "review");

							if (reviewChanged && babyNetLimited) {
								return [];
							}

							return ["clients:referral:fillout"] as const;
						})()
					: []),
			];

			if (permissionsToCheck.length > 0) {
				assertPermission(ctx.session.user, permissionsToCheck);
			}

			ctx.logger.info(input, "Updating client");

			const updateData: {
				color?: (typeof CLIENT_COLOR_KEYS)[number];
				schoolDistrict?: string;
				latitude?: string;
				longitude?: string;
				highPriority?: boolean;
				alreadyDx?: boolean;
				pause?: boolean;
				babyNet?: boolean;
				eiContactId?: number | null;
				eiRemindersEnabled?: boolean;
				interpreterId?: number | null;
				interpreterRemindersEnabled?: boolean;
				flag?: string | null;
				driveId?: string | null;
				status?: boolean;
				recordsNeeded?: "Needed" | "Not Needed";
				babyNetERNeeded?: boolean;
				babyNetERDownloaded?: boolean;
				evaluationInProcess?: boolean;
				evaluationInProcessAt?: Date | null;
				asdAdhd?: (typeof ALLOWED_ASD_ADHD_VALUES)[number] | null;
				language?: string | null;
				referralData?: z.infer<typeof referralDataSchema>;
			} = {};
			let unlinkedDriveIdFromClientId: number | undefined;
			const punchSynced: string[] = [];

			if (input.color !== undefined) {
				updateData.color = input.color;
			}
			if (input.schoolDistrict !== undefined) {
				updateData.schoolDistrict = input.schoolDistrict;
			}
			if (input.latitude !== undefined) {
				updateData.latitude = input.latitude;
			}
			if (input.longitude !== undefined) {
				updateData.longitude = input.longitude;
			}
			if (input.flag !== undefined) {
				updateData.flag = input.flag;
			}
			if (input.highPriority !== undefined) {
				updateData.highPriority = input.highPriority;
			}
			if (input.alreadyDx !== undefined) {
				updateData.alreadyDx = input.alreadyDx;
			}
			if (input.pause !== undefined) {
				updateData.pause = input.pause;
			}
			if (input.babyNet !== undefined) {
				updateData.babyNet = input.babyNet;
			}
			if (input.eiContactId !== undefined) {
				updateData.eiContactId = input.eiContactId;
			}
			if (input.eiRemindersEnabled !== undefined) {
				updateData.eiRemindersEnabled = input.eiRemindersEnabled;
			}
			if (input.interpreterId !== undefined) {
				updateData.interpreterId = input.interpreterId;
			}
			if (input.interpreterRemindersEnabled !== undefined) {
				updateData.interpreterRemindersEnabled =
					input.interpreterRemindersEnabled;
			}
			if (input.driveId !== undefined) {
				const existingClient = await ctx.db.query.clients.findFirst({
					where: and(
						eq(clients.driveId, input.driveId),
						not(eq(clients.driveId, "N/A")),
						not(eq(clients.id, input.clientId)),
					),
				});

				// An archived notes-only client has no use for its folder, so
				// another client can take it over.
				const canTakeOver =
					existingClient &&
					isNotesOnlyClientId(existingClient.id) &&
					!existingClient.status;

				if (existingClient && !canTakeOver) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: `A client already has this folder linked: ${existingClient.fullName} (ID: ${existingClient.id})`,
					});
				}
				if (existingClient) {
					await ctx.db
						.update(clients)
						.set({ driveId: null })
						.where(eq(clients.id, existingClient.id));
					unlinkedDriveIdFromClientId = existingClient.id;
				}
				updateData.driveId = input.driveId;
			}
			if (input.status !== undefined) {
				updateData.status = input.status;
			}
			if (input.recordsNeeded !== undefined) {
				updateData.recordsNeeded = input.recordsNeeded;
			}
			if (input.babyNetERNeeded !== undefined) {
				updateData.babyNetERNeeded = input.babyNetERNeeded;
			}
			if (input.babyNetERDownloaded !== undefined) {
				updateData.babyNetERDownloaded = input.babyNetERDownloaded;
			}
			if (input.evaluationInProcess !== undefined) {
				updateData.evaluationInProcess = input.evaluationInProcess;
				// Stamp when the box was checked; clear it when unchecked.
				if (input.evaluationInProcess !== currentClient.evaluationInProcess) {
					updateData.evaluationInProcessAt = input.evaluationInProcess
						? new Date()
						: null;
				}
			}
			if (input.asdAdhd !== undefined) {
				updateData.asdAdhd = input.asdAdhd;

				if (
					ctx.session.user.accessToken &&
					ctx.session.user.refreshToken &&
					!isNotesOnlyClientId(input.clientId)
				) {
					try {
						await updatePunchData(ctx.session, input.clientId.toString(), {
							asdAdhd: input.asdAdhd ?? "",
						});
						punchSynced.push("asdAdhd");
					} catch (e) {
						ctx.logger.error(
							e,
							`Failed to update punchlist for client ${input.clientId}. This is normal if they are not on the punchlist.`,
						);
					}
				}
			}
			if (input.language !== undefined) {
				updateData.language = input.language;

				if (
					ctx.session.user.accessToken &&
					ctx.session.user.refreshToken &&
					!isNotesOnlyClientId(input.clientId)
				) {
					try {
						await updatePunchData(ctx.session, input.clientId.toString(), {
							language: input.language ?? undefined,
						});
						punchSynced.push("language");
					} catch (e) {
						ctx.logger.error(
							e,
							`Failed to update punchlist for client ${input.clientId}. This is normal if they are not on the punchlist.`,
						);
					}
				}
			}
			if (input.referralData !== undefined) {
				updateData.referralData = input.referralData;
			}

			const before: Record<string, unknown> = {};
			const after: Record<string, unknown> = {};
			for (const key of Object.keys(updateData)) {
				before[key] = currentClient[key as keyof typeof currentClient];
				after[key] = updateData[key as keyof typeof updateData];
			}
			const extras: Record<string, unknown> = {};
			if (unlinkedDriveIdFromClientId !== undefined) {
				extras.unlinkedDriveIdFromClientId = unlinkedDriveIdFromClientId;
			}
			if (punchSynced.length > 0) extras.punchSynced = punchSynced;
			const changes = diffValues(before, after);
			setAuditDetail(
				ctx,
				Object.keys(extras).length > 0
					? { ...(changes as Record<string, unknown> | undefined), ...extras }
					: changes,
			);

			await ctx.db
				.update(clients)
				.set(updateData)
				.where(eq(clients.id, input.clientId));

			if (
				input.schoolDistrict !== undefined &&
				input.schoolDistrict !== currentClient.schoolDistrict
			) {
				void pyFetch(`/rematch/client/${input.clientId}`, {
					method: "POST",
					session: ctx.headers,
				}).catch((err) =>
					ctx.logger.error(err, "Failed to trigger client rematch"),
				);
			}

			if (input.recordsNeeded === "Needed") {
				await ensurePendingExternalRecordRequest(ctx, input.clientId);
			}

			if (input.evaluationInProcess && !currentClient.evaluationInProcess) {
				const existingNote = await ctx.db.query.notes.findFirst({
					where: eq(notes.clientId, input.clientId),
				});
				const merged = insertLineIntoNotes(
					(existingNote?.content as JSONContent | null) ?? {
						type: "doc",
						content: [],
					},
					`School evaluation in process (checked ${formatInBusinessTime(new Date(), "M/d/yy")} by ${ctx.session.user.name ?? "unknown"}), check back later.`,
				);
				if (merged) {
					await saveNoteInternal(ctx, {
						clientId: input.clientId,
						contentJson: merged,
					});
				}
			}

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
