import { useSession } from "next-auth/react";
import { useState } from "react";
import { useIssueListData } from "~/hooks/use-issue-counts";
import { issueListEntries } from "~/lib/issues/issue-clients";
import {
	type PinnedList,
	pinnedListKey,
	pinnedListLabel,
	pinnedListPosition,
	resolvePinnedListEntries,
} from "~/lib/pinned-list";
import { api } from "~/trpc/react";

/** Which list the user has pinned, and the actions to change it. */
export function usePinnedListChoice() {
	const utils = api.useUtils();

	const { data: pinned } = api.users.getPinnedList.useQuery(undefined, {
		refetchOnMount: "always",
	});
	const setPinnedList = api.users.setPinnedList.useMutation({
		onSuccess: () => utils.users.getPinnedList.invalidate(),
	});
	const clearPinnedList = api.users.clearPinnedList.useMutation({
		onSuccess: () => utils.users.getPinnedList.invalidate(),
	});

	return {
		pinned: pinned ?? null,
		isPinned: (candidate: PinnedList) =>
			!!pinned && pinnedListKey(pinned) === pinnedListKey(candidate),
		setPinned: (list: PinnedList) => setPinnedList.mutate(list),
		clearPinned: () => clearPinnedList.mutate(),
	};
}

/**
 * The pinned list plus its resolved, ordered entries, for the prev/next bar on
 * a client page (`PinnedListNav.tsx`). Loads the data behind the pinned list,
 * so a pin button should use `usePinnedListChoice` instead.
 */
function usePinnedList() {
	const { data: session } = useSession();
	const utils = api.useUtils();
	const { pinned, clearPinned } = usePinnedListChoice();

	const isSection = pinned?.kind === "dashboardSection";
	const isAdminReview = pinned?.kind === "adminReview";

	// lazy: on a client page this fires the same cached getDashboardData query
	// the dashboard uses. Extra fetch, acceptable; refetch left off.
	const { data: dashboardData } = api.google.getDashboardData.useQuery(
		undefined,
		{ enabled: isSection },
	);
	const { data: adminClients } = api.adminReview.getAllEnabled.useQuery(
		undefined,
		{ enabled: isAdminReview },
	);
	const { data: listFilters } = api.users.getListFilters.useQuery(undefined, {
		enabled: isAdminReview,
		refetchOnMount: "always",
	});

	const updateListFilters = api.users.updateListFilters.useMutation({
		onSuccess: () => utils.users.getListFilters.invalidate(),
	});

	const issueData = useIssueListData(
		(id) => pinned?.kind === "issueList" && pinned.id === id,
	);

	const adminFilters = listFilters?.adminReview ?? [];

	const entries = !pinned
		? []
		: pinned.kind === "issueList"
			? issueListEntries(pinned.id, issueData)
			: resolvePinnedListEntries(pinned, {
					dashboardSections: dashboardData?.sections,
					adminClients: adminClients ?? undefined,
					adminFilters: listFilters?.adminReview,
					userEmail: session?.user?.email,
				});

	return {
		pinned,
		label: pinned ? pinnedListLabel(pinned) : null,
		entries,
		clearPinned,
		adminFilters,
		setAdminFilter: (key: "mine" | "waiting", on: boolean) => {
			const next = on
				? [...adminFilters.filter((v) => v !== key), key]
				: adminFilters.filter((v) => v !== key);
			updateListFilters.mutate({ key: "adminReview", filters: next });
		},
		clearAdminFilters: () =>
			updateListFilters.mutate({ key: "adminReview", filters: [] }),
	};
}

/** Prev/next position of one client within the pinned list. */
export function usePinnedListNav(currentHash: string) {
	const {
		pinned,
		label,
		entries,
		clearPinned,
		adminFilters,
		setAdminFilter,
		clearAdminFilters,
	} = usePinnedList();

	// Where this client was last seen in the list, kept so the walk can continue
	// after they leave it.
	const spot = pinned ? `${pinnedListKey(pinned)}:${currentHash}` : null;
	const [lastSeen, setLastSeen] = useState({ spot, index: -1 });
	const { index, onList, prev, next } = pinnedListPosition(
		entries,
		currentHash,
		lastSeen.spot === spot && lastSeen.index !== -1 ? lastSeen.index : null,
	);
	if (onList && (lastSeen.spot !== spot || lastSeen.index !== index)) {
		setLastSeen({ spot, index });
	}

	return {
		pinned,
		label,
		entries,
		onList,
		index,
		total: entries.length,
		prev,
		next,
		clearPinned,
		adminFilters,
		setAdminFilter,
		clearAdminFilters,
	};
}
