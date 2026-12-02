import type { JSONContent } from "@tiptap/core";
import { TRPCError } from "@trpc/server";
import { differenceInMonths, differenceInYears } from "date-fns";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { distance as levDistance } from "fastest-levenshtein";
import z from "zod";
import { env } from "~/env";
import { fetchWithCache, invalidateCache } from "~/lib/cache";
import { isCharterSchoolUnconfirmed } from "~/lib/client-blockers";
import {
	PA_STATUSES,
	REPORT_QUEUE_FOLDER_ID,
	REPORT_WRITERS_FOLDER_ID,
	TEST_NAMES,
} from "~/lib/constants";
import {
	getDuplicatePunchClients,
	getInactivePunchClients,
} from "~/lib/dashboard";
import { getFullDashboardData } from "~/lib/dashboard-data";
import {
	CACHE_KEY_MISSING_PUNCHLIST,
	CACHE_KEY_PUNCHLIST,
	createAvailabilityEvent,
	deleteAvailabilityEvent,
	getAvailabilityEvents,
	getCalendarClient,
	getMissingFromPunchlistData,
	getPunchData,
	mergeOutOfOfficeEvents,
	pushToPunch,
	renameDriveFolder,
	splitAvailabilityByOOO,
	updateAvailabilityEvent,
	updatePunchData,
} from "~/lib/integrations/google";
import type { DuplicateGroup } from "~/lib/types";
import {
	getAppointmentsRequired,
	getInsuranceShortName,
	hasPermission,
} from "~/lib/utils";
import { setAuditDetail } from "~/server/api/audit";
import { getClosestOfficeKeyByDriveTime } from "~/server/api/filters";
import { ensurePendingExternalRecordRequest } from "~/server/api/routers/clients/externalRecords";
import { saveNoteInternal } from "~/server/api/routers/clients/notes";
import {
	assertPermissionOrBabyNetLimited,
	type Context,
	createTRPCRouter,
	permissionProcedure,
	protectedProcedure,
} from "~/server/api/trpc";
import {
	appointments,
	clients,
	notes,
	offices,
	reportQueueConfig,
	reports,
	users,
} from "~/server/db/schema";
import { PY_API_LONG_TIMEOUT_MS, pyFetch } from "~/server/py-api";

/** Summary of a calendar event for the audit log; null when it can't be loaded (already gone, no access). */
async function describeCalendarEvent(
	session: Parameters<typeof getCalendarClient>[0],
	eventId: string,
) {
	try {
		const { data } = await getCalendarClient(session).events.get({
			calendarId: "primary",
			eventId,
		});
		return {
			eventId,
			summary: data.summary,
			start: data.start?.dateTime ?? data.start?.date,
			end: data.end?.dateTime ?? data.end?.date,
			recurrence: data.recurrence?.[0],
		};
	} catch {
		return null;
	}
}

const CACHE_KEY_DUPLICATES = "google:drive:duplicate-ids";

const availabilitySchema = z.object({
	startDate: z.date(),
	endDate: z.date(),
	isRecurring: z.boolean(),
	recurrenceRule: z.string().optional(),
	isUnavailability: z.boolean(),
	isAllDay: z.boolean().optional(),
	officeKeys: z.array(z.string()).optional(),
	scope: z.enum(["this", "all", "future"]).optional(),
	recurringEventId: z.string().optional(),
});

const getPreviewData = async (ctx: Context, clientId: number) => {
	const client = await ctx.db.query.clients.findFirst({
		where: eq(clients.id, clientId),
	});

	if (!client) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Client not found",
		});
	}

	const allInsurances = await ctx.db.query.insurances.findMany({
		with: {
			aliases: true,
			evaluators: { with: { evaluator: true } },
		},
	});

	const primaryInsurance = getInsuranceShortName(
		client.primaryInsurance,
		allInsurances,
	);

	const secondaryInsurance = client.secondaryInsurance
		? client.secondaryInsurance
				.map((s) => getInsuranceShortName(s, allInsurances))
				.filter(Boolean)
				.join(", ")
		: null;

	const daQsNeeded = true;

	// If either insurance requires 2 appointments, the DA and eval visits are
	// separate, so only DA questionnaires are needed now.
	const appointmentsRequired = getAppointmentsRequired(client, allInsurances);

	const evalQsNeeded = appointmentsRequired === 1;

	// Calculate records needed status
	const ageInMonths = differenceInMonths(new Date(), new Date(client.dob));
	const ageInYears = differenceInYears(new Date(), new Date(client.dob));

	let recordsNeeded: "Needed" | "Not Needed" | null = null;
	if (ageInMonths >= 33 && ageInYears < 19) {
		recordsNeeded = "Needed";
	} else if (ageInYears >= 20) {
		recordsNeeded = "Not Needed";
	}

	let location: string | null = null;
	if (client.latitude && client.longitude) {
		const closestOfficeKey = await getClosestOfficeKeyByDriveTime(
			ctx.db,
			client.id,
			client.latitude,
			client.longitude,
		);

		if (closestOfficeKey === "CHS") {
			location = "Charleston";
		} else if (closestOfficeKey === "COL") {
			location = "C (Columbia)";
		} else if (closestOfficeKey) {
			location = closestOfficeKey;
		}
	}

	return {
		id: client.id,
		fullName: client.fullName,
		asdAdhd: client.asdAdhd,
		language: client.language,
		primaryPayer: client.privatePay ? "Private Pay" : primaryInsurance,
		secondaryPayer: client.privatePay ? null : secondaryInsurance,
		privatePay: client.privatePay,
		location,
		daQsNeeded,
		evalQsNeeded,
		recordsNeeded,
		isCharterSchoolUnconfirmed: isCharterSchoolUnconfirmed(client.referralData),
	};
};

export const googleRouter = createTRPCRouter({
	// Google Drive
	addIdToFolder: permissionProcedure("clients:drive")
		.input(
			z.object({
				clientId: z.number(),
				id: z.string(),
				folderId: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Adding client ID to Drive folder");

			await renameDriveFolder(ctx.session, input.folderId, input.id);

			await invalidateCache(ctx, CACHE_KEY_DUPLICATES);
		}),

	removeIdFromFolder: permissionProcedure("clients:drive")
		.input(
			z.object({
				clientId: z.number(),
				folderId: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Removing client ID from Drive folder");

			await renameDriveFolder(ctx.session, input.folderId, null);

			await invalidateCache(ctx, CACHE_KEY_DUPLICATES);
		}),

	findDuplicates: permissionProcedure("issues:duplicate-drive").query(
		async ({ ctx }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";

			return fetchWithCache(
				ctx,
				CACHE_KEY_DUPLICATES,
				async () => {
					const response = await pyFetch(`${env.PY_API}/folders/duplicates`, {
						signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS),
						headers: {
							Cookie: cookieHeader,
						},
					});

					if (!response.ok) {
						console.error(
							`FastAPI error: ${response.status} ${response.statusText}`,
						);
						throw new Error("FastAPI server error");
					}

					return response.json() as Promise<DuplicateGroup[]>;
				},
				60 * 60 * 12, // 12 hours
				true, // Enable timestamp
			);
		},
	),

	invalidateDuplicatesCache: protectedProcedure.mutation(async ({ ctx }) => {
		await invalidateCache(ctx, CACHE_KEY_DUPLICATES);
		return { success: true, key: CACHE_KEY_DUPLICATES };
	}),

	// Google Sheets
	getPunch: protectedProcedure.query(async ({ ctx }) => {
		if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
			throw new Error("No access token or refresh token");
		}
		return fetchWithCache(
			ctx,
			CACHE_KEY_PUNCHLIST,
			() => getPunchData(ctx.session),
			60, // 1 minute
		);
	}),

	getClientFromPunch: protectedProcedure
		.input(z.string())
		.query(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			const punchData = await fetchWithCache(
				ctx,
				CACHE_KEY_PUNCHLIST,
				() => getPunchData(ctx.session),
				60,
			);

			return punchData.find((client) => client["Client ID"] === input) ?? null;
		}),

	getQsSent: protectedProcedure
		.input(z.string())
		.query(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			const punchData = await fetchWithCache(
				ctx,
				CACHE_KEY_PUNCHLIST,
				() => getPunchData(ctx.session),
				60,
			);

			const punchClient = punchData.find(
				(client) => client["Client ID"] === input,
			);

			if (!punchClient) {
				return null;
			}

			const qsSent = {
				"DA Qs Sent": punchClient["DA Qs Sent"] === "TRUE",
				"EVAL Qs Sent": punchClient["EVAL Qs Sent"] === "TRUE",
			};

			return qsSent;
		}),

	setQsSent: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				id: z.string(),
				daSent: z.boolean().optional(),
				evalSent: z.boolean().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			// Validate that at least one field is being updated
			if (input.daSent === undefined && input.evalSent === undefined) {
				throw new Error("At least one field must be provided for update");
			}

			ctx.logger.info(input, "Updating questionnaire status");

			try {
				await updatePunchData(ctx.session, input.id, {
					daSent: input.daSent,
					evalSent: input.evalSent,
				});

				await invalidateCache(
					ctx,
					CACHE_KEY_PUNCHLIST,
					CACHE_KEY_MISSING_PUNCHLIST,
				);

				return {
					success: true,
					message: "Questionnaire status updated successfully",
				};
			} catch (error) {
				console.error("Error updating questionnaire status:", error);
				throw new Error(
					`Failed to update questionnaire status: ${
						error instanceof Error ? error.message : "Unknown error"
					}`,
				);
			}
		}),

	setProtocolsScanned: permissionProcedure("clients:protocolsscanned")
		.input(
			z.object({
				clientId: z.number(),
				protocolsScanned: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Updating Protocols Scanned");

			try {
				await updatePunchData(ctx.session, input.clientId.toString(), {
					protocolsScanned: input.protocolsScanned,
				});

				await invalidateCache(
					ctx,
					CACHE_KEY_PUNCHLIST,
					CACHE_KEY_MISSING_PUNCHLIST,
				);
			} catch (error) {
				console.error(
					"Error updating Protocols Scanned in Google Sheets:",
					error,
				);

				throw new Error(
					`Failed to update Protocols Scanned in Google Sheets: ${
						error instanceof Error ? error.message : "Unknown error"
					}`,
				);
			}

			return {
				success: true,
				message: "Protocols Scanned updated successfully",
			};
		}),

	setPaExpiration: permissionProcedure("clients:pa-assigned-to")
		.input(
			z.object({
				clientId: z.number(),
				paExpiration: z.enum(PA_STATUSES),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Updating PA Expiration status");

			await updatePunchData(ctx.session, input.clientId.toString(), {
				paExpiration: input.paExpiration,
			});
			await invalidateCache(
				ctx,
				CACHE_KEY_PUNCHLIST,
				CACHE_KEY_MISSING_PUNCHLIST,
			);

			return { success: true };
		}),

	setPaAssignedTo: permissionProcedure("clients:pa-assigned-to")
		.input(
			z.object({
				clientId: z.number(),
				paAssignedTo: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Updating PA Assigned to");

			try {
				await updatePunchData(ctx.session, input.clientId.toString(), {
					paAssignedTo: input.paAssignedTo,
				});

				// The Punchlist sheet stays the source of truth (synced into
				// clients.paAssignedTo on the next cron run), but write it through
				// here too so the app reflects the edit immediately.
				await ctx.db
					.update(clients)
					.set({ paAssignedTo: input.paAssignedTo || null })
					.where(eq(clients.id, input.clientId));

				await invalidateCache(
					ctx,
					CACHE_KEY_PUNCHLIST,
					CACHE_KEY_MISSING_PUNCHLIST,
				);
			} catch (error) {
				console.error("Error updating PA Assigned to in Google Sheets:", error);

				throw new Error(
					`Failed to update PA Assigned to in Google Sheets: ${
						error instanceof Error ? error.message : "Unknown error"
					}`,
				);
			}

			return {
				success: true,
				message: "PA Assigned to updated successfully",
			};
		}),

	updatePunchId: protectedProcedure
		.input(
			z.object({
				clientId: z.number(),
				currentId: z.string(),
				newId: z.number(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			ctx.logger.info(input, "Updating punchlist client ID");

			try {
				await updatePunchData(ctx.session, input.currentId, {
					newId: input.newId,
				});

				await invalidateCache(
					ctx,
					CACHE_KEY_PUNCHLIST,
					CACHE_KEY_MISSING_PUNCHLIST,
				);

				return {
					success: true,
					message: "Punchlist client ID updated successfully",
				};
			} catch (error) {
				console.error("Error updating punchlist client ID:", error);
				throw new Error(
					`Failed to fix punchlist client ID: ${
						error instanceof Error ? error.message : "Unknown error"
					}`,
				);
			}
		}),

	// Google Calendar
	createAvailability: protectedProcedure
		.input(availabilitySchema)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message:
						"Google Calendar access not authorized. Please sign out and sign back in.",
				});
			}

			let summary: string;

			if (input.isUnavailability) {
				summary = "Out of office";
			} else {
				const allOffices = await ctx.db.select().from(offices);
				const officeMap = new Map(allOffices.map((o) => [o.key, o.prettyName]));
				officeMap.set("VIRTUAL", "Virtual");

				if (!input.officeKeys || input.officeKeys.length === 0) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "At least one office must be selected if not unavailable.",
					});
				}

				const selectedOfficeNames = input.officeKeys
					.map((key) => officeMap.get(key))
					.filter((name): name is string => name !== undefined);

				if (selectedOfficeNames.length === 0) {
					summary = "Available - Location Unknown";
				} else if (selectedOfficeNames.length === 1) {
					summary = `Available - ${selectedOfficeNames[0]}`;
				} else {
					summary = `Available - ${selectedOfficeNames.join(", ")}`;
				}
			}

			const event = await createAvailabilityEvent(ctx.session, {
				summary: summary,
				start: input.startDate,
				end: input.endDate,
				isRecurring: input.isRecurring,
				recurrenceRule: input.recurrenceRule,
				isUnavailability: input.isUnavailability,
				isAllDay: input.isAllDay,
			});

			setAuditDetail(ctx, {
				...input,
				evaluator: ctx.session.user.email,
				summary,
				eventId: event.id,
			});

			ctx.logger.info(
				{ ...input, createdBy: ctx.session.user.email, eventId: event.id },
				"Created availability event",
			);

			return {
				success: true,
				message: "Availability event created successfully.",
				eventId: event.id,
			};
		}),

	getAvailability: protectedProcedure
		.input(
			z.object({
				startDate: z.date(),
				endDate: z.date(),
				raw: z.boolean().optional(),
				email: z.string().email().optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			if (!ctx.session) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
				});
			}

			const calendarId = input.email ?? "primary";

			let events = await getAvailabilityEvents(
				ctx.session,
				input.startDate,
				input.endDate,
				calendarId,
			);

			if (!events) {
				return [];
			}

			// If raw is requested, we might want recurrence info for recurring instances
			if (input.raw) {
				const calendarApi = getCalendarClient(ctx.session);
				// Group by recurringEventId to minimize API calls
				const recurringEventIds = [
					...new Set(
						events
							.map((e) => e.recurringEventId)
							.filter((id): id is string => !!id),
					),
				];

				const masterRecurrenceMap = new Map<string, string[]>();

				await Promise.all(
					recurringEventIds.map(async (masterId) => {
						try {
							const masterEvent = await calendarApi.events.get({
								calendarId,
								eventId: masterId,
							});
							if (masterEvent.data.recurrence) {
								masterRecurrenceMap.set(masterId, masterEvent.data.recurrence);
							}
						} catch (error) {
							ctx.logger.error(
								{ error, masterId },
								"Error fetching master event recurrence",
							);
						}
					}),
				);

				events = events.map((event) => {
					if (event.recurringEventId && !event.recurrence) {
						return {
							...event,
							recurrence: masterRecurrenceMap.get(event.recurringEventId),
						};
					}
					return event;
				});

				return events.sort((a, b) => a.start.getTime() - b.start.getTime());
			}

			const officeEvents = events.filter((event) => !event.isUnavailability);
			const outOfOfficeEvents = events.filter(
				(event) => event.isUnavailability,
			);

			if (outOfOfficeEvents.length === 0) {
				return officeEvents.toSorted(
					(a, b) => a.start.getTime() - b.start.getTime(),
				);
			}

			const finalAvailability = splitAvailabilityByOOO(
				officeEvents,
				outOfOfficeEvents,
			);

			const mergedOOO = mergeOutOfOfficeEvents(outOfOfficeEvents);

			const result = [...finalAvailability, ...mergedOOO];
			result.sort((a, b) => a.start.getTime() - b.start.getTime());

			return result;
		}),

	getTeamAvailability: protectedProcedure
		.input(
			z.object({
				startDate: z.date(),
				endDate: z.date(),
			}),
		)
		.query(async ({ ctx, input }) => {
			if (!ctx.session) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
				});
			}

			const teamUsers = await ctx.db.query.users.findMany({
				where: and(eq(users.archived, false), isNotNull(users.email)),
				orderBy: (users, { asc }) => [asc(users.name)],
			});

			const results = await Promise.all(
				teamUsers.map(async (u) => {
					const email = u.email as string;
					try {
						const events = await getAvailabilityEvents(
							ctx.session,
							input.startDate,
							input.endDate,
							email,
						);
						return { email, name: u.name, events };
					} catch (error) {
						ctx.logger.error(
							{ error, email },
							"Failed to load team member availability",
						);
						return { email, name: u.name, events: [] };
					}
				}),
			);

			return results;
		}),

	updateAvailability: protectedProcedure
		.input(
			availabilitySchema.extend({
				eventId: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
				});
			}

			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message:
						"Google Calendar access not authorized. Please sign out and sign back in.",
				});
			}

			try {
				let summary: string;

				if (input.isUnavailability) {
					summary = "Out of office";
				} else {
					const allOffices = await ctx.db.select().from(offices);
					const officeMap = new Map(
						allOffices.map((o) => [o.key, o.prettyName]),
					);

					if (!input.officeKeys || input.officeKeys.length === 0) {
						throw new TRPCError({
							code: "BAD_REQUEST",
							message:
								"At least one office must be selected if not unavailable.",
						});
					}

					const selectedOfficeNames = input.officeKeys
						.map((key) => officeMap.get(key))
						.filter((name): name is string => name !== undefined);

					if (selectedOfficeNames.length === 0) {
						summary = "Available - Location Unknown";
					} else if (selectedOfficeNames.length === 1) {
						summary = `Available - ${selectedOfficeNames[0]}`;
					} else {
						summary = `Available - ${selectedOfficeNames.join(", ")}`;
					}
				}

				const targetId =
					input.scope === "all" && input.recurringEventId
						? input.recurringEventId
						: input.eventId;
				const auditBase = {
					...input,
					evaluator: ctx.session.user.email,
					summary,
					before: await describeCalendarEvent(
						ctx.session,
						input.scope === "future" && input.recurringEventId
							? input.recurringEventId
							: targetId,
					),
				};

				if (input.scope === "future" && input.recurringEventId) {
					const calendarApi = getCalendarClient(ctx.session);
					// 1. Fetch master event to get its current recurrence
					const masterEvent = await calendarApi.events.get({
						calendarId: "primary",
						eventId: input.recurringEventId,
					});

					// 2. Update master event to end before this instance
					const originalRecurrence = masterEvent.data.recurrence?.[0];
					if (originalRecurrence) {
						// Set UNTIL to just before the current instance's start time
						const untilDate = new Date(input.startDate);
						untilDate.setSeconds(untilDate.getSeconds() - 1);
						const untilStr = `${untilDate.toISOString().replace(/[:-]/g, "").split(".")[0]}Z`;

						let newMasterRecurrence = originalRecurrence.replace(
							/UNTIL=[^;]+/,
							`UNTIL=${untilStr}`,
						);
						if (!newMasterRecurrence.includes("UNTIL=")) {
							newMasterRecurrence += `;UNTIL=${untilStr}`;
						}

						await calendarApi.events.patch({
							calendarId: "primary",
							eventId: input.recurringEventId,
							requestBody: {
								recurrence: [newMasterRecurrence],
							},
						});
					}

					// 3. Create NEW master event starting from now
					const newEvent = await createAvailabilityEvent(ctx.session, {
						summary: summary,
						start: input.startDate,
						end: input.endDate,
						isRecurring: input.isRecurring,
						recurrenceRule: input.recurrenceRule,
						isUnavailability: input.isUnavailability,
						isAllDay: input.isAllDay,
					});

					setAuditDetail(ctx, {
						...auditBase,
						newEventId: newEvent.id,
						endedRecurringEventId: input.recurringEventId,
					});

					return {
						success: true,
						message: "Future events updated successfully.",
						eventId: newEvent.id,
					};
				}

				const event = await updateAvailabilityEvent(ctx.session, targetId, {
					summary: summary,
					start: input.startDate,
					end: input.endDate,
					isRecurring: input.isRecurring,
					recurrenceRule: input.recurrenceRule,
					isUnavailability: input.isUnavailability,
					isAllDay: input.isAllDay,
				});

				setAuditDetail(ctx, { ...auditBase, eventId: event.id });

				return {
					success: true,
					message: "Availability event updated successfully.",
					eventId: event.id,
				};
			} catch (error) {
				ctx.logger.error({ error, input }, "Error in updateAvailability");
				if (error instanceof TRPCError) throw error;
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						error instanceof Error ? error.message : "Unknown error occurred",
				});
			}
		}),

	deleteAvailability: protectedProcedure
		.input(
			z.object({
				eventId: z.string(),
				scope: z.enum(["this", "all", "future"]).optional(),
				recurringEventId: z.string().optional(),
				startDate: z.date().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
				});
			}

			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message:
						"Google Calendar access not authorized. Please sign out and sign back in.",
				});
			}

			try {
				const targetId =
					input.scope === "all" && input.recurringEventId
						? input.recurringEventId
						: input.eventId;
				setAuditDetail(ctx, {
					...input,
					evaluator: ctx.session.user.email,
					deleted: await describeCalendarEvent(
						ctx.session,
						input.scope === "future" && input.recurringEventId
							? input.recurringEventId
							: targetId,
					),
				});

				if (
					input.scope === "future" &&
					input.recurringEventId &&
					input.startDate
				) {
					const calendarApi = getCalendarClient(ctx.session);
					const masterEvent = await calendarApi.events.get({
						calendarId: "primary",
						eventId: input.recurringEventId,
					});

					const originalRecurrence = masterEvent.data.recurrence?.[0];
					if (originalRecurrence) {
						const untilDate = new Date(input.startDate);
						untilDate.setSeconds(untilDate.getSeconds() - 1);
						const untilStr = `${untilDate.toISOString().replace(/[:-]/g, "").split(".")[0]}Z`;

						let newMasterRecurrence = originalRecurrence.replace(
							/UNTIL=[^;]+/,
							`UNTIL=${untilStr}`,
						);
						if (!newMasterRecurrence.includes("UNTIL=")) {
							newMasterRecurrence += `;UNTIL=${untilStr}`;
						}

						await calendarApi.events.patch({
							calendarId: "primary",
							eventId: input.recurringEventId,
							requestBody: {
								recurrence: [newMasterRecurrence],
							},
						});

						return {
							success: true,
							message: "Future events deleted successfully.",
						};
					}
				}

				await deleteAvailabilityEvent(ctx.session, targetId);

				return {
					success: true,
					message: "Availability event deleted successfully.",
				};
			} catch (error) {
				ctx.logger.error({ error, input }, "Error in deleteAvailability");
				if (error instanceof TRPCError) throw error;
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						error instanceof Error ? error.message : "Unknown error occurred",
				});
			}
		}),

	verifyPunchClients: protectedProcedure.query(async ({ ctx }) => {
		const permissions = ctx.session.user.permissions;
		if (
			!hasPermission(permissions, "issues:clients-not-in-db") &&
			!hasPermission(permissions, "issues:punchlist-inactive") &&
			!hasPermission(permissions, "issues:punchlist-duplicates")
		) {
			throw new TRPCError({ code: "UNAUTHORIZED" });
		}

		if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
			throw new Error("No access token or refresh token");
		}

		const punchData = await fetchWithCache(
			ctx,
			CACHE_KEY_PUNCHLIST,
			() => getPunchData(ctx.session),
			60,
		);
		// Match on names only; full rows are loaded below for the few suggestions
		// that survive. Lowercasing once here avoids repeating it per punch row.
		const nameRows = await ctx.db
			.select({
				id: clients.id,
				firstName: clients.firstName,
				lastName: clients.lastName,
				preferredName: clients.preferredName,
				fullName: clients.fullName,
			})
			.from(clients);
		const dbClients = nameRows.map((client) => ({
			id: client.id,
			preferredName: client.preferredName,
			legalName: `${client.firstName.toLowerCase()} ${client.lastName.toLowerCase()}`,
			fullName: client.preferredName
				? `${client.preferredName} ${client.lastName}`.toLowerCase()
				: client.fullName,
		}));

		const clientsNotInDb = punchData.filter(
			(client) =>
				typeof client.id !== "number" &&
				!TEST_NAMES.some(
					(t) =>
						t.toLowerCase() === (client["Client Name"] ?? "").toLowerCase(),
				),
		);

		const suggestedIdsByPunchClient = clientsNotInDb.map((punchClient) => {
			const punchName = punchClient["Client Name"]?.toLowerCase() ?? "";
			if (!punchName) return [];

			return dbClients
				.map((client) => {
					const distance = Math.min(
						levDistance(punchName, client.legalName),
						levDistance(punchName, client.fullName),
					);

					const isMatch =
						distance <= 3 ||
						punchName.includes(client.legalName) ||
						client.fullName.includes(punchName) ||
						(client.preferredName &&
							(punchName.includes(client.fullName) ||
								client.fullName.includes(punchName)));

					return { id: client.id, distance, isMatch };
				})
				.filter((c) => c.isMatch)
				.sort((a, b) => a.distance - b.distance)
				.slice(0, 5)
				.map((c) => c.id);
		});

		const suggestedIds = [...new Set(suggestedIdsByPunchClient.flat())];
		const suggestedRows =
			suggestedIds.length > 0
				? await ctx.db
						.select()
						.from(clients)
						.where(inArray(clients.id, suggestedIds))
				: [];
		const suggestedById = new Map(suggestedRows.map((c) => [c.id, c]));

		const clientsWithSuggestions = clientsNotInDb.map((punchClient, i) => ({
			...punchClient,
			suggestions: (suggestedIdsByPunchClient[i] ?? []).flatMap((id) => {
				const client = suggestedById.get(id);
				return client ? [client] : [];
			}),
		}));

		const inactiveClients = getInactivePunchClients(punchData);

		const duplicateIdClients = getDuplicatePunchClients(punchData).map(
			({ client, count }) => ({
				...client,
				duplicateCount: count,
			}),
		);

		return {
			clientsNotInDb: clientsWithSuggestions,
			inactiveClients,
			duplicateIdClients,
		};
	}),

	getMissingFromPunchlist: protectedProcedure.query(async ({ ctx }) => {
		if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
			throw new Error("No access token or refresh token");
		}

		return fetchWithCache(
			ctx,
			CACHE_KEY_MISSING_PUNCHLIST,
			() => getMissingFromPunchlistData(ctx.session),
			60,
		);
	}),

	getDashboardData: protectedProcedure.query(async ({ ctx }) => {
		if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
			throw new Error("No access token or refresh token");
		}

		return getFullDashboardData(ctx);
	}),

	getPushPreview: protectedProcedure
		.input(z.number())
		.query(async ({ ctx, input }) => {
			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input),
				columns: {
					babyNet: true,
					primaryInsurance: true,
					secondaryInsurance: true,
				},
			});
			assertPermissionOrBabyNetLimited(
				ctx.session.user,
				"clients:referral:pushtopunch",
				client ?? {},
			);
			return getPreviewData(ctx, input);
		}),

	pushToPunch: protectedProcedure
		.input(z.number())
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session.user.accessToken || !ctx.session.user.refreshToken) {
				throw new Error("No access token or refresh token");
			}

			const client = await ctx.db.query.clients.findFirst({
				where: eq(clients.id, input),
			});

			if (!client) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Client not found",
				});
			}

			assertPermissionOrBabyNetLimited(
				ctx.session.user,
				"clients:referral:pushtopunch",
				client,
			);

			const previewData = await getPreviewData(ctx, input);

			setAuditDetail(ctx, {
				clientId: input,
				pushedBy: ctx.session.user.email,
				pushedData: previewData,
				appendedReferralToNotes: Boolean(client.referralData),
			});

			ctx.logger.info({ clientId: input }, "Pushing client to Punchlist");

			// Append referral data to notes (separate logic)
			const referralData = client.referralData;
			if (referralData) {
				try {
					const currentNote = await ctx.db.query.notes.findFirst({
						where: eq(notes.clientId, input),
					});

					const referralContent: JSONContent[] = [];
					referralContent.push({ type: "paragraph" });
					referralContent.push({
						type: "paragraph",
						content: [
							{
								type: "text",
								text: "Referral Information",
								marks: [{ type: "bold" }],
							},
						],
					});

					if (referralData.notes) {
						referralContent.push({
							type: "paragraph",
							content: [
								{ type: "text", text: "Notes: ", marks: [{ type: "bold" }] },
								{ type: "text", text: referralData.notes },
							],
						});
					}

					if (referralData.schoolExplanation) {
						referralContent.push({
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "School Notes: ",
									marks: [{ type: "bold" }],
								},
								{ type: "text", text: referralData.schoolExplanation },
							],
						});
					}

					if (referralData.locationPreference) {
						referralContent.push({
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "Location Preference: ",
									marks: [{ type: "bold" }],
								},
								{ type: "text", text: referralData.locationPreference },
							],
						});
					}

					if (referralData.followedByBabyNet) {
						referralContent.push({
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "BabyNet: ",
									marks: [{ type: "bold" }],
								},
								{ type: "text", text: referralData.followedByBabyNet },
							],
						});
					}

					if (referralData.otherNotes) {
						referralContent.push({
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "Other Notes: ",
									marks: [{ type: "bold" }],
								},
								{ type: "text", text: referralData.otherNotes },
							],
						});
					}

					const existingContent = (currentNote?.content as JSONContent) || {
						type: "doc",
						content: [],
					};
					const finalContent = {
						type: "doc",
						content: [...(existingContent.content || []), ...referralContent],
					};

					await saveNoteInternal(ctx, {
						clientId: input,
						contentJson: finalContent,
					});
				} catch (e) {
					ctx.logger.error(e, "Failed to append referral data to notes");
				}
			}

			try {
				// Update recordsNeeded field appropriately based on age
				// if 2 years and 9 months (33 months) or older, and less than 19, set records needed
				// if 20 and up set records not needed
				const ageInMonths = differenceInMonths(
					new Date(),
					new Date(client.dob),
				);
				const ageInYears = differenceInYears(new Date(), new Date(client.dob));

				let recordsNeeded: "Needed" | "Not Needed" | null = null;
				if (ageInMonths >= 33 && ageInYears < 19) {
					recordsNeeded = "Needed";
				} else if (ageInYears >= 20) {
					recordsNeeded = "Not Needed";
				}

				if (recordsNeeded) {
					await ctx.db
						.update(clients)
						.set({ recordsNeeded })
						.where(eq(clients.id, input));

					if (recordsNeeded === "Needed") {
						await ensurePendingExternalRecordRequest(ctx, input);
					}
				}

				await pushToPunch(ctx.session, previewData);

				await invalidateCache(ctx, "google:sheets:punchlist");

				return { success: true, message: "Pushed to Punchlist successfully" };
			} catch (error) {
				ctx.logger.error(error, "Failed to push to Punchlist");
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: `Failed to push to Punchlist: ${error instanceof Error ? error.message : "Unknown error"}`,
				});
			}
		}),

	getFolders: permissionProcedure("reports:approve")
		.input(z.object({ parentId: z.string() }))
		.query(async ({ input, ctx }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";

			const response = await pyFetch(
				`${env.PY_API}/folders/${input.parentId}`,
				{
					headers: {
						Cookie: cookieHeader,
					},
				},
			);

			if (!response.ok) {
				console.error(
					`FastAPI error: ${response.status} ${response.statusText}`,
				);
				throw new Error("FastAPI server error");
			}

			const data = (await response.json()) as {
				folders: { id: string; name: string }[];
			};
			return data.folders;
		}),

	getQueueCount: protectedProcedure
		.input(z.object({ sourceId: z.string() }))
		.query(async ({ input, ctx }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";

			const [folderResponse, user] = await Promise.all([
				pyFetch(`${env.PY_API}/folders/${input.sourceId}`, {
					headers: { Cookie: cookieHeader },
				}),
				ctx.db.query.users.findFirst({
					where: eq(users.id, ctx.session.user.id),
					columns: { blockedEvaluatorNpis: true },
				}),
			]);

			if (!folderResponse.ok)
				throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });

			const { folders } = (await folderResponse.json()) as {
				folders: { id: string; name: string }[];
			};

			const blocked = user?.blockedEvaluatorNpis ?? [];
			if (blocked.length === 0) return folders.length;

			const clientIdPattern = /\[([A-Za-z0-9-]+)\]/;
			let count = 0;

			for (const folder of folders) {
				const match = clientIdPattern.exec(folder.name);
				if (!match?.[1]) {
					count++;
					continue;
				}
				const clientId = Number(match[1]);
				if (Number.isNaN(clientId)) {
					count++;
					continue;
				}

				const recentAppt = await ctx.db.query.appointments.findFirst({
					where: and(
						eq(appointments.clientId, clientId),
						eq(appointments.billingOnly, false),
						eq(appointments.cancelled, false),
						eq(appointments.placeholder, false),
					),
					columns: { evaluatorNpi: true },
					orderBy: desc(appointments.startTime),
				});

				if (!recentAppt || !blocked.includes(recentAppt.evaluatorNpi)) {
					count++;
				}
			}

			return count;
		}),

	getWriterFolder: protectedProcedure
		.input(z.object({ parentId: z.string() }))
		.query(async ({ input, ctx }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";

			const response = await pyFetch(
				`${env.PY_API}/folders/writer/${input.parentId}`,
				{
					headers: {
						Cookie: cookieHeader,
					},
				},
			);

			if (!response.ok) {
				if (response.status === 404) {
					return null;
				}
				console.error(
					`FastAPI error: ${response.status} ${response.statusText}`,
				);
				throw new Error("FastAPI server error");
			}

			const data = (await response.json()) as {
				id: string;
				name: string;
			};
			return data;
		}),

	claimTopFolder: protectedProcedure
		.input(
			z
				.object({
					sourceId: z.string(),
					destId: z.string(),
				})
				.default({
					sourceId: REPORT_QUEUE_FOLDER_ID,
					destId: REPORT_WRITERS_FOLDER_ID,
				}),
		)
		.mutation(async ({ input, ctx }) => {
			const cookieHeader = ctx.headers.get("cookie") ?? "";

			const userName = ctx.session.user.name;
			if (!userName) throw new Error("No user name found in session");

			const [user, config] = await Promise.all([
				ctx.db.query.users.findFirst({
					where: eq(users.id, ctx.session.user.id),
					columns: {
						claimedReportFolder: true,
						maxClaimedReports: true,
						blockedEvaluatorNpis: true,
					},
				}),
				ctx.db.query.reportQueueConfig.findFirst({
					where: eq(reportQueueConfig.id, 1),
				}),
			]);

			const effectiveMax =
				user?.maxClaimedReports ?? config?.defaultMaxClaimedReports ?? 1;
			const currentFolders = user?.claimedReportFolder ?? [];

			if (currentFolders.length >= effectiveMax) {
				if (effectiveMax === 1) {
					throw new Error(
						`You already have a report claimed: "${currentFolders[0]?.name}". It must be approved before claiming another.`,
					);
				}
				throw new Error(
					`You already have ${currentFolders.length} report${currentFolders.length !== 1 ? "s" : ""} claimed (max: ${effectiveMax}). They must be approved before claiming more.`,
				);
			}

			const blocked = user?.blockedEvaluatorNpis ?? [];
			if (blocked.length > 0) {
				const peekResponse = await pyFetch(
					`${env.PY_API}/folders/${input.sourceId}`,
					{ headers: { Cookie: cookieHeader } },
				);
				if (peekResponse.ok) {
					const peekData = (await peekResponse.json()) as {
						folders: { id: string; name: string }[];
					};
					const topFolder = peekData.folders[0];
					if (topFolder) {
						const clientIdMatch = /\[([A-Za-z0-9-]+)\]/.exec(topFolder.name);
						const clientId = clientIdMatch?.[1]
							? Number(clientIdMatch[1])
							: null;
						if (clientId && !Number.isNaN(clientId)) {
							const recentAppt = await ctx.db.query.appointments.findFirst({
								where: and(
									eq(appointments.clientId, clientId),
									eq(appointments.billingOnly, false),
									eq(appointments.cancelled, false),
									eq(appointments.placeholder, false),
								),
								columns: { evaluatorNpi: true },
								orderBy: desc(appointments.startTime),
							});
							if (recentAppt && blocked.includes(recentAppt.evaluatorNpi)) {
								throw new TRPCError({
									code: "FORBIDDEN",
									message:
										"You are not authorized to write reports for this client's evaluator.",
								});
							}
						}
					}
				}
			}

			const response = await pyFetch(`${env.PY_API}/folders/claim`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: cookieHeader },
				body: JSON.stringify({
					source_parent_id: input.sourceId,
					destination_parent_id: input.destId,
				}),
			});

			const data = (await response.json()) as {
				status: string;
				folder_claimed: string;
				folder_id: string;
				moved_into: string;
				client_id: string;
				detail?: string;
			};

			if (!response.ok) {
				throw new Error(data.detail || "Failed to claim folder");
			}

			const newFolders = [
				...currentFolders,
				{ name: data.folder_claimed, id: data.folder_id },
			];

			ctx.logger.info(
				{
					folderClaimed: data.folder_claimed,
					folderId: data.folder_id,
					claimedBy: ctx.session.user.email,
				},
				"Claimed report folder",
			);

			setAuditDetail(ctx, {
				...input,
				claimedBy: ctx.session.user.email,
				folderId: data.folder_id,
				folderName: data.folder_claimed,
				movedInto: data.moved_into,
				clientId: data.client_id,
				claimedFoldersAfter: newFolders,
			});

			await ctx.db
				.update(users)
				.set({ claimedReportFolder: newFolders })
				.where(eq(users.id, ctx.session.user.id));

			// Link the claim to the EMR report row (creating one if the appointment
			// sync has not yet). This is the DB half of the dual-write; the punch
			// list "Assigned to..." cell is written by the Python /folders/claim call.
			const claimedClientId = Number(data.client_id);
			if (!Number.isNaN(claimedClientId)) {
				const existingReport = await ctx.db.query.reports.findFirst({
					where: and(
						eq(reports.clientId, claimedClientId),
						isNull(reports.archivedAt),
					),
					columns: { id: true },
				});
				const claimFields = {
					writerUserId: ctx.session.user.id,
					writerEmail: ctx.session.user.email,
					folderId: data.folder_id,
					folderName: data.folder_claimed,
					claimedAt: new Date(),
					status: "claimed" as const,
				};
				if (existingReport) {
					await ctx.db
						.update(reports)
						.set(claimFields)
						.where(eq(reports.id, existingReport.id));
				} else {
					await ctx.db.insert(reports).values({
						clientId: claimedClientId,
						source: "auto",
						...claimFields,
					});
				}
			}

			return {
				folder_claimed: data.folder_claimed,
				moved_into: data.moved_into,
			};
		}),

	approveReport: permissionProcedure("reports:approve")
		.input(z.object({ userId: z.string(), folderId: z.string() }))
		.mutation(async ({ input, ctx }) => {
			ctx.logger.info(
				{ ...input, approvedBy: ctx.session.user.email },
				"Approving report",
			);

			const userToNotify = await ctx.db.query.users.findFirst({
				where: eq(users.id, input.userId),
				columns: {
					email: true,
					claimedReportFolder: true,
				},
			});

			const currentFolders = userToNotify?.claimedReportFolder ?? [];
			const approvedFolder = currentFolders.find(
				(f) => f.id === input.folderId,
			);
			const remainingFolders = currentFolders.filter(
				(f) => f.id !== input.folderId,
			);
			setAuditDetail(ctx, {
				...input,
				approvedBy: ctx.session.user.email,
				writerEmail: userToNotify?.email ?? null,
				approvedFolder: approvedFolder ?? null,
				remainingClaimedFolders: remainingFolders,
			});

			await ctx.db
				.update(users)
				.set({
					claimedReportFolder:
						remainingFolders.length > 0 ? remainingFolders : null,
				})
				.where(eq(users.id, input.userId));

			// Mark the matching EMR report approved.
			await ctx.db
				.update(reports)
				.set({
					status: "approved",
					approvedAt: new Date(),
					approvedByEmail: ctx.session.user.email,
				})
				.where(
					and(eq(reports.folderId, input.folderId), isNull(reports.archivedAt)),
				);

			if (approvedFolder) {
				const cookieHeader = ctx.headers.get("cookie") ?? "";

				// Fetch current queue count
				let queueCount = 0;
				try {
					const foldersResponse = await pyFetch(
						`${env.PY_API}/folders/${REPORT_QUEUE_FOLDER_ID}`,
						{
							headers: { Cookie: cookieHeader },
						},
					);
					if (foldersResponse.ok) {
						const data = (await foldersResponse.json()) as {
							folders: unknown[];
						};
						queueCount = data.folders.length;
					}
				} catch (error) {
					ctx.logger.error(
						error,
						"Failed to fetch queue count for notification",
					);
				}

				try {
					await pyFetch(`${env.PY_API}/notifications/report-approved`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Cookie: cookieHeader,
						},
						body: JSON.stringify({
							user_email: userToNotify?.email,
							report_name: approvedFolder.name,
							queue_count: queueCount,
						}),
					});
				} catch (error) {
					ctx.logger.error(
						{ error, userId: input.userId },
						"Failed to send approval notification via Python API",
					);
				}
			}

			return { success: true };
		}),

	getClaimedFolders: protectedProcedure.query(async ({ ctx }) => {
		const [user, config] = await Promise.all([
			ctx.db.query.users.findFirst({
				where: eq(users.id, ctx.session.user.id),
				columns: { claimedReportFolder: true, maxClaimedReports: true },
			}),
			ctx.db.query.reportQueueConfig.findFirst({
				where: eq(reportQueueConfig.id, 1),
			}),
		]);

		const effectiveMax =
			user?.maxClaimedReports ?? config?.defaultMaxClaimedReports ?? 1;

		return {
			folders: user?.claimedReportFolder ?? [],
			effectiveMax,
		};
	}),

	getClaimedReports: permissionProcedure("reports:approve").query(
		async ({ ctx }) => {
			const claimedUsers = await ctx.db.query.users.findMany({
				where: isNotNull(users.claimedReportFolder),
				columns: {
					id: true,
					name: true,
					email: true,
					claimedReportFolder: true,
				},
			});

			return claimedUsers.filter(
				(u) => u.claimedReportFolder && u.claimedReportFolder.length > 0,
			);
		},
	),
});
