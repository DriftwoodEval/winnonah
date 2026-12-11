import {
	addDays,
	addMonths,
	endOfMonth,
	endOfWeek,
	format,
	startOfMonth,
	startOfWeek,
	subDays,
} from "date-fns";
import { dateOnlyToLocalDate, formatInBusinessTime } from "~/lib/utils";

/**
 * Rolling ranges, laid out as rows of last / this / next. A null slot is left
 * empty. Weeks run Monday to Sunday.
 */
export const DATE_PRESET_ROWS = [
	{
		label: "Day",
		slots: [
			{ id: "yesterday", label: "Yesterday" },
			{ id: "today", label: "Today" },
			{ id: "tomorrow", label: "Tomorrow" },
		],
	},
	{
		label: "Week",
		slots: [
			{ id: "lastWeek", label: "Last" },
			{ id: "thisWeek", label: "This" },
			{ id: "nextWeek", label: "Next" },
		],
	},
	{
		label: "7 days",
		slots: [
			{ id: "last7", label: "Last" },
			null,
			{ id: "next7", label: "Next" },
		],
	},
	{
		label: "Month",
		slots: [
			{ id: "lastMonth", label: "Last" },
			{ id: "thisMonth", label: "This" },
			{ id: "nextMonth", label: "Next" },
		],
	},
] as const;

export type DatePresetId = NonNullable<
	(typeof DATE_PRESET_ROWS)[number]["slots"][number]
>["id"];

/**
 * Business-local dates ("YYYY-MM-DD"), both ends included. An empty end is
 * open. A `preset` replaces from and to: it is turned into dates each time the
 * range is used, so a saved "Next week" always means the coming week.
 */
export interface DateRange {
	from: string;
	to: string;
	preset?: DatePresetId;
}

export const NO_RANGE: DateRange = { from: "", to: "" };

const weekOpts = { weekStartsOn: 1 } as const;

function presetBounds(id: DatePresetId, today: Date): [Date, Date] {
	switch (id) {
		case "today":
			return [today, today];
		case "yesterday":
			return [subDays(today, 1), subDays(today, 1)];
		case "tomorrow":
			return [addDays(today, 1), addDays(today, 1)];
		case "last7":
			return [subDays(today, 7), today];
		case "next7":
			return [today, addDays(today, 7)];
		case "lastWeek": {
			const day = subDays(today, 7);
			return [startOfWeek(day, weekOpts), endOfWeek(day, weekOpts)];
		}
		case "thisWeek":
			return [startOfWeek(today, weekOpts), endOfWeek(today, weekOpts)];
		case "nextWeek": {
			const day = addDays(today, 7);
			return [startOfWeek(day, weekOpts), endOfWeek(day, weekOpts)];
		}
		case "lastMonth": {
			const day = addMonths(today, -1);
			return [startOfMonth(day), endOfMonth(day)];
		}
		case "thisMonth":
			return [startOfMonth(today), endOfMonth(today)];
		case "nextMonth": {
			const day = addMonths(today, 1);
			return [startOfMonth(day), endOfMonth(day)];
		}
	}
}

function isPreset(id: string | undefined): id is DatePresetId {
	return (
		id !== undefined &&
		DATE_PRESET_ROWS.some((row) => row.slots.some((slot) => slot?.id === id))
	);
}

// Every row of a filtered table asks, so resolve each preset once per day.
let cache: { today: string; byId: Map<string, DateRange> } | null = null;

/** The range as plain dates, with a preset turned into today's dates. */
export function resolveRange(range: DateRange): DateRange {
	const id = range.preset;
	if (!isPreset(id)) return { from: range.from, to: range.to };
	const today = formatInBusinessTime(new Date(), "yyyy-MM-dd");
	if (cache?.today !== today) cache = { today, byId: new Map() };
	let resolved = cache.byId.get(id);
	if (!resolved) {
		const base = dateOnlyToLocalDate(today) ?? new Date();
		const [from, to] = presetBounds(id, base);
		resolved = {
			from: format(from, "yyyy-MM-dd"),
			to: format(to, "yyyy-MM-dd"),
		};
		cache.byId.set(id, resolved);
	}
	return resolved;
}

export function rangeActive(range: DateRange): boolean {
	return isPreset(range.preset) || range.from !== "" || range.to !== "";
}

/** A row with no date never matches an active range. */
export function inDateRange(
	day: string | null | undefined,
	range: DateRange,
): boolean {
	if (!rangeActive(range)) return true;
	if (!day) return false;
	const { from, to } = resolveRange(range);
	return (!from || day >= from) && (!to || day <= to);
}
