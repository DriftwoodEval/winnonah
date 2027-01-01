import { z } from "zod";
import { isClientColor } from "./colors";
import {
	type DashboardClient,
	type DashboardSection,
	SECTION_NEEDS_OUTREACH,
	SECTION_REACHED_OUT_NEEDS_REVIEW,
	SECTION_RECORDS_REQUESTED_NOT_RETURNED,
} from "./dashboard";
import { ISSUE_LIST_IDS, ISSUE_TITLES } from "./issues/issue-titles";
import type { FullClientInfo } from "./models";

/**
 * A single list a user can "pin" to walk through client by client. Only one is
 * pinned at a time (stored on `users.pinnedList`). Admin Review carries no
 * filter state here: the Mine/Waiting toggles live in
 * `users.listFilters["adminReview"]` and are re-applied when the list is
 * resolved, so a pinned Admin Review list always matches the dashboard.
 */
export const pinnedListSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("dashboardSection"), title: z.string() }),
	z.object({ kind: z.literal("adminReview") }),
	z.object({ kind: z.literal("issueList"), id: z.enum(ISSUE_LIST_IDS) }),
]);

export type PinnedList = z.infer<typeof pinnedListSchema>;

export function pinnedListLabel(pinned: PinnedList): string {
	if (pinned.kind === "adminReview") return "Admin Review";
	if (pinned.kind === "issueList") return ISSUE_TITLES[pinned.id];
	return pinned.title;
}

/** Text that tells pinned lists apart: equal keys mean the same list. */
export function pinnedListKey(pinned: PinnedList): string {
	return `${pinned.kind}:${pinnedListLabel(pinned)}`;
}

/** Outreach sections deep-link to the referral tab, matching Dashboard.tsx. */
function sectionTab(title: string): string | undefined {
	return title === SECTION_NEEDS_OUTREACH ||
		title === SECTION_REACHED_OUT_NEEDS_REVIEW
		? "referral"
		: undefined;
}

export interface PinnedListEntry {
	hash: string;
	name: string;
	tab?: string;
	/** Client color key, when set. */
	color?: string;
	/** Admin Review only: the client is waiting on something. */
	waiting?: boolean;
	/** Blocker/alert labels, rendered as destructive chips (same as the dashboard). */
	chips: string[];
	/** Muted supporting text lines (matched sections, extra info, claimed by, ...). */
	meta: string[];
	/** A single line rendered in the danger color (dashboard `dangerInfo`). */
	danger?: string;
}

interface ResolveArgs {
	dashboardSections?: DashboardSection[];
	adminClients?: {
		clientHash: string;
		clientName: string | null;
		claimedUserName: string | null;
		claimedUserEmail: string | null;
		waiting: boolean | null;
	}[];
	adminFilters?: string[];
	userEmail?: string | null;
}

/** First word of a name, matching how the dashboard shortens "Claimed by". */
function firstName(name: string): string {
	return name.split(" ")[0] ?? name;
}

/**
 * Turns one dashboard-section client into a list entry, carrying the same
 * badges and supporting text the dashboard row shows for that section.
 */
function dashboardEntry(
	raw: DashboardClient,
	sectionTitle: string,
	tab: string | undefined,
): PinnedListEntry {
	const c = raw as FullClientInfo & DashboardClient;
	const isOutreach =
		sectionTitle === SECTION_NEEDS_OUTREACH ||
		sectionTitle === SECTION_REACHED_OUT_NEEDS_REVIEW;
	const isRecordsNotReturned =
		sectionTitle === SECTION_RECORDS_REQUESTED_NOT_RETURNED;

	const chips: string[] = (c.failures ?? []).map((f) => f.reason);
	if (isRecordsNotReturned && c.evaluationInProcess)
		chips.push("Eval In Process");
	if (c.autismStop) chips.push("Autism Stop");
	if (c.pause) chips.push("Paused");
	const attempts = c.referralData?.outreachAttempts?.length ?? 0;
	if (sectionTitle === SECTION_NEEDS_OUTREACH && attempts > 0) {
		chips.push(`${attempts}/3 attempts`);
	}

	const meta: string[] = [];
	const language = c.language ?? c.Language;
	if (isRecordsNotReturned && c.asdAdhd) meta.push(c.asdAdhd);
	if (isOutreach && language && language.toLowerCase() !== "english") {
		meta.push(`(${language})`);
	}
	if (isOutreach && c.referralData?.outreachClaimedBy) {
		meta.push(`Claimed by ${firstName(c.referralData.outreachClaimedBy)}`);
	}
	if (c.matchedSections && c.matchedSections.length > 0) {
		meta.push(c.matchedSections.join(", "));
	}
	if (c.extraInfo) meta.push(c.extraInfo);

	return {
		hash: c.hash,
		name: c.fullName ?? c["Client Name"] ?? "",
		tab,
		color: c.color && isClientColor(c.color) ? c.color : undefined,
		chips,
		meta,
		danger: c.dangerInfo,
	};
}

/**
 * The ordered list of clients for a pinned dashboard section or Admin Review
 * (issue lists use `issueListEntries`). Server ordering is already correct for
 * both kinds (dashboard sections are pre-sorted, getAllEnabled is
 * ordered by updatedAt/name), so this only filters and maps.
 */
export function resolvePinnedListEntries(
	pinned: Exclude<PinnedList, { kind: "issueList" }>,
	args: ResolveArgs,
): PinnedListEntry[] {
	if (pinned.kind === "dashboardSection") {
		const section = args.dashboardSections?.find(
			(s) => s.title === pinned.title,
		);
		const tab = sectionTab(pinned.title);
		return (section?.clients ?? []).map((c) =>
			dashboardEntry(c, pinned.title, tab),
		);
	}

	const filters = args.adminFilters ?? [];
	const showMineOnly = filters.includes("mine");
	const showWaitingOnly = filters.includes("waiting");

	return (args.adminClients ?? [])
		.filter((c) => {
			if (showMineOnly && c.claimedUserEmail !== args.userEmail) return false;
			if (showWaitingOnly && !c.waiting) return false;
			return true;
		})
		.map((c) => ({
			hash: c.clientHash,
			name: c.clientName ?? "",
			tab: "admin-review",
			waiting: c.waiting ?? false,
			chips: [],
			meta: c.claimedUserName
				? [`Claimed by ${firstName(c.claimedUserName)}`]
				: [],
		}));
}

/**
 * Where a client sits in the pinned list and who comes before and after.
 * `lastIndex` is the position the client held before leaving the list, which
 * happens when the reason they were listed gets fixed. Their neighbors then
 * come from that spot, so the walk carries on.
 */
export function pinnedListPosition(
	entries: PinnedListEntry[],
	hash: string,
	lastIndex: number | null,
) {
	const index = entries.findIndex((e) => e.hash === hash);
	const onList = index !== -1;
	if (!onList && lastIndex === null) {
		return { index, onList, prev: null, next: null };
	}
	// Others may have left too, so the old spot can be past the end by now.
	const at = onList ? index : Math.min(lastIndex ?? 0, entries.length);
	return {
		index,
		onList,
		prev: entries[at - 1] ?? null,
		next: entries[onList ? at + 1 : at] ?? null,
	};
}
