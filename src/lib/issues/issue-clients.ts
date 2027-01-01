import type { PinnedListEntry } from "~/lib/pinned-list";
import { formatShortDate } from "~/lib/utils";
import type { IssueListData } from "./issue-counts";
import type { IssueListId } from "./issue-titles";

interface IssueRow {
	hash?: string | null;
	fullName?: string | null;
	additionalInfo?: string;
	initialFailureDate?: string;
	/** A DDS fax that matched no client, so the row has no client page. */
	ddsUnmatched?: boolean;
}

/** Notes Only clients with a suggested match first, otherwise in the order given. */
export function sortNotesOnlyClients<T extends { id: number }>(
	clients: T[],
	mergeSuggestions: { notesOnlyClient: { id: number } }[],
): T[] {
	const suggested = new Set(mergeSuggestions.map((s) => s.notesOnlyClient.id));
	return clients.toSorted(
		(a, b) => Number(suggested.has(b.id)) - Number(suggested.has(a.id)),
	);
}

/** The rows of one issue list, in the order the Issues page shows them. */
function issueListRows(id: IssueListId, data: IssueListData): IssueRow[] {
	const rows: Record<IssueListId, () => IssueRow[] | undefined> = {
		dd4: () => data.dd4,
		justAddedQuestionnaires: () => data.justAdded,
		pausedClients: () => data.paused,
		evaluationInProcess: () => data.evaluationInProcess,
		missingAppointments: () => data.missingAppointments,
		autismStops: () => data.autismStops,
		// These rows are names on the punchlist with no client page.
		punchlistNotInDb: () => [],
		punchlistInactive: () => data.punchlist?.inactiveClients,
		punchlistDuplicateIds: () =>
			data.punchlist?.duplicateIdClients.map((c) => ({
				hash: c.hash,
				fullName: c.fullName ?? c["Client Name"],
			})),
		noReferralSource: () => data.noReferralSource,
		missingDistricts: () => data.districtErrors?.clientsWithoutDistrict,
		poorAddressLookup: () => data.districtErrors?.clientsWithPoorAddressLookup,
		babyNetAgeOut: () => data.babyNetErrors,
		adultClients: () => data.adultClients,
		expiringPaNoEval: () => data.expiringPaNoEval,
		notInTA: () => data.notInTA,
		dropList: () => data.dropList,
		notesOnly: () =>
			sortNotesOnlyClients(data.notesOnly ?? [], data.mergeSuggestions ?? []),
		noDriveIds: () => data.noDriveIds,
		possiblePrivatePay: () => data.possiblePrivatePay,
		unreviewedRecords: () => data.unreviewedRecords,
		charterSchoolConfirm: () => data.charterSchool,
		insuranceMismatch: () => data.insuranceMismatch,
		specialAccommodations: () => data.specialAccommodations,
		ddsRequests: () => data.ddsRequests,
		medicaidNotFound: () => data.medicaidNotFound,
		medicaidIneligible: () => data.medicaidIneligible,
		duplicateDriveFolders: () =>
			data.duplicateFolders?.data.map((group) => ({
				hash: group.clientHash,
				fullName: group.clientFullName,
			})),
		duplicateQuestionnaireLinks: () =>
			data.duplicateLinks?.duplicatePerClient.flatMap(
				(item) => item.client ?? [],
			),
		sharedQuestionnaires: () =>
			data.duplicateLinks?.sharedAcrossClients.flatMap((shared) =>
				shared.clients.map(({ client }) => client),
			),
		duplicateNames: () =>
			data.duplicateNames?.flatMap((group) =>
				group.pairs.flatMap((pair) => [pair.clientA, pair.clientB]),
			),
		partialBatteries: () => data.partialBatteries,
	};
	return rows[id]() ?? [];
}

/**
 * The clients of a pinned issue list, in page order. Each client appears once
 * even when the list has several rows for them, so prev/next never gets stuck,
 * and rows without a client page are left out.
 */
export function issueListEntries(
	id: IssueListId,
	data: IssueListData,
): PinnedListEntry[] {
	const entries = new Map<string, PinnedListEntry>();
	for (const row of issueListRows(id, data)) {
		if (!row.hash || row.ddsUnmatched || entries.has(row.hash)) continue;
		const meta: string[] = [];
		if (row.additionalInfo) meta.push(row.additionalInfo);
		if (row.initialFailureDate) {
			meta.push(`first failed ${formatShortDate(row.initialFailureDate)}`);
		}
		entries.set(row.hash, {
			hash: row.hash,
			name: row.fullName ?? "",
			chips: [],
			meta,
		});
	}
	return [...entries.values()];
}
