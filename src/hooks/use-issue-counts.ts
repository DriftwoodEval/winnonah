import { useCheckPermission } from "~/hooks/use-check-permission";
import {
	buildIssueCounts,
	type IssueCount,
	type IssueListData,
} from "~/lib/issues/issue-counts";
import {
	ISSUE_LIST_PERMISSIONS,
	type IssueListId,
} from "~/lib/issues/issue-titles";
import { api } from "~/trpc/react";

interface IssueQueryOptions {
	staleTime?: number;
	refetchInterval?: number;
}

/**
 * Raw data for the issue lists `wants` accepts that the user has permission to
 * see. Queries share cache entries with the Issues page lists, so calling this
 * alongside them adds no extra requests.
 */
export function useIssueListData(
	wants: (id: IssueListId) => boolean,
	options: IssueQueryOptions = {},
): IssueListData {
	const can = useCheckPermission();
	// Some lists come from the same procedure, so one query can serve several.
	const query = (...ids: IssueListId[]) => ({
		...options,
		enabled: ids.some((id) => wants(id) && can(ISSUE_LIST_PERMISSIONS[id])),
	});

	const { data: districtErrors } = api.clients.getDistrictErrors.useQuery(
		undefined,
		query("missingDistricts", "poorAddressLookup"),
	);
	const { data: babyNetErrors } = api.clients.getBabyNetErrors.useQuery(
		undefined,
		query("babyNetAgeOut"),
	);
	const { data: adultClients } = api.clients.getAdultClients.useQuery(
		undefined,
		query("adultClients"),
	);
	const { data: expiringPaNoEval } = api.clients.getExpiringPaNoEval.useQuery(
		undefined,
		query("expiringPaNoEval"),
	);
	const { data: notInTAErrors } = api.clients.getNotInTAErrors.useQuery(
		undefined,
		query("notInTA"),
	);
	const { data: dropList } = api.clients.getDropList.useQuery(
		undefined,
		query("dropList"),
	);
	const { data: autismStops } = api.clients.getAutismStops.useQuery(
		undefined,
		query("autismStops"),
	);
	const { data: pausedClients } = api.clients.getPaused.useQuery(
		undefined,
		query("pausedClients"),
	);
	const { data: evaluationInProcess } =
		api.clients.getEvaluationInProcess.useQuery(
			undefined,
			query("evaluationInProcess"),
		);
	const { data: notesOnlyClients } = api.clients.getNotesOnlyClients.useQuery(
		undefined,
		query("notesOnly"),
	);
	const { data: duplicateFolderNames } = api.google.findDuplicates.useQuery(
		undefined,
		query("duplicateDriveFolders"),
	);
	const { data: noDriveIds } = api.clients.getNoDriveIdErrors.useQuery(
		undefined,
		query("noDriveIds"),
	);
	const { data: dd4 } = api.clients.getDD4.useQuery(undefined, query("dd4"));
	const { data: possiblePrivatePay } =
		api.clients.getPossiblePrivatePay.useQuery(
			undefined,
			query("possiblePrivatePay"),
		);
	const { data: unreviewedRecords } = api.clients.getUnreviewedRecords.useQuery(
		undefined,
		query("unreviewedRecords"),
	);
	const { data: unconfirmedCharterSchool } =
		api.clients.getUnconfirmedCharterSchool.useQuery(
			undefined,
			query("charterSchoolConfirm"),
		);
	const { data: insuranceMismatch } = api.clients.getInsuranceMismatch.useQuery(
		undefined,
		query("insuranceMismatch"),
	);
	const { data: specialAccommodations } =
		api.clients.getSpecialAccommodations.useQuery(
			undefined,
			query("specialAccommodations"),
		);
	const { data: ddsRequests } = api.clients.getDdsRequests.useQuery(
		undefined,
		query("ddsRequests"),
	);
	const { data: medicaidNotFound } = api.clients.getMedicaidNotFound.useQuery(
		undefined,
		query("medicaidNotFound"),
	);
	const { data: medicaidIneligible } =
		api.clients.getMedicaidIneligible.useQuery(
			undefined,
			query("medicaidIneligible"),
		);
	const { data: mergeSuggestions } = api.clients.getMergeSuggestions.useQuery(
		undefined,
		query("notesOnly"),
	);
	const { data: duplicateQLinks } =
		api.questionnaires.getDuplicateLinks.useQuery(
			undefined,
			query("duplicateQuestionnaireLinks", "sharedQuestionnaires"),
		);
	const { data: justAddedQuestionnaires } =
		api.questionnaires.getJustAdded.useQuery(
			undefined,
			query("justAddedQuestionnaires"),
		);
	const { data: partialBatteries } =
		api.questionnaires.getPartialBatteries.useQuery(
			undefined,
			query("partialBatteries"),
		);
	const { data: punchlistIssues } = api.google.verifyPunchClients.useQuery(
		undefined,
		query("punchlistNotInDb", "punchlistInactive", "punchlistDuplicateIds"),
	);
	const { data: noReferralSource } = api.clients.getNoReferralSource.useQuery(
		undefined,
		query("noReferralSource"),
	);
	const { data: missingAppointments } =
		api.clients.getMissingAppointments.useQuery(
			undefined,
			query("missingAppointments"),
		);
	const { data: duplicateNames } = api.clients.getDuplicateNames.useQuery(
		undefined,
		query("duplicateNames"),
	);

	return {
		dd4,
		justAdded: justAddedQuestionnaires,
		paused: pausedClients,
		evaluationInProcess,
		missingAppointments,
		autismStops,
		punchlist: punchlistIssues,
		noReferralSource,
		districtErrors,
		babyNetErrors,
		adultClients,
		expiringPaNoEval,
		notInTA: notInTAErrors,
		dropList,
		notesOnly: notesOnlyClients,
		mergeSuggestions,
		noDriveIds,
		possiblePrivatePay,
		unreviewedRecords,
		charterSchool: unconfirmedCharterSchool,
		insuranceMismatch,
		specialAccommodations,
		ddsRequests,
		medicaidNotFound,
		medicaidIneligible,
		duplicateFolders: duplicateFolderNames,
		duplicateLinks: duplicateQLinks,
		duplicateNames,
		partialBatteries,
	};
}

/**
 * Item counts for every issue list the user has permission to see, keyed by
 * the list's title on the Issues page.
 */
export function useIssueCounts(options: IssueQueryOptions = {}): IssueCount[] {
	const can = useCheckPermission();
	return buildIssueCounts(
		useIssueListData(() => true, options),
		can,
	);
}
