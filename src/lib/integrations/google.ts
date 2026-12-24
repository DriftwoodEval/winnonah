import fs from "node:fs";
import path from "node:path";
import { calendar, type calendar_v3 } from "@googleapis/calendar";
import { drive } from "@googleapis/drive";
import { sheets, type sheets_v4 } from "@googleapis/sheets";
import {
	and,
	eq,
	getTableColumns,
	inArray,
	isNull,
	lt,
	not,
	notInArray,
	sql,
} from "drizzle-orm";
import { chunk } from "es-toolkit/array";
import { OAuth2Client } from "google-auth-library";
import type { Session } from "next-auth";
import { env } from "~/env";
import { invalidateCache } from "~/lib/cache";
import {
	ALLOWED_ASD_ADHD_VALUES,
	BUSINESS_TIMEZONE,
	isPunchDate,
	type PUNCH_SCHEMA,
	TEST_NAMES,
} from "~/lib/constants";
import { logger } from "~/lib/logger";
import type { Client, FullClientInfo } from "~/lib/models";
import { formatInBusinessTime } from "~/lib/utils";
import type { Context } from "~/server/api/trpc";
import { db } from "~/server/db";
import {
	appointments,
	clients,
	externalRecordRequests,
	externalRecords,
	failures,
	questionnaires,
	reports,
} from "~/server/db/schema";

async function googleApiCall<T>(
	api: string,
	endpoint: string,
	message: string,
	fn: () => Promise<T>,
): Promise<T> {
	const start = Date.now();
	try {
		return await fn();
	} finally {
		logger.debug(
			{ duration_ms: Date.now() - start, external_api: api, endpoint },
			message,
		);
	}
}

// Google Drive
export function getDriveClient(session: Session) {
	if (!session.user.accessToken || !session.user.refreshToken) {
		throw new Error("Missing access token for Google Calendar API.");
	}

	const { AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET } = env;
	const oauth2Client = new OAuth2Client({
		clientId: AUTH_GOOGLE_ID,
		clientSecret: AUTH_GOOGLE_SECRET,
	});
	oauth2Client.setCredentials({
		access_token: session.user.accessToken,
		refresh_token: session.user.refreshToken,
	});

	return drive({ version: "v3", auth: oauth2Client });
}

export const renameDriveFolder = async (
	session: Session,
	folderId: string,
	clientId: string | null,
	newName?: string,
) => {
	const driveApi = getDriveClient(session);

	const folder = await googleApiCall(
		"google-drive",
		"files.get",
		"Get Drive folder",
		() => driveApi.files.get({ fileId: folderId, fields: "name" }),
	);

	const currentFolderName = folder.data.name;
	const regex = /\[\d+\]/g;

	if (clientId === null) {
		const updatedFolderName = currentFolderName?.replace(regex, "").trim();
		if (updatedFolderName !== currentFolderName) {
			await googleApiCall(
				"google-drive",
				"files.update",
				"Rename Drive folder",
				() =>
					driveApi.files.update({
						fileId: folderId,
						requestBody: { name: updatedFolderName },
					}),
			);
		}
	} else {
		const baseName =
			newName ?? currentFolderName?.replace(regex, "").trim() ?? "";
		const updatedFolderName = `${baseName} [${clientId}]`;

		if (updatedFolderName !== currentFolderName) {
			await googleApiCall(
				"google-drive",
				"files.update",
				"Rename Drive folder",
				() =>
					driveApi.files.update({
						fileId: folderId,
						requestBody: { name: updatedFolderName },
					}),
			);
		}
	}
};

// Safety stop for the parent walk; real folder trees are far shallower.
/** A Drive folder's name and its first parent (undefined at the top of the drive). */
export const getDriveFolder = async (session: Session, folderId: string) => {
	const folder = await googleApiCall(
		"google-drive",
		"files.get",
		"Get Drive folder name and parent",
		() =>
			getDriveClient(session).files.get({
				fileId: folderId,
				fields: "name,parents",
				supportsAllDrives: true,
			}),
	);
	return {
		name: folder.data.name ?? "",
		parentId: folder.data.parents?.[0],
	};
};

/**
 * Builds a session-shaped credential from the shared Google OAuth token used
 * by the Python sidecar and one-off scripts (see scripts/oneoff/migrate-punchlist-records.ts),
 * so this background job can call the same session-scoped data fetchers
 * (getPunchData, getMissingFromPunchlistData) used by the live dashboard.
 *
 * The refresh token in token.json was issued to Python's own OAuth client
 * (auth_cache/credentials.json), not this app's AUTH_GOOGLE_ID/SECRET. If we
 * hand a stale access token to getSheetsClient, its auto-refresh uses the
 * wrong client and Google rejects it with "unauthorized_client". So we
 * proactively refresh here, with the matching client, before building the
 * session.
 */
export async function getServiceSession(): Promise<Session> {
	const tokenPath = path.resolve("python/auth_cache/token.json");
	const credentialsPath = path.resolve("python/auth_cache/credentials.json");

	const token = JSON.parse(fs.readFileSync(tokenPath, "utf-8")) as {
		refresh_token: string;
	};
	const credentials = JSON.parse(fs.readFileSync(credentialsPath, "utf-8")) as {
		installed: { client_id: string; client_secret: string };
	};

	const oauth2Client = new OAuth2Client({
		clientId: credentials.installed.client_id,
		clientSecret: credentials.installed.client_secret,
	});
	oauth2Client.setCredentials({ refresh_token: token.refresh_token });

	const { credentials: refreshed } = await oauth2Client.refreshAccessToken();
	if (!refreshed.access_token) {
		throw new Error(
			"Failed to refresh Google access token for background syncs",
		);
	}

	return {
		user: {
			accessToken: refreshed.access_token,
			refreshToken: token.refresh_token,
		},
	} as Session;
}

// Google Sheets
export function getSheetsClient(session: Session) {
	if (!session.user.accessToken || !session.user.refreshToken) {
		throw new Error("Missing access token for Google Calendar API.");
	}

	const { AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET } = env;
	const oauth2Client = new OAuth2Client({
		clientId: AUTH_GOOGLE_ID,
		clientSecret: AUTH_GOOGLE_SECRET,
	});
	oauth2Client.setCredentials({
		access_token: session.user.accessToken,
		refresh_token: session.user.refreshToken,
	});

	return sheets({ version: "v4", auth: oauth2Client });
}

export const CACHE_KEY_PUNCHLIST = "google:sheets:punchlist";

// clientIds below comes from every row of the punchlist spreadsheet, unscoped -
// it can run into the hundreds/thousands. Chunking keeps each IN (...) clause
// small regardless of how large the sheet grows.
const MAX_IN_CLAUSE_SIZE = 500;

// The sheet's header carries a suffix (e.g. "PA Expiration (Aetna, ...)"),
// so the column is matched by prefix and exposed under the plain name.
const PA_EXPIRATION_HEADER = "PA Expiration";

const normalizePunchHeader = (header: unknown): string =>
	String(header ?? "").startsWith(PA_EXPIRATION_HEADER)
		? PA_EXPIRATION_HEADER
		: String(header ?? "");

const findPaExpirationIndex = (headers: unknown[]): number =>
	headers.findIndex(
		(header) => normalizePunchHeader(header) === PA_EXPIRATION_HEADER,
	);

export const getPunchData = async (session: Session) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.values.get",
		"Get punchlist",
		() =>
			sheetsApi.spreadsheets.values.get({
				spreadsheetId: PUNCHLIST_ID,
				range: PUNCHLIST_RANGE,
				valueRenderOption: "UNFORMATTED_VALUE",
			}),
	);

	const data = response.data.values ?? [];
	const headers = data[0] ?? [];
	const rows = data.slice(1);

	// Columns that store dates as Google Sheets serial numbers.
	// With UNFORMATTED_VALUE, date cells return a number (days since Dec 30 1899).
	const DATE_COLUMNS = new Set(["DA Scheduled", "EVAL date", "PA Expiration"]);

	const sheetValueToString = (
		key: string,
		val: unknown,
	): string | undefined => {
		if (val === null || val === undefined || val === "") return undefined;
		if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
		if (typeof val === "number") {
			if (DATE_COLUMNS.has(key)) {
				// Google Sheets serial → UTC date. 25569 = days from Dec 30 1899 to Unix epoch.
				const d = new Date((val - 25569) * 86400 * 1000);
				return d.toISOString().slice(0, 10);
			}
			return String(val);
		}
		return String(val);
	};

	const normalizedSheetData: PUNCH_SCHEMA[] = rows
		.filter((row) => {
			const id = row[1];
			return id !== undefined && id !== null && String(id).trim() !== "";
		})
		.map((row) => {
			const punchClient: Partial<PUNCH_SCHEMA> = {};
			punchClient["Client ID"] = String(row[1]);
			const rawName = String(row[0] ?? "");
			let name = rawName
				.toLowerCase()
				.split(" ")
				.map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
				.join(" ");
			name = name
				.split("-")
				.map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
				.join("-");
			name = name
				.split("(")
				.map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
				.join("(");
			name = name
				.split('"')
				.map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
				.join('"');

			punchClient["Client Name"] = name;

			headers.slice(1).forEach((header, index) => {
				const key = normalizePunchHeader(header) as keyof PUNCH_SCHEMA;
				if (key) {
					punchClient[key] = sheetValueToString(
						key,
						row[index + 1],
					) as PUNCH_SCHEMA[keyof PUNCH_SCHEMA];
				}
			});
			return punchClient as PUNCH_SCHEMA;
		});

	const clientIds = normalizedSheetData
		.map((client) => parseInt(client["Client ID"] ?? "", 10))
		.filter((id) => !Number.isNaN(id));

	const clientIdChunks = chunk(clientIds, MAX_IN_CLAUSE_SIZE);

	const [
		dbClientsChunks,
		allFailuresChunks,
		allQuestionnairesChunks,
		past96130ApptsChunks,
	] = await Promise.all([
		Promise.all(
			clientIdChunks.map((ids) =>
				db
					.select({
						client: clients,
						hasExternalRecordsNote: sql<boolean>`CASE WHEN ${externalRecords.content} IS NOT NULL THEN TRUE ELSE FALSE END`,
						externalRecordsRequestedDate: sql<string | null>`(
							SELECT MAX(${externalRecordRequests.requestedDate})
							FROM ${externalRecordRequests}
							WHERE ${externalRecordRequests.clientId} = ${clients.id}
							AND ${externalRecordRequests.requestedDate} IS NOT NULL
					AND (${clients.sessionStartedAt} IS NULL OR ${externalRecordRequests.createdAt} >= ${clients.sessionStartedAt})
						)`,
						// Whether the client has any external_record_request row at all,
						// vs. one scoped to their current session. A client can have the
						// former without the latter after a re-referral: their only
						// request row predates sessionStartedAt, so it's orphaned and
						// records-request.py's own query (which is session-scoped the
						// same way) will never pick them up either.
						hasRecordRequest: sql<boolean>`EXISTS (
						SELECT 1 FROM ${externalRecordRequests}
						WHERE ${externalRecordRequests.clientId} = ${clients.id}
				)`,
						hasCurrentSessionRecordRequest: sql<boolean>`(
						${clients.sessionStartedAt} IS NULL OR EXISTS (
							SELECT 1 FROM ${externalRecordRequests}
							WHERE ${externalRecordRequests.clientId} = ${clients.id}
							AND ${externalRecordRequests.createdAt} >= ${clients.sessionStartedAt}
						)
				)`,
						recordsHoldUntil: sql<string | null>`(
						SELECT MAX(${externalRecordRequests.holdUntil})
						FROM ${externalRecordRequests}
						WHERE ${externalRecordRequests.clientId} = ${clients.id}
						AND ${externalRecordRequests.requestedDate} IS NULL
						AND (${clients.sessionStartedAt} IS NULL OR ${externalRecordRequests.createdAt} >= ${clients.sessionStartedAt})
				)`,
						// When the pending (not-yet-sent) request was queued, as a UTC
						// instant, for display in the "Records Needed - Not Requested" section.
						recordsRequestQueuedDate: sql<string | null>`(
						SELECT DATE_FORMAT(MAX(${externalRecordRequests.createdAt}), '%Y-%m-%dT%H:%i:%sZ')
						FROM ${externalRecordRequests}
						WHERE ${externalRecordRequests.clientId} = ${clients.id}
						AND ${externalRecordRequests.requestedDate} IS NULL
						AND (${clients.sessionStartedAt} IS NULL OR ${externalRecordRequests.createdAt} >= ${clients.sessionStartedAt})
				)`,
					})
					.from(clients)
					.leftJoin(externalRecords, eq(clients.id, externalRecords.clientId))
					.where(inArray(clients.id, ids)),
			),
		),
		Promise.all(
			clientIdChunks.map((ids) =>
				db.select().from(failures).where(inArray(failures.clientId, ids)),
			),
		),
		Promise.all(
			clientIdChunks.map((ids) =>
				db
					.select({ ...getTableColumns(questionnaires) })
					.from(questionnaires)
					.innerJoin(clients, eq(questionnaires.clientId, clients.id))
					.where(
						and(
							inArray(questionnaires.clientId, ids),
							sql`(${clients.sessionStartedAt} IS NULL OR COALESCE(${questionnaires.sent}, ${questionnaires.updatedAt}) >= ${clients.sessionStartedAt})`,
						),
					),
			),
		),
		Promise.all(
			clientIdChunks.map((ids) =>
				db
					.selectDistinct({ clientId: appointments.clientId })
					.from(appointments)
					.innerJoin(clients, eq(appointments.clientId, clients.id))
					.where(
						and(
							inArray(appointments.clientId, ids),
							eq(appointments.cpt, "96130"),
							eq(appointments.cancelled, false),
							eq(appointments.placeholder, false),
							lt(appointments.startTime, new Date()),
							sql`(${clients.sessionStartedAt} IS NULL OR ${appointments.startTime} >= ${clients.sessionStartedAt})`,
						),
					),
			),
		),
	]);

	const dbClients = dbClientsChunks.flat();
	const allFailures = allFailuresChunks.flat();
	const allQuestionnaires = allQuestionnairesChunks.flat();
	const past96130Appts = past96130ApptsChunks.flat();

	const past96130ClientIds = new Set(past96130Appts.map((a) => a.clientId));

	const failureMap = new Map<number, (typeof failures.$inferSelect)[]>();
	allFailures.forEach((failure) => {
		let clientFailures = failureMap.get(failure.clientId);
		if (!clientFailures) {
			clientFailures = [];
			failureMap.set(failure.clientId, clientFailures);
		}
		clientFailures.push(failure);
	});

	const questionnaireMap = new Map<
		number,
		(typeof questionnaires.$inferSelect)[]
	>();
	allQuestionnaires.forEach((q) => {
		let clientQs = questionnaireMap.get(q.clientId);
		if (!clientQs) {
			clientQs = [];
			questionnaireMap.set(q.clientId, clientQs);
		}
		clientQs.push(q);
	});

	const dbClientMap = new Map<number, FullClientInfo>(
		dbClients.map(
			({
				client,
				hasExternalRecordsNote,
				externalRecordsRequestedDate,
				hasRecordRequest,
				hasCurrentSessionRecordRequest,
				recordsHoldUntil,
				recordsRequestQueuedDate,
			}) => [
				client.id,
				{
					...client,
					hasExternalRecordsNote,
					externalRecordsRequestedDate,
					hasRecordRequest,
					hasCurrentSessionRecordRequest,
					recordsHoldUntil,
					recordsRequestQueuedDate,
					failures: failureMap.get(client.id) ?? [],
					questionnaires: questionnaireMap.get(client.id) ?? [],
					hasPast96130Appt: past96130ClientIds.has(client.id),
				} as FullClientInfo,
			],
		),
	);

	const finalData: FullClientInfo[] = normalizedSheetData.map((sheetClient) => {
		const clientId = parseInt(sheetClient["Client ID"] ?? "", 10);
		const dbInfo = dbClientMap.get(clientId);

		if (dbInfo) {
			// Merge the sheet data and database info
			return { ...dbInfo, ...sheetClient } as FullClientInfo;
		}

		// If no match is found, just return the sheet info
		return sheetClient as FullClientInfo;
	});

	return finalData;
};

export const updatePunchData = async (
	session: Session,
	clientId: string,
	updates: {
		daSent?: boolean;
		evalSent?: boolean;
		daDone?: boolean;
		evalDone?: boolean;
		asdAdhd?: string;
		language?: string;
		protocolsScanned?: boolean;
		paAssignedTo?: string;
		paExpiration?: string;
		evalQsNeeded?: boolean;
		newId?: number;
	},
) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.values.get",
		"Get punchlist",
		() =>
			sheetsApi.spreadsheets.values.get({
				spreadsheetId: PUNCHLIST_ID,
				range: PUNCHLIST_RANGE,
			}),
	);

	const data = response.data.values ?? [];
	const headers = data[0] ?? [];
	const rows = data.slice(1);

	const clientRowIndex = rows.findIndex((row) => row[1] === clientId);

	if (clientRowIndex === -1) {
		throw new Error(`Client ID ${clientId} not found in Punchlist`);
	}

	const daSentIndex = headers.indexOf("DA Qs Sent");
	const evalSentIndex = headers.indexOf("EVAL Qs Sent");
	const daDoneIndex = headers.indexOf("DA Qs Done");
	const evalDoneIndex = headers.indexOf("EVAL Qs Done");
	const forIndex = headers.indexOf("For");
	const languageIndex = headers.indexOf("Language");
	const protocolsScannedIndex = headers.indexOf("Protocols scanned?");
	const paAssignedToIndex = headers.indexOf("PA Assigned to");
	const paExpirationIndex = findPaExpirationIndex(headers);
	const evalQsNeededIndex = headers.indexOf("EVAL Qs Needed");

	const updateRequests: sheets_v4.Schema$ValueRange[] = [];

	if (updates.newId !== undefined) {
		const cellAddress = `B${clientRowIndex + 2}`; // Column B is index 1 (Client ID)
		updateRequests.push({
			range: cellAddress,
			values: [[updates.newId.toString()]],
		});
	}

	if (updates.daSent !== undefined) {
		if (daSentIndex === -1) {
			throw new Error("DA Qs Sent column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + daSentIndex)}${
			clientRowIndex + 2
		}`; // +2 because of 0-index + header row
		updateRequests.push({
			range: cellAddress,
			values: [[updates.daSent ? "TRUE" : "FALSE"]],
		});
	}

	if (updates.evalSent !== undefined) {
		if (evalSentIndex === -1) {
			throw new Error("EVAL Qs Sent column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + evalSentIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.evalSent ? "TRUE" : "FALSE"]],
		});
	}

	if (updates.daDone !== undefined) {
		if (daDoneIndex === -1) {
			throw new Error("DA Qs Done column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + daDoneIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.daDone ? "TRUE" : "FALSE"]],
		});
	}

	if (updates.evalDone !== undefined) {
		if (evalDoneIndex === -1) {
			throw new Error("EVAL Qs Done column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + evalDoneIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.evalDone ? "TRUE" : "FALSE"]],
		});
	}

	if (updates.asdAdhd !== undefined) {
		if (forIndex === -1) {
			throw new Error("For column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + forIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.asdAdhd]],
		});
	}

	if (updates.language !== undefined) {
		if (languageIndex === -1) {
			throw new Error("Language column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + languageIndex)}${
			clientRowIndex + 2
		}`;
		const languageValue =
			updates.language === "English" || !updates.language
				? ""
				: updates.language;
		updateRequests.push({
			range: cellAddress,
			values: [[languageValue]],
		});
	}

	if (updates.protocolsScanned !== undefined) {
		if (protocolsScannedIndex === -1) {
			throw new Error("Protocols scanned? column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + protocolsScannedIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.protocolsScanned ? "TRUE" : "FALSE"]],
		});
	}

	if (updates.paAssignedTo !== undefined) {
		if (paAssignedToIndex === -1) {
			throw new Error("PA Assigned to column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + paAssignedToIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.paAssignedTo]],
		});
	}

	if (updates.paExpiration !== undefined) {
		if (paExpirationIndex === -1) {
			throw new Error("PA Expiration column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + paExpirationIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.paExpiration]],
		});
	}

	if (updates.evalQsNeeded !== undefined) {
		if (evalQsNeededIndex === -1) {
			throw new Error("EVAL Qs Needed column not found in Punchlist");
		}
		const cellAddress = `${String.fromCharCode(65 + evalQsNeededIndex)}${
			clientRowIndex + 2
		}`;
		updateRequests.push({
			range: cellAddress,
			values: [[updates.evalQsNeeded ? "TRUE" : "FALSE"]],
		});
	}

	if (updateRequests.length > 0) {
		await googleApiCall(
			"google-sheets",
			"spreadsheets.values.batchUpdate",
			"Update punchlist",
			() =>
				sheetsApi.spreadsheets.values.batchUpdate({
					spreadsheetId: PUNCHLIST_ID,
					requestBody: {
						valueInputOption: "USER_ENTERED",
						data: updateRequests,
					},
				}),
		);
	}

	return true;
};

/** 0-based column index to an A1 column reference (0 -> A, 26 -> AA). */
const columnIndexToLetter = (index: number): string => {
	let n = index;
	let letter = "";
	while (n >= 0) {
		letter = String.fromCharCode((n % 26) + 65) + letter;
		n = Math.floor(n / 26) - 1;
	}
	return letter;
};

// The Punchlist sheet's numeric sheetId, needed for grid-range requests
// (batchUpdate cell formatting) as opposed to A1-notation value writes.
const getPunchlistSheetId = async (
	sheetsApi: sheets_v4.Sheets,
): Promise<number> => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetName = PUNCHLIST_RANGE.split("!")[0];
	const spreadsheet = await googleApiCall(
		"google-sheets",
		"spreadsheets.get",
		"Get punchlist sheet metadata",
		() =>
			sheetsApi.spreadsheets.get({
				spreadsheetId: PUNCHLIST_ID,
				fields: "sheets.properties",
			}),
	);
	const sheetId = spreadsheet.data.sheets?.find(
		(sheet) => sheet.properties?.title === sheetName,
	)?.properties?.sheetId;

	if (sheetId === undefined || sheetId === null) {
		throw new Error(`Sheet "${sheetName}" not found in Punchlist`);
	}
	return sheetId;
};

/**
 * Mirror a report's billing/review state into the punch list during the
 * transition to EMR-owned report tracking. Best-effort: callers log and swallow
 * failures since the DB is the source of truth.
 */
export const updatePunchReportFields = async (
	session: Session,
	clientId: string,
	updates: {
		billed?: boolean;
		firstReviewDone?: boolean;
	},
) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.values.get",
		"Get punchlist",
		() =>
			sheetsApi.spreadsheets.values.get({
				spreadsheetId: PUNCHLIST_ID,
				range: PUNCHLIST_RANGE,
			}),
	);

	const data = response.data.values ?? [];
	const headers = data[0] ?? [];
	const rows = data.slice(1);

	const clientRowIndex = rows.findIndex((row) => row[1] === clientId);
	if (clientRowIndex === -1) {
		throw new Error(`Client ID ${clientId} not found in Punchlist`);
	}

	const columnByField: Record<keyof typeof updates, string> = {
		billed: "Billed?",
		firstReviewDone: "AJP Review Done/Hold for payroll",
	};

	const updateRequests: sheets_v4.Schema$ValueRange[] = [];
	for (const [field, header] of Object.entries(columnByField) as [
		keyof typeof updates,
		string,
	][]) {
		const value = updates[field];
		if (value === undefined) continue;
		const colIndex = headers.indexOf(header);
		if (colIndex === -1) {
			throw new Error(`${header} column not found in Punchlist`);
		}
		updateRequests.push({
			range: `${columnIndexToLetter(colIndex)}${clientRowIndex + 2}`,
			values: [[value ? "TRUE" : "FALSE"]],
		});
	}

	if (updateRequests.length > 0) {
		await googleApiCall(
			"google-sheets",
			"spreadsheets.values.batchUpdate",
			"Update punchlist",
			() =>
				sheetsApi.spreadsheets.values.batchUpdate({
					spreadsheetId: PUNCHLIST_ID,
					requestBody: {
						valueInputOption: "USER_ENTERED",
						data: updateRequests,
					},
				}),
		);
	}

	return true;
};

// Punch-list header -> emr_report (boolean column, *At column, *ByEmail column).
// Kept in sync back into the EMR by syncPunchData; written out by
// updatePunchReportFields. Both halves go away when the punch list is retired.
const PUNCH_REPORT_FIELDS = {
	"Billed?": ["billed", "billedAt", "billedByEmail"],
	"AJP Review Done/Hold for payroll": [
		"firstReviewDone",
		"firstReviewAt",
		"firstReviewByEmail",
	],
} as const satisfies Record<string, readonly [string, string, string]>;

// The second review is tracked by this column's checkbox and cell color: a
// ticked box or red (#ff0000) means the review is needed, green (#00ff00) means
// it is done.
const PUNCH_SECOND_REVIEW_HEADER = "MCS Review Needed";

type ReviewColor = "red" | "green" | null;

// The Sheets API omits a color channel that is 0.
export const classifyReviewColor = (
	background: sheets_v4.Schema$Color | null | undefined,
): ReviewColor => {
	if (!background) return null;
	const [red, green, blue] = [
		background.red,
		background.green,
		background.blue,
	].map((channel) => Math.round((channel ?? 0) * 255));
	if (red === 255 && green === 0 && blue === 0) return "red";
	if (red === 0 && green === 255 && blue === 0) return "green";
	return null;
};

/** Second-review state from its punch-list cell. A done review was also needed. */
export const secondReviewFromCell = (color: ReviewColor, ticked: boolean) => ({
	needed: ticked || color !== null,
	done: color === "green",
});

// Client ID -> color of that client's cell in the second-review column.
const getSecondReviewColors = async (session: Session) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.get",
		"Get punchlist colors",
		() =>
			sheetsApi.spreadsheets.get({
				spreadsheetId: PUNCHLIST_ID,
				ranges: [PUNCHLIST_RANGE],
				includeGridData: true,
				fields:
					"sheets.data.rowData.values(formattedValue,effectiveFormat.backgroundColor)",
			}),
	);

	const colors = new Map<string, ReviewColor>();
	const rowData = response.data.sheets?.[0]?.data?.[0]?.rowData ?? [];
	const header = (rowData[0]?.values ?? []).map((c) => c.formattedValue ?? "");
	const idIndex = header.indexOf("Client ID");
	const columnIndex = header.indexOf(PUNCH_SECOND_REVIEW_HEADER);
	if (idIndex === -1 || columnIndex === -1) return colors;

	for (const row of rowData.slice(1)) {
		const cells = row.values ?? [];
		const clientId = (cells[idIndex]?.formattedValue ?? "").trim();
		if (!clientId) continue;
		colors.set(
			clientId,
			classifyReviewColor(cells[columnIndex]?.effectiveFormat?.backgroundColor),
		);
	}
	return colors;
};

const REVIEW_COLOR_RED = { red: 1, green: 0, blue: 0 };
const REVIEW_COLOR_GREEN = { red: 0, green: 1, blue: 0 };
const REVIEW_COLOR_NONE = { red: 1, green: 1, blue: 1 };

/**
 * Mirror a report's second-review state into the punch list, matching how
 * getSecondReviewColors reads it back: the "MCS Review Needed" cell's
 * background goes red when needed, green when done, white otherwise, and its
 * checkbox is ticked when the review is needed or done.
 * Best-effort: callers log and swallow failures since the DB is the source of
 * truth.
 */
export const updatePunchSecondReview = async (
	session: Session,
	clientId: string,
	state: { needed: boolean; done: boolean },
) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.values.get",
		"Get punchlist",
		() =>
			sheetsApi.spreadsheets.values.get({
				spreadsheetId: PUNCHLIST_ID,
				range: PUNCHLIST_RANGE,
			}),
	);

	const data = response.data.values ?? [];
	const headers = data[0] ?? [];
	const rows = data.slice(1);

	const clientRowIndex = rows.findIndex((row) => row[1] === clientId);
	if (clientRowIndex === -1) {
		throw new Error(`Client ID ${clientId} not found in Punchlist`);
	}
	const columnIndex = headers.indexOf(PUNCH_SECOND_REVIEW_HEADER);
	if (columnIndex === -1) {
		throw new Error(
			`${PUNCH_SECOND_REVIEW_HEADER} column not found in Punchlist`,
		);
	}

	const sheetId = await getPunchlistSheetId(sheetsApi);
	const rowIndex = clientRowIndex + 1; // +1 for the header row, grid index is 0-based.
	const backgroundColor = state.done
		? REVIEW_COLOR_GREEN
		: state.needed
			? REVIEW_COLOR_RED
			: REVIEW_COLOR_NONE;

	await googleApiCall(
		"google-sheets",
		"spreadsheets.batchUpdate",
		"Update punchlist second review cell",
		() =>
			sheetsApi.spreadsheets.batchUpdate({
				spreadsheetId: PUNCHLIST_ID,
				requestBody: {
					requests: [
						{
							updateCells: {
								range: {
									sheetId,
									startRowIndex: rowIndex,
									endRowIndex: rowIndex + 1,
									startColumnIndex: columnIndex,
									endColumnIndex: columnIndex + 1,
								},
								rows: [
									{
										values: [
											{
												// A checkbox cell only renders as a box for a real
												// boolean; text shows up as the word instead.
												userEnteredValue: {
													boolValue: state.needed || state.done,
												},
												userEnteredFormat: { backgroundColor },
											},
										],
									},
								],
								fields: "userEnteredValue,userEnteredFormat.backgroundColor",
							},
						},
					],
				},
			}),
	);

	return true;
};

const PUNCHLIST_SYNC_ACTOR_EMAIL = "punchlist-sync";

const punchCellIsChecked = (val: string | undefined) =>
	(val ?? "").trim().toUpperCase() === "TRUE";

// Redis key per client holding the PA Expiration date the sync last acted on.
const PA_DATE_SEEN_PREFIX = "punchlist:pa-date-seen:";

type NewPaDate = {
	id: number;
	date: string;
	// The date came from the database (TherapyAppointment), not the sheet, so it
	// still has to be written to the sheet's "PA Expiration" cell.
	writeDate: boolean;
	checkBox: boolean;
};

// Acts once per client and PA date: writes the date to the sheet when it only
// exists in the database, and checks "EVAL Qs Needed". A date already seen is
// skipped, so a box staff later uncheck stays unchecked until a new date lands.
const checkEvalQsForNewPaDates = async (
	ctx: Context & { session: Session },
	paDates: NewPaDate[],
) => {
	if (paDates.length === 0) return;
	const keys = paDates.map((p) => `${PA_DATE_SEEN_PREFIX}${p.id}`);
	const seen = await ctx.redis.mget(keys);
	let wroteSheet = false;

	// Sequential: each write re-reads the sheet to find the client's row.
	for (const [i, p] of paDates.entries()) {
		if (seen[i] === p.date) continue;
		if (p.writeDate || p.checkBox) {
			await updatePunchData(ctx.session, String(p.id), {
				...(p.writeDate && { paExpiration: p.date }),
				...(p.checkBox && { evalQsNeeded: true }),
			});
			wroteSheet = true;
		}
		await ctx.redis.set(keys[i] as string, p.date);
	}
	if (wroteSheet) await invalidateCache(ctx, CACHE_KEY_PUNCHLIST);
};

const PUNCH_SYNC_THROTTLE_MS = 60_000;
// lazy: per server process; a multi-instance deploy syncs once per instance per window.
let lastPunchSyncAt = 0;

/**
 * Runs `syncPunchData` at most once per window, since each run reads the whole
 * punch list from Google. Returns how many database updates it made, or null
 * when the window skipped it.
 */
export const syncPunchDataThrottled = async (
	ctx: Context & { session: Session },
) => {
	const now = Date.now();
	if (now - lastPunchSyncAt < PUNCH_SYNC_THROTTLE_MS) return null;
	lastPunchSyncAt = now;
	return syncPunchData(ctx);
};

/** Returns the number of database updates the sync issued. */
/**
 * Background sync to the punchlist. Sheet access runs as the server user
 * (getServiceSession), not whoever's request triggered it; the signed-in user's
 * session is only used for edits they make themselves.
 */
export const syncPunchData = async (
	requestCtx: Context & { session: Session },
) => {
	const ctx = { ...requestCtx, session: await getServiceSession() };
	// The three reads are independent, so fetch them together.
	const [allPunchData, secondReviewColors, openReports] = await Promise.all([
		// Read live, not through the punch list cache: a stale copy would miss
		// recent sheet edits and disagree with the live cell colors.
		getPunchData(ctx.session),
		getSecondReviewColors(ctx.session),
		// Current billing/review state of every open report, to skip no-op writes.
		db
			.select({
				clientId: reports.clientId,
				status: reports.status,
				writerCompletedAt: reports.writerCompletedAt,
				billed: reports.billed,
				firstReviewDone: reports.firstReviewDone,
				secondReviewNeeded: reports.secondReviewNeeded,
				secondReviewDone: reports.secondReviewDone,
			})
			.from(reports)
			.where(isNull(reports.archivedAt)),
	]);

	const updatePromises: Promise<unknown>[] = [];
	// Clients with a PA date (from the sheet or TherapyAppointment) to act on, and
	// which of those need the "EVAL Qs Needed" box checked.
	const newPaDates: NewPaDate[] = [];
	const today = formatInBusinessTime(new Date(), "yyyy-MM-dd");

	const openReportByClient = new Map(openReports.map((r) => [r.clientId, r]));

	for (const client of allPunchData) {
		const updates: Partial<Client> = {};

		if (
			client.For &&
			(ALLOWED_ASD_ADHD_VALUES as unknown as string[]).includes(client.For) &&
			client.For !== client.asdAdhd
		) {
			updates.asdAdhd = client.For as Client["asdAdhd"];
		}

		if (
			client.Language &&
			client.Language.trim() !== "" &&
			client.Language.trim() !== client.language
		) {
			updates.language = client.Language.trim();
		}

		if (
			client["PA Assigned to"] &&
			client["PA Assigned to"].trim() !== "" &&
			client["PA Assigned to"].trim() !== client.paAssignedTo
		) {
			updates.paAssignedTo = client["PA Assigned to"].trim();
		}

		if (Object.keys(updates).length > 0) {
			updatePromises.push(
				db.update(clients).set(updates).where(eq(clients.id, client.id)),
			);
		}

		// A PA expiration date means the authorization came through, so the eval
		// questionnaires are now needed (unless already needed, sent, or done).
		// Each date is acted on once (see PA_DATE_SEEN_PREFIX), so unchecking the
		// box by hand sticks. The date normally comes from the sheet. When the
		// sheet cell has none (blank or a status), a current date from
		// TherapyAppointment is used and written to the sheet. Past dates are
		// ignored: they are old authorizations, not a new one.
		const sheetPaDate = client["PA Expiration"];
		const taPaDate =
			client.precertExpires && client.precertExpires >= today
				? client.precertExpires
				: undefined;
		const writeDate = !isPunchDate(sheetPaDate) && taPaDate !== undefined;
		const paDate = isPunchDate(sheetPaDate) ? sheetPaDate : taPaDate;
		if (client.id && paDate) {
			newPaDates.push({
				id: client.id,
				date: paDate,
				writeDate,
				checkBox:
					!punchCellIsChecked(client["EVAL Qs Needed"]) &&
					!punchCellIsChecked(client["EVAL Qs Sent"]) &&
					!punchCellIsChecked(client["EVAL Qs Done"]),
			});
		}

		// Report billing/review checkboxes -> emr_report.
		const report = client.id ? openReportByClient.get(client.id) : undefined;
		if (report) {
			const reportPatch: Record<string, boolean | Date | string | null> = {};
			for (const [header, [col, atCol, byCol]] of Object.entries(
				PUNCH_REPORT_FIELDS,
			)) {
				const sheetValue = punchCellIsChecked(
					client[header as keyof typeof client] as string | undefined,
				);
				if (report[col as keyof typeof report] === sheetValue) continue;
				reportPatch[col] = sheetValue;
				reportPatch[atCol] = sheetValue ? new Date() : null;
				reportPatch[byCol] = sheetValue ? PUNCHLIST_SYNC_ACTOR_EMAIL : null;
			}
			const color = secondReviewColors.get(String(client.id));
			if (color !== undefined) {
				const secondReview = secondReviewFromCell(
					color,
					punchCellIsChecked(client[PUNCH_SECOND_REVIEW_HEADER]),
				);
				const secondReviewFields = [
					{
						col: "secondReviewNeeded",
						atCol: "secondReviewNeededAt",
						byCol: "secondReviewByEmail",
						wanted: secondReview.needed,
					},
					{
						col: "secondReviewDone",
						atCol: "secondReviewDoneAt",
						byCol: "secondReviewDoneByEmail",
						wanted: secondReview.done,
					},
				] as const;
				for (const { col, atCol, byCol, wanted } of secondReviewFields) {
					if (report[col] === wanted) continue;
					reportPatch[col] = wanted;
					reportPatch[atCol] = wanted ? new Date() : null;
					reportPatch[byCol] = wanted ? PUNCHLIST_SYNC_ACTOR_EMAIL : null;
				}
			}
			// Billing or reviewing a report means the writer has finished it.
			const anyBillingOrReview = [
				"billed",
				"firstReviewDone",
				"secondReviewNeeded",
				"secondReviewDone",
			].some(
				(col) =>
					(reportPatch[col] ?? report[col as keyof typeof report]) === true,
			);
			if (
				anyBillingOrReview &&
				!report.writerCompletedAt &&
				["claimed", "submitted", "approved"].includes(report.status)
			) {
				reportPatch.writerCompletedAt = new Date();
				reportPatch.writerCompletedByEmail = PUNCHLIST_SYNC_ACTOR_EMAIL;
				if (report.status === "claimed") reportPatch.status = "submitted";
			}
			if (Object.keys(reportPatch).length > 0) {
				updatePromises.push(
					db
						.update(reports)
						.set(reportPatch)
						.where(
							and(eq(reports.clientId, client.id), isNull(reports.archivedAt)),
						),
				);
			}
		}
	}

	// A client that has left the punchlist no longer has an open report. Skipped
	// when the sheet yields no client ids, so a failed or empty read can't
	// archive everything.
	const punchClientIds = allPunchData.flatMap((c) => (c.id ? [c.id] : []));
	if (punchClientIds.length > 0) {
		updatePromises.push(
			db
				.update(reports)
				.set({ archivedAt: new Date() })
				.where(
					and(
						isNull(reports.archivedAt),
						notInArray(reports.clientId, punchClientIds),
					),
				),
		);
	}

	await Promise.all(updatePromises);

	await checkEvalQsForNewPaDates(ctx, newPaDates);
	return updatePromises.length;
};

export const pushToPunch = async (
	session: Session,
	client: {
		id: number;
		fullName: string;
		asdAdhd: string | null;
		language?: string | null;
		primaryPayer: string | null;
		secondaryPayer: string | null;
		privatePay?: boolean;
		location: string | null;
		daQsNeeded?: boolean;
		evalQsNeeded?: boolean;
	},
) => {
	const { PUNCHLIST_ID, PUNCHLIST_RANGE } = env;
	const sheetsApi = getSheetsClient(session);

	const response = await googleApiCall(
		"google-sheets",
		"spreadsheets.values.get",
		"Get punchlist",
		() =>
			sheetsApi.spreadsheets.values.get({
				spreadsheetId: PUNCHLIST_ID,
				range: PUNCHLIST_RANGE,
			}),
	);

	const data = response.data.values ?? [];
	const headers = data[0] ?? [];
	const rows = data.slice(1);

	const nameIndex = 0;
	const idIndex = headers.indexOf("Client ID");
	const forIndex = headers.indexOf("For");
	const languageIndex = headers.indexOf("Language");
	const primaryPayerIndex = headers.indexOf("Primary Payer");
	const secondaryPayerIndex = headers.indexOf("Secondary Payer");
	const paExpirationIndex = findPaExpirationIndex(headers);
	const locationIndex = headers.indexOf("Location");
	const daQsNeededIndex = headers.indexOf("DA Qs Needed");
	const evalQsNeededIndex = headers.indexOf("EVAL Qs Needed");

	if (idIndex === -1 || forIndex === -1 || primaryPayerIndex === -1) {
		throw new Error(
			"Required columns (Client ID, For, Primary Payer) not found in Punchlist",
		);
	}

	// Find the first blank row (where Client Name at index 0 and Client ID at detected index are both empty or whitespace)
	let targetRowIndex = rows.findIndex(
		(row) =>
			(!row[nameIndex] || row[nameIndex].toString().trim() === "") &&
			(!row[idIndex] || row[idIndex].toString().trim() === ""),
	);

	const needsNewRow = targetRowIndex === -1;
	if (needsNewRow) {
		// If no blank row found in the existing range, append after the last row
		targetRowIndex = rows.length;
	}

	const updateRequests: sheets_v4.Schema$ValueRange[] = [];

	const rowNumber = targetRowIndex + 2; // +1 for 0-index, +1 for header row

	if (needsNewRow) {
		const sheetId = await getPunchlistSheetId(sheetsApi);

		// Insert a new row at the end, inheriting formatting/validation from the row above it
		await googleApiCall(
			"google-sheets",
			"spreadsheets.batchUpdate",
			"Insert new punchlist row",
			() =>
				sheetsApi.spreadsheets.batchUpdate({
					spreadsheetId: PUNCHLIST_ID,
					requestBody: {
						requests: [
							{
								insertDimension: {
									range: {
										sheetId,
										dimension: "ROWS",
										startIndex: rowNumber - 1,
										endIndex: rowNumber,
									},
									inheritFromBefore: true,
								},
							},
						],
					},
				}),
		);
	}

	updateRequests.push({
		range: `${String.fromCharCode(65 + nameIndex)}${rowNumber}`,
		values: [[client.fullName]],
	});
	updateRequests.push({
		range: `${String.fromCharCode(65 + idIndex)}${rowNumber}`,
		values: [[client.id.toString()]],
	});
	updateRequests.push({
		range: `${String.fromCharCode(65 + forIndex)}${rowNumber}`,
		values: [[client.asdAdhd ?? ""]],
	});

	if (languageIndex !== -1) {
		const languageValue =
			client.language === "English" || !client.language ? "" : client.language;
		updateRequests.push({
			range: `${String.fromCharCode(65 + languageIndex)}${rowNumber}`,
			values: [[languageValue]],
		});
	}

	updateRequests.push({
		range: `${String.fromCharCode(65 + primaryPayerIndex)}${rowNumber}`,
		values: [[client.primaryPayer ?? ""]],
	});

	if (secondaryPayerIndex !== -1) {
		updateRequests.push({
			range: `${String.fromCharCode(65 + secondaryPayerIndex)}${rowNumber}`,
			values: [[client.secondaryPayer ?? ""]],
		});
	}

	if (paExpirationIndex !== -1 && client.privatePay) {
		updateRequests.push({
			range: `${String.fromCharCode(65 + paExpirationIndex)}${rowNumber}`,
			values: [["PP"]],
		});
	}

	if (locationIndex !== -1) {
		updateRequests.push({
			range: `${String.fromCharCode(65 + locationIndex)}${rowNumber}`,
			values: [[client.location ?? ""]],
		});
	}

	if (daQsNeededIndex !== -1) {
		updateRequests.push({
			range: `${String.fromCharCode(65 + daQsNeededIndex)}${rowNumber}`,
			values: [[client.daQsNeeded ? "TRUE" : "FALSE"]],
		});
	}

	if (evalQsNeededIndex !== -1) {
		updateRequests.push({
			range: `${String.fromCharCode(65 + evalQsNeededIndex)}${rowNumber}`,
			values: [[client.evalQsNeeded ? "TRUE" : "FALSE"]],
		});
	}

	await sheetsApi.spreadsheets.values.batchUpdate({
		spreadsheetId: PUNCHLIST_ID,
		requestBody: {
			valueInputOption: "USER_ENTERED",
			data: updateRequests,
		},
	});

	return true;
};

export const CACHE_KEY_MISSING_PUNCHLIST = "google:sheets:missing-punchlist";

export const getMissingFromPunchlistData = async (session: Session) => {
	const punchClients = await getPunchData(session);
	const punchClientIds = new Set(
		punchClients
			.map((c) => c["Client ID"])
			.filter((id): id is string => typeof id === "string" && id.trim() !== "")
			.map((id) => parseInt(id, 10))
			.filter((id) => !Number.isNaN(id)),
	);

	const activeDbClients = await db.query.clients.findMany({
		where: and(
			eq(clients.status, true),
			not(eq(sql`LENGTH(${clients.id})`, 5)),
			notInArray(
				sql`LOWER(${clients.fullName})`,
				TEST_NAMES.map((n) => n.toLowerCase()),
			),
		),
	});

	return activeDbClients.filter((client) => !punchClientIds.has(client.id));
};

// Google Calendar
export function getCalendarClient(session: Session) {
	if (!session.user.accessToken || !session.user.refreshToken) {
		throw new Error("Missing access token for Google Calendar API.");
	}

	const { AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET } = env;
	const oauth2Client = new OAuth2Client({
		clientId: AUTH_GOOGLE_ID,
		clientSecret: AUTH_GOOGLE_SECRET,
	});
	oauth2Client.setCredentials({
		access_token: session.user.accessToken,
		refresh_token: session.user.refreshToken,
	});

	return calendar({ version: "v3", auth: oauth2Client });
}

interface AvailabilityEvent {
	summary: string;
	start: Date;
	end: Date;
	isRecurring: boolean;
	recurrenceRule?: string;
	isUnavailability: boolean;
	isAllDay?: boolean;
}

interface Event {
	summary: string;
	start: { dateTime?: string; date?: string; timeZone: string };
	end: { dateTime?: string; date?: string; timeZone: string };
	eventType?: string;
	transparency?: string;
	recurrence?: string[];
}

export async function createAvailabilityEvent(
	session: Session,
	eventData: AvailabilityEvent,
) {
	const calendar = getCalendarClient(session);

	const formatDate = (date: Date) => {
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, "0");
		const day = String(date.getDate()).padStart(2, "0");
		return `${year}-${month}-${day}`;
	};

	const formatDateTime = (date: Date) => date.toISOString();

	const event: Event = {
		summary: eventData.summary,
		start: {
			timeZone: BUSINESS_TIMEZONE,
		},
		end: {
			timeZone: BUSINESS_TIMEZONE,
		},
	};

	if (eventData.isAllDay) {
		event.start.date = formatDate(eventData.start);
		// endDate is stored inclusive in the form; Google Calendar expects exclusive
		event.end.date = formatDate(new Date(eventData.end.getTime() + 86400000));
	} else {
		event.start.dateTime = formatDateTime(eventData.start);
		event.end.dateTime = formatDateTime(eventData.end);
	}

	if (eventData.isUnavailability) {
		event.eventType = "outOfOffice";
		event.transparency = "opaque";
	}

	if (eventData.isRecurring && eventData.recurrenceRule) {
		event.recurrence = [eventData.recurrenceRule];
	}

	const response = await googleApiCall(
		"google-calendar",
		"events.insert",
		"Create calendar event",
		() => calendar.events.insert({ calendarId: "primary", requestBody: event }),
	);

	return response.data;
}

export interface CalendarEvent {
	id: string | null | undefined;
	summary: string | null | undefined;
	start: Date;
	end: Date;
	isUnavailability: boolean;
	isAllDay: boolean;
	// A staff-created "planned office" marker (see planOffice/unplanOffice in
	// the schedulingHelper router), not a real availability window - callers
	// computing bookable slots must exclude these.
	isPlanned: boolean;
	officeKey?: string;
	officeKeys?: string[];
	recurrence?: string[];
	recurringEventId?: string | null;
}

// Matches the title format planOffice/create_all_day_event writes (see
// PLANNED_OFFICE_TITLE_PREFIX in python/utils/google.py).
export const PLANNED_OFFICE_TITLE_PREFIX = "Planned: ";

const isMidnight = (date: Date) => {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: BUSINESS_TIMEZONE,
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
		hour12: false,
	}).formatToParts(date);

	const hour = parts.find((p) => p.type === "hour")?.value;
	const minute = parts.find((p) => p.type === "minute")?.value;
	const second = parts.find((p) => p.type === "second")?.value;

	return (hour === "00" || hour === "24") && minute === "00" && second === "00";
};

export function mergeOutOfOfficeEvents(events: CalendarEvent[]) {
	if (events.length === 0) return [];

	const sorted = [...events].sort(
		(a, b) => a.start.getTime() - b.start.getTime(),
	);

	return sorted.reduce<CalendarEvent[]>((acc, current) => {
		const last = acc[acc.length - 1];
		if (!last || current.start.getTime() > last.end.getTime()) {
			acc.push({ ...current });
		} else if (current.end.getTime() > last.end.getTime()) {
			last.end = current.end;
		}
		return acc;
	}, []);
}

export function splitAvailabilityByOOO(
	officeEvents: CalendarEvent[],
	oooEvents: CalendarEvent[],
) {
	const mergedOOO = mergeOutOfOfficeEvents(oooEvents);
	const finalAvailability: CalendarEvent[] = [];

	for (const officeEvent of officeEvents) {
		let currentEventParts = [officeEvent];

		for (const oooEvent of mergedOOO) {
			const newParts: CalendarEvent[] = [];
			for (const part of currentEventParts) {
				const overlap =
					part.start.getTime() < oooEvent.end.getTime() &&
					part.end.getTime() > oooEvent.start.getTime();

				if (!overlap) {
					newParts.push(part);
					continue;
				}

				if (part.start.getTime() < oooEvent.start.getTime()) {
					newParts.push({
						...part,
						id: `${part.id}-1`,
						end: oooEvent.start,
						isAllDay: false,
					});
				}

				if (part.end.getTime() > oooEvent.end.getTime()) {
					newParts.push({
						...part,
						id: `${part.id}-2`,
						start: oooEvent.end,
						isAllDay: false,
					});
				}
			}
			currentEventParts = newParts;
		}

		finalAvailability.push(...currentEventParts);
	}

	return finalAvailability;
}

export function classifyAvailabilityEvents(
	rawEvents: calendar_v3.Schema$Event[],
	allOffices: { prettyName: string; key: string }[],
): CalendarEvent[] {
	const nameToKeyMap = new Map(
		allOffices.map((office) => [office.prettyName.toLowerCase(), office.key]),
	);
	nameToKeyMap.set("virtual", "VIRTUAL");

	const officeRegex = /Available\s*-\s*(.*)/i;
	const plannedRegex = new RegExp(`^${PLANNED_OFFICE_TITLE_PREFIX}(.*)`, "i");

	return rawEvents
		.filter(
			(event) =>
				event.summary?.toLowerCase().includes("available") ||
				event.summary?.toLowerCase().includes("out of office") ||
				event.summary
					?.toLowerCase()
					.startsWith(PLANNED_OFFICE_TITLE_PREFIX.toLowerCase()) ||
				event.eventType === "outOfOffice",
		)
		.map((event) => {
			const startDateTime = event.start?.dateTime || event.start?.date;
			const endDateTime = event.end?.dateTime || event.end?.date;
			const isOOO =
				event.eventType === "outOfOffice" ||
				event.summary?.toLowerCase().trim() === "out of office";
			const isPlanned = !isOOO && !!event.summary?.match(plannedRegex);

			const startDateObj = startDateTime ? new Date(startDateTime) : new Date();
			const endDateObj = endDateTime ? new Date(endDateTime) : new Date();

			const isAllDay =
				!!event.start?.date ||
				(!!event.start?.dateTime &&
					!!event.end?.dateTime &&
					isMidnight(startDateObj) &&
					isMidnight(endDateObj) &&
					startDateObj.getTime() < endDateObj.getTime());

			let extractedOfficeKeys: string[] = [];

			if (event.summary && !isOOO) {
				const match = event.summary.match(
					isPlanned ? plannedRegex : officeRegex,
				);
				if (match?.[1]) {
					const officeNames = match[1].split(",").map((s) => s.trim());
					extractedOfficeKeys = officeNames
						.map((name) => nameToKeyMap.get(name.toLowerCase()))
						.filter((key): key is string => key !== undefined);
				}
			}

			return {
				id: event.id,
				summary: event.summary,
				start: startDateObj,
				end: endDateObj,
				isUnavailability: isOOO,
				isAllDay: isAllDay,
				isPlanned,
				officeKey: extractedOfficeKeys[0], // Keep for backward compatibility
				officeKeys: extractedOfficeKeys,
				recurrence: event.recurrence ?? undefined,
				recurringEventId: event.recurringEventId,
			};
		});
}

export async function getAvailabilityEvents(
	session: Session,
	startDate: Date,
	endDate: Date,
	calendarId = "primary",
): Promise<CalendarEvent[]> {
	const calendarApi = getCalendarClient(session);
	const allItems: calendar_v3.Schema$Event[] = [];
	let pageToken: string | undefined;

	do {
		const response = await googleApiCall(
			"google-calendar",
			"events.list",
			"List calendar events",
			() =>
				calendarApi.events.list({
					calendarId,
					timeMin: startDate.toISOString(),
					timeMax: endDate.toISOString(),
					singleEvents: true,
					orderBy: "startTime",
					pageToken: pageToken,
				}),
		);

		if (response.data.items) {
			allItems.push(...response.data.items);
		}

		pageToken = response.data.nextPageToken ?? undefined;
	} while (pageToken);

	const allOffices = await db.query.offices.findMany({});
	return classifyAvailabilityEvents(allItems, allOffices);
}

export async function updateAvailabilityEvent(
	session: Session,
	eventId: string,
	eventData: AvailabilityEvent,
) {
	const calendar = getCalendarClient(session);

	const formatDate = (date: Date) => {
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, "0");
		const day = String(date.getDate()).padStart(2, "0");
		return `${year}-${month}-${day}`;
	};

	const formatDateTime = (date: Date) => date.toISOString();

	const event: calendar_v3.Schema$Event = {
		summary: eventData.summary,
		start: eventData.isAllDay
			? {
					date: formatDate(eventData.start),
					timeZone: BUSINESS_TIMEZONE,
				}
			: {
					dateTime: formatDateTime(eventData.start),
					timeZone: BUSINESS_TIMEZONE,
				},
		end: eventData.isAllDay
			? {
					// endDate is stored inclusive in the form; Google Calendar expects exclusive
					date: formatDate(new Date(eventData.end.getTime() + 86400000)),
					timeZone: BUSINESS_TIMEZONE,
				}
			: {
					dateTime: formatDateTime(eventData.end),
					timeZone: BUSINESS_TIMEZONE,
				},
	};

	if (eventData.isUnavailability) {
		event.eventType = "outOfOffice";
		event.transparency = "opaque";
	} else {
		event.eventType = "default";
	}

	if (eventData.isRecurring && eventData.recurrenceRule) {
		event.recurrence = [eventData.recurrenceRule];
	} else if (!eventData.isRecurring) {
		// To remove recurrence from a master event, we must set it to null or []
		event.recurrence = [];
	}

	const response = await googleApiCall(
		"google-calendar",
		"events.patch",
		"Update calendar event",
		() =>
			calendar.events.patch({
				calendarId: "primary",
				eventId: eventId,
				requestBody: event,
			}),
	);

	return response.data;
}

export async function deleteAvailabilityEvent(
	session: Session,
	eventId: string,
) {
	const calendar = getCalendarClient(session);

	await googleApiCall(
		"google-calendar",
		"events.delete",
		"Delete calendar event",
		() => calendar.events.delete({ calendarId: "primary", eventId: eventId }),
	);

	return { success: true };
}
