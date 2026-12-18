import { api } from "~/trpc/react";

/** Default left-to-right order of the Reports table's optional columns. */
export const REPORT_COLUMN_IDS = [
	"type",
	"evalDate",
	"evaluator",
	"writer",
	"claimedOn",
	"writerDone",
	"status",
	"secondReview",
	"billed",
	"firstReviewDone",
	"paid",
	"notes",
] as const;

export type ReportColumnId = (typeof REPORT_COLUMN_IDS)[number];

const KNOWN_IDS: readonly string[] = REPORT_COLUMN_IDS;

/**
 * The user's saved Reports column order and hidden columns, with optimistic
 * setters. Columns added since the order was saved go at the end.
 */
export function useReportsColumns() {
	const utils = api.useUtils();
	const { data: saved } = api.users.getReportsColumns.useQuery();
	const { mutate: save } = api.users.setReportsColumns.useMutation();

	const savedOrder = (saved?.order ?? []).filter((id): id is ReportColumnId =>
		KNOWN_IDS.includes(id),
	);
	const order = [
		...savedOrder,
		...REPORT_COLUMN_IDS.filter((id) => !savedOrder.includes(id)),
	];
	const hidden = new Set(saved?.hidden ?? []);

	const update = async (next: { order: string[]; hidden: string[] }) => {
		// Cancel any in-flight fetch so it can't land after this optimistic
		// write and revert the change.
		await utils.users.getReportsColumns.cancel();
		utils.users.getReportsColumns.setData(undefined, next);
		save(next);
	};

	const toggle = (id: ReportColumnId) => {
		const nextHidden = new Set(hidden);
		if (!nextHidden.delete(id)) nextHidden.add(id);
		return update({ order, hidden: [...nextHidden] });
	};

	const move = (id: ReportColumnId, delta: -1 | 1) => {
		const from = order.indexOf(id);
		const to = from + delta;
		if (to < 0 || to >= order.length) return;
		const next = [...order];
		next.splice(to, 0, ...next.splice(from, 1));
		return update({ order: next, hidden: [...hidden] });
	};

	return { order, hidden, toggle, move };
}
