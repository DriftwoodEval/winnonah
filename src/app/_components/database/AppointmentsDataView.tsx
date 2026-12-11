"use client";

import { Redact } from "@components/redaction/Redact";
import {
	ColumnFilter,
	type FilterOption,
} from "@components/shared/ColumnFilter";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import type { inferRouterOutputs } from "@trpc/server";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Skeleton } from "@ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@ui/table";
import { Armchair, CalendarX, MapIcon, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import {
	useCallback,
	useDeferredValue,
	useEffect,
	useMemo,
	useState,
} from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import {
	compareDateOnly,
	evaluatorDisplayName,
	formatInBusinessTime,
	formatShortDate,
} from "~/lib/utils";
import type { AppRouter } from "~/server/api/root";
import { api } from "~/trpc/react";
import {
	beforeSession,
	CLIENT_STATUS_OPTIONS,
	ClientLink,
	type ColumnSpec,
	ColumnsMenu,
	CurrentSessionToggle,
	clientStatusValue,
	countBy,
	type DateRange,
	DateRangeFilter,
	FixedCols,
	inDateRange,
	NO_RANGE,
	OverflowTitles,
	PinLineButton,
	pinnedRowClass,
	rangeActive,
	SortableHead,
	type SortDir,
	SpacerRow,
	useColumnLayout,
	useSavedPlace,
	useSavedView,
	useVirtualRows,
	VIRTUAL_TABLE_HEADER,
	VIRTUAL_TABLE_HEIGHT,
	visibleWidths,
} from "./shared";

type AppointmentRow =
	inferRouterOutputs<AppRouter>["workSummary"]["listAppointments"][number];

const NOT_RECORDED = "Not recorded";
const OUT_OF_ORDER = "Out of order";

function toOptions(labels: string[]): FilterOption[] {
	return labels.map((label) => ({ value: label, label }));
}

const STATUS_OPTIONS = toOptions(["Scheduled", "Cancelled"]);

const TYPE_LABELS: Record<string, string> = {
	DA: "DA",
	EVAL: "Eval",
	DAEVAL: "DA+Eval",
};
const TYPE_OPTIONS: FilterOption[] = Object.entries(TYPE_LABELS).map(
	([value, label]) => ({ value, label }),
);

// Logged and late start are filtered by range, since exact minutes rarely match.
const LOGGED_OPTIONS = toOptions([
	"Recorded",
	"Under 60 min",
	"60 to 119 min",
	"120 to 179 min",
	"180 min or more",
	OUT_OF_ORDER,
	NOT_RECORDED,
]);
const LATE_START_OPTIONS = toOptions([
	"Recorded",
	"On time or early",
	"1 to 5 min late",
	"6 to 15 min late",
	"16 min or more late",
	NOT_RECORDED,
]);
const VS_PROJECTED_OPTIONS = toOptions([
	"Recorded",
	"15 min or more over",
	"1 to 14 min over",
	"On projection",
	"1 to 14 min under",
	"15 min or more under",
	NOT_RECORDED,
]);
const RECORDED = "Recorded";
const RECORDED_OPTIONS = toOptions([RECORDED, NOT_RECORDED]);

function loggedRange(minutes: number | undefined): string {
	if (minutes === undefined) return NOT_RECORDED;
	const rounded = Math.round(minutes);
	if (rounded < 60) return "Under 60 min";
	if (rounded < 120) return "60 to 119 min";
	if (rounded < 180) return "120 to 179 min";
	return "180 min or more";
}

function lateStartRange(minutes: number | undefined): string {
	if (minutes === undefined) return NOT_RECORDED;
	const rounded = Math.round(minutes);
	if (rounded <= 0) return "On time or early";
	if (rounded <= 5) return "1 to 5 min late";
	if (rounded <= 15) return "6 to 15 min late";
	return "16 min or more late";
}

// Logged minutes, unless the left time is before the started time. Check-in
// times are entered by hand, so that happens, and the length is meaningless.
function validLogged(row: AppointmentRow): number | undefined {
	return row.loggedMinutes !== undefined && row.loggedMinutes >= 0
		? row.loggedMinutes
		: undefined;
}

function startedBeforeArrived(row: AppointmentRow): boolean {
	return !!row.startedAt && !!row.arrivedAt && row.startedAt < row.arrivedAt;
}

function leftBeforeStarted(row: AppointmentRow): boolean {
	return row.loggedMinutes !== undefined && row.loggedMinutes < 0;
}

function isOutOfOrder(row: AppointmentRow): boolean {
	return startedBeforeArrived(row) || leftBeforeStarted(row);
}

function outOfOrderBy(name: string): string {
	return `${OUT_OF_ORDER}: ${name}`;
}

// The staff who entered the step that came out earlier than the step before it.
function outOfOrderStaff(row: AppointmentRow): string[] {
	const staff: string[] = [];
	if (startedBeforeArrived(row)) staff.push(row.startedByName ?? "Unknown");
	if (leftBeforeStarted(row)) staff.push(row.leftByName ?? "Unknown");
	return staff;
}

// Logged minus projected minutes, when both are known.
function overProjected(row: AppointmentRow): number | undefined {
	const logged = validLogged(row);
	if (logged === undefined || row.projectedMinutes === undefined) {
		return undefined;
	}
	return logged - row.projectedMinutes;
}

function vsProjectedRange(minutes: number | undefined): string {
	if (minutes === undefined) return NOT_RECORDED;
	const rounded = Math.round(minutes);
	if (rounded >= 15) return "15 min or more over";
	if (rounded >= 1) return "1 to 14 min over";
	if (rounded === 0) return "On projection";
	if (rounded > -15) return "1 to 14 min under";
	return "15 min or more under";
}

// A value that is present also matches the "Recorded" option, so one tick
// shows every row with any value instead of ticking each range.
function withRecorded(value: string): string[] {
	return value === NOT_RECORDED ? [value] : [RECORDED, value];
}

// A recorded step also matches the name of the staff member who entered it.
function stepState(time: Date | null, by: string | null): string[] {
	if (!time) return [NOT_RECORDED];
	return by ? [RECORDED, by] : [RECORDED];
}

// Each filter's values for a row. Rows match a filter when it has no selection
// or its selection includes one of the row's values.
const FILTER_VALUES = {
	statuses: (row: AppointmentRow) => [row.status],
	clientStatuses: (row: AppointmentRow) => [clientStatusValue(row)],
	evaluators: (row: AppointmentRow) => [String(row.evaluatorNpi)],
	types: (row: AppointmentRow) => [row.daEval ?? ""],
	logged: (row: AppointmentRow) =>
		isOutOfOrder(row)
			? [OUT_OF_ORDER, ...outOfOrderStaff(row).map(outOfOrderBy)]
			: withRecorded(loggedRange(validLogged(row))),
	vsProjected: (row: AppointmentRow) =>
		withRecorded(vsProjectedRange(overProjected(row))),
	lateStart: (row: AppointmentRow) =>
		withRecorded(lateStartRange(row.lateStartMinutes)),
	arrived: (row: AppointmentRow) => stepState(row.arrivedAt, row.arrivedByName),
	started: (row: AppointmentRow) => stepState(row.startedAt, row.startedByName),
	left: (row: AppointmentRow) => stepState(row.leftAt, row.leftByName),
};

type FilterKey = keyof typeof FILTER_VALUES;
type Filters = Record<FilterKey, string[]>;

const FILTER_KEYS = Object.keys(FILTER_VALUES) as FilterKey[];

// Cancelled visits stay hidden until the viewer asks for them.
const DEFAULT_FILTERS: Filters = {
	statuses: ["Scheduled"],
	clientStatuses: ["active"],
	evaluators: [],
	types: [],
	logged: [],
	vsProjected: [],
	lateStart: [],
	arrived: [],
	started: [],
	left: [],
};

// A link from another page (the work summary) sets filters and a date range in
// the URL: `from` and `to`, plus any filter key with one or more values.
// Such a view starts with every client status and is not saved or restored.
function viewFromLink(
	params: URLSearchParams,
): { filters: Filters; range: DateRange } | null {
	const from = params.get("from");
	const to = params.get("to");
	const linkedKeys = FILTER_KEYS.filter((key) => params.has(key));
	if (linkedKeys.length === 0 && !(from && to)) return null;

	const filters: Filters = { ...DEFAULT_FILTERS, clientStatuses: [] };
	for (const key of linkedKeys) filters[key] = params.getAll(key);
	return { filters, range: from && to ? { from, to } : NO_RANGE };
}

// Each filter is skipped when `except` names it, so a filter's own counts
// reflect every other active filter but not its own selection.
function matchesFilters(
	row: AppointmentRow,
	filters: Filters,
	except?: FilterKey,
): boolean {
	return FILTER_KEYS.every((key) => {
		if (key === except || filters[key].length === 0) return true;
		return FILTER_VALUES[key](row).some((v) => filters[key].includes(v));
	});
}

type SortKey =
	| "date"
	| "status"
	| "client"
	| "evaluator"
	| "type"
	| "projected"
	| "logged"
	| "vsProjected"
	| "lateStart"
	| "arrived"
	| "started"
	| "left"
	| "dob"
	| "verified";

function compareNumbers(a: number | undefined, b: number | undefined): number {
	return (a ?? -Infinity) - (b ?? -Infinity);
}

function compareTimes(a: Date | null, b: Date | null): number {
	return compareNumbers(a?.getTime(), b?.getTime());
}

function compareRows(
	a: AppointmentRow,
	b: AppointmentRow,
	sort: SortKey,
): number {
	switch (sort) {
		case "status":
			return a.status.localeCompare(b.status);
		case "date":
			return a.startTime.getTime() - b.startTime.getTime();
		case "client":
			return a.clientName.localeCompare(b.clientName);
		case "evaluator":
			return a.evaluatorName.localeCompare(b.evaluatorName);
		case "type":
			return (a.daEval ?? "").localeCompare(b.daEval ?? "");
		case "projected":
			return compareNumbers(a.projectedMinutes, b.projectedMinutes);
		case "logged":
			return compareNumbers(validLogged(a), validLogged(b));
		case "vsProjected":
			return compareNumbers(overProjected(a), overProjected(b));
		case "lateStart":
			return compareNumbers(a.lateStartMinutes, b.lateStartMinutes);
		case "arrived":
			return compareTimes(a.arrivedAt, b.arrivedAt);
		case "started":
			return compareTimes(a.startedAt, b.startedAt);
		case "left":
			return compareTimes(a.leftAt, b.leftAt);
		case "dob":
			return compareDateOnly(a.dob, b.dob);
		case "verified":
			return compareDateOnly(a.insuranceVerifiedDate, b.insuranceVerifiedDate);
	}
}

function formatMinutes(minutes: number | undefined): string {
	return minutes === undefined ? "—" : `${Math.round(minutes)} min`;
}

// Signed difference spelled out in words, so the sign never has to be decoded.
function formatDifference(
	minutes: number | undefined,
	positive: string,
	negative: string,
	zero: string,
): string {
	if (minutes === undefined) return "—";
	const rounded = Math.round(minutes);
	if (rounded === 0) return zero;
	return `${Math.abs(rounded)} min ${rounded > 0 ? positive : negative}`;
}

function formatTime(date: Date | null): string {
	return date ? formatInBusinessTime(date, "h:mm a") : "—";
}

function formatDiagnosis(row: AppointmentRow): string {
	const type = row.daEval ? (TYPE_LABELS[row.daEval] ?? row.daEval) : "—";
	return row.asdAdhd && row.daEval !== "DA" ? `${type} (${row.asdAdhd})` : type;
}

const COLUMNS = [
	{ id: "date", label: "Date", width: 7 },
	{ id: "status", label: "Status", width: 6 },
	{ id: "client", label: "Client", width: 11, required: true },
	{ id: "evaluator", label: "Evaluator", width: 9 },
	{ id: "type", label: "Type", width: 12 },
	{ id: "projected", label: "Projected", width: 7 },
	{ id: "logged", label: "Logged", width: 7 },
	{ id: "vsProjected", label: "vs Projected", width: 9 },
	{ id: "lateStart", label: "Late Start", width: 9 },
	{ id: "arrived", label: "Arrived", width: 8 },
	{ id: "started", label: "Started", width: 8 },
	{ id: "left", label: "Left", width: 7 },
	{ id: "dob", label: "DOB", width: 8, hiddenByDefault: true },
	{ id: "insurance", label: "Insurance", width: 12, hiddenByDefault: true },
	{ id: "memberId", label: "Member ID", width: 11, hiddenByDefault: true },
	{
		id: "taLink",
		label: "TA",
		width: 9,
		hiddenByDefault: true,
	},
	{
		id: "insuranceVerified",
		label: "Insurance Verified",
		width: 11,
		hiddenByDefault: true,
	},
] as const satisfies readonly ColumnSpec<string>[];

type ColumnId = (typeof COLUMNS)[number]["id"];

// The column each filter belongs to. A hidden column's filter is ignored, like
// the directory, so nothing is filtered by a column the viewer can't see.
const FILTER_COLUMN: Record<FilterKey, ColumnId> = {
	statuses: "status",
	clientStatuses: "client",
	evaluators: "evaluator",
	types: "type",
	logged: "logged",
	vsProjected: "vsProjected",
	lateStart: "lateStart",
	arrived: "arrived",
	started: "started",
	left: "left",
};

export function AppointmentsDataView() {
	const { data, isLoading, isError, refetch } =
		api.workSummary.listAppointments.useQuery();
	const utils = api.useUtils();
	// The date is set on the server; patch the cached row so the table does not refetch.
	const setInsuranceVerified = api.workSummary.setInsuranceVerified.useMutation(
		{
			onSuccess: ({ insuranceVerifiedDate }, { appointmentId }) =>
				utils.workSummary.listAppointments.setData(undefined, (prev) =>
					prev?.map((r) =>
						r.id === appointmentId ? { ...r, insuranceVerifiedDate } : r,
					),
				),
		},
	);

	const searchParams = useSearchParams();
	const linkParams = searchParams.toString();
	const [linked, setLinked] = useState(
		() => viewFromLink(searchParams) !== null,
	);
	const [filters, setFilters] = useState<Filters>(
		() => viewFromLink(searchParams)?.filters ?? DEFAULT_FILTERS,
	);
	const [range, setRange] = useState<DateRange>(
		() => viewFromLink(searchParams)?.range ?? NO_RANGE,
	);
	const [dobRange, setDobRange] = useState<DateRange>(NO_RANGE);
	const [verifiedRange, setVerifiedRange] = useState<DateRange>(NO_RANGE);
	// The work summary counts every session, so a link from it starts with old
	// sessions included.
	const [currentSessionOnly, setCurrentSessionOnly] = useState(
		() => viewFromLink(searchParams) === null,
	);

	// The page can stay mounted while the URL changes (opening another link
	// from the work summary), so each new link is applied here too.
	useEffect(() => {
		const view = viewFromLink(new URLSearchParams(linkParams));
		if (!view) return;
		setLinked(true);
		setFilters(view.filters);
		setRange(view.range);
		setCurrentSessionOnly(false);
	}, [linkParams]);
	const [sort, setSort] = useState<SortKey>("date");
	const [sortDir, setSortDir] = useState<SortDir>("desc");
	const [clientSearch, setClientSearch] = useState("");
	const columns = useColumnLayout(COLUMNS);
	const savedPlace = useSavedPlace("database-appointments");

	useSavedView(
		"appointments",
		{
			filters,
			range,
			dobRange,
			verifiedRange,
			currentSessionOnly,
			sort,
			sortDir,
			clientSearch,
			columns: columns.layout,
		},
		(saved) => {
			if (saved.filters) setFilters({ ...DEFAULT_FILTERS, ...saved.filters });
			if (saved.range) setRange({ ...NO_RANGE, ...saved.range });
			if (saved.dobRange) setDobRange({ ...NO_RANGE, ...saved.dobRange });
			if (saved.verifiedRange) {
				setVerifiedRange({ ...NO_RANGE, ...saved.verifiedRange });
			}
			if (saved.currentSessionOnly !== undefined) {
				setCurrentSessionOnly(saved.currentSessionOnly);
			}
			if (saved.sort) setSort(saved.sort);
			if (saved.sortDir) setSortDir(saved.sortDir);
			if (saved.clientSearch) setClientSearch(saved.clientSearch);
			if (saved.columns) columns.restore(saved.columns);
		},
		!linked,
	);

	const rows = useMemo(() => data ?? [], [data]);
	const deferredFilters = useDeferredValue(filters);

	// Filters on hidden columns are cleared before matching.
	const shownIds = columns.visible.map((c) => c.id).join(",");
	const effectiveFilters = useMemo(() => {
		const shown = new Set(shownIds.split(","));
		return Object.fromEntries(
			FILTER_KEYS.map((key) => [
				key,
				shown.has(FILTER_COLUMN[key]) ? deferredFilters[key] : [],
			]),
		) as Filters;
	}, [deferredFilters, shownIds]);
	const shown = shownIds.split(",");
	const effectiveRange = shown.includes("date") ? range : NO_RANGE;
	const effectiveDobRange = shown.includes("dob") ? dobRange : NO_RANGE;
	const effectiveVerifiedRange = shown.includes("insuranceVerified")
		? verifiedRange
		: NO_RANGE;

	const deferredSearch = useDeferredValue(clientSearch);
	const searchWords = useMemo(
		() => nameSearchWords(deferredSearch.trim()),
		[deferredSearch],
	);
	const matchesAll = useCallback(
		(row: AppointmentRow, except?: FilterKey) => {
			if (
				rangeActive(effectiveRange) &&
				!inDateRange(
					formatInBusinessTime(row.startTime, "yyyy-MM-dd"),
					effectiveRange,
				)
			) {
				return false;
			}
			if (
				!inDateRange(row.dob, effectiveDobRange) ||
				!inDateRange(row.insuranceVerifiedDate, effectiveVerifiedRange)
			) {
				return false;
			}
			if (
				currentSessionOnly &&
				beforeSession(row.sessionStartedAt, row.startTime)
			) {
				return false;
			}
			return (
				fuzzyNameRowMatches(searchWords, row.clientName) &&
				matchesFilters(row, effectiveFilters, except)
			);
		},
		[
			searchWords,
			effectiveFilters,
			effectiveRange,
			effectiveDobRange,
			effectiveVerifiedRange,
			currentSessionOnly,
		],
	);

	const evaluatorOptions = useMemo(() => {
		const byNpi = new Map<string, string>();
		for (const row of rows)
			byNpi.set(
				String(row.evaluatorNpi),
				evaluatorDisplayName(row.evaluatorName),
			);
		return [...byNpi].map(([value, label]) => ({ value, label }));
	}, [rows]);

	// Staff who entered check-in steps, and staff behind out-of-order steps.
	const { staffOptions, outOfOrderOptions } = useMemo(() => {
		const staff = new Set<string>();
		const offenders = new Set<string>();
		for (const row of rows) {
			for (const name of [row.arrivedByName, row.startedByName, row.leftByName])
				if (name) staff.add(name);
			for (const name of outOfOrderStaff(row)) offenders.add(name);
		}
		const sorted = (names: Set<string>) =>
			[...names].sort((a, b) => a.localeCompare(b));
		return {
			staffOptions: toOptions(sorted(staff)),
			outOfOrderOptions: toOptions(sorted(offenders).map(outOfOrderBy)),
		};
	}, [rows]);

	const setFilter = (key: FilterKey, value: string[]) => {
		setFilters((prev) => ({ ...prev, [key]: value }));
	};

	const handleSort = (key: SortKey) => {
		if (key === sort) {
			setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
			return;
		}
		setSort(key);
		setSortDir(key === "client" || key === "evaluator" ? "asc" : "desc");
	};

	const hasActiveFilters =
		rangeActive(range) ||
		rangeActive(dobRange) ||
		rangeActive(verifiedRange) ||
		!currentSessionOnly ||
		FILTER_KEYS.some((key) => {
			const selected = filters[key];
			const defaults = DEFAULT_FILTERS[key];
			return (
				selected.length !== defaults.length ||
				!defaults.every((value) => selected.includes(value))
			);
		});

	const visibleRows = useMemo(() => {
		const dir = sortDir === "asc" ? 1 : -1;
		return rows
			.filter((row) => matchesAll(row))
			.sort((a, b) => compareRows(a, b, sort) * dir);
	}, [rows, matchesAll, sort, sortDir]);

	const {
		scrollRef,
		items,
		measureElement,
		paddingTop,
		paddingBottom,
		scrollToIndex,
	} = useVirtualRows(visibleRows.length, 49);

	const savedIndex = visibleRows.findIndex(
		(row) => row.id === savedPlace.savedKey,
	);

	const counts = useMemo(
		() =>
			Object.fromEntries(
				FILTER_KEYS.map((key) => [
					key,
					countBy(
						rows
							.filter((row) => matchesAll(row, key))
							.flatMap((row) => FILTER_VALUES[key](row)),
						(value) => value,
					),
				]),
			) as Record<FilterKey, Record<string, number>>,
		[rows, matchesAll],
	);

	if (isError) {
		return (
			<ErrorState
				message="Could not load appointments."
				onRetry={() => refetch()}
			/>
		);
	}

	if (isLoading) {
		return (
			<div className="flex flex-col gap-2">
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-96 w-full" />
			</div>
		);
	}

	const sortProps = { onSort: handleSort, sort, sortDir };

	const filterFor = (
		key: FilterKey,
		columnName: string,
		options: FilterOption[],
	) => (
		<ColumnFilter
			columnName={columnName}
			counts={counts[key]}
			defaultValues={DEFAULT_FILTERS[key]}
			keepOrder
			onFilterChange={(values) => setFilter(key, values)}
			options={options}
			selectedValues={filters[key]}
		/>
	);

	const heads: Record<ColumnId, React.ReactNode> = {
		date: (
			<SortableHead
				{...sortProps}
				filter={
					<DateRangeFilter
						columnName="Date"
						onChange={setRange}
						range={range}
					/>
				}
				key="date"
				label="Date"
				sortKey="date"
			/>
		),
		status: (
			<SortableHead
				{...sortProps}
				filter={filterFor("statuses", "Status", STATUS_OPTIONS)}
				key="status"
				label="Status"
				sortKey="status"
			/>
		),
		client: (
			<SortableHead
				{...sortProps}
				filter={filterFor(
					"clientStatuses",
					"Client Status",
					CLIENT_STATUS_OPTIONS,
				)}
				key="client"
				label="Client"
				sortKey="client"
			/>
		),
		evaluator: (
			<SortableHead
				{...sortProps}
				filter={filterFor("evaluators", "Evaluator", evaluatorOptions)}
				key="evaluator"
				label="Evaluator"
				sortKey="evaluator"
			/>
		),
		type: (
			<SortableHead
				{...sortProps}
				filter={filterFor("types", "Type", TYPE_OPTIONS)}
				key="type"
				label="Type"
				sortKey="type"
			/>
		),
		projected: (
			<SortableHead
				{...sortProps}
				key="projected"
				label="Projected"
				sortKey="projected"
			/>
		),
		logged: (
			<SortableHead
				{...sortProps}
				filter={filterFor("logged", "Logged", [
					...LOGGED_OPTIONS,
					...outOfOrderOptions,
				])}
				key="logged"
				label="Logged"
				sortKey="logged"
			/>
		),
		vsProjected: (
			<SortableHead
				{...sortProps}
				filter={filterFor("vsProjected", "vs Projected", VS_PROJECTED_OPTIONS)}
				key="vsProjected"
				label="vs Projected"
				sortKey="vsProjected"
			/>
		),
		lateStart: (
			<SortableHead
				{...sortProps}
				filter={filterFor("lateStart", "Late Start", LATE_START_OPTIONS)}
				key="lateStart"
				label="Late Start"
				sortKey="lateStart"
			/>
		),
		arrived: (
			<SortableHead
				{...sortProps}
				filter={filterFor("arrived", "Arrived", [
					...RECORDED_OPTIONS,
					...staffOptions,
				])}
				key="arrived"
				label="Arrived"
				sortKey="arrived"
			/>
		),
		started: (
			<SortableHead
				{...sortProps}
				filter={filterFor("started", "Started", [
					...RECORDED_OPTIONS,
					...staffOptions,
				])}
				key="started"
				label="Started"
				sortKey="started"
			/>
		),
		left: (
			<SortableHead
				{...sortProps}
				filter={filterFor("left", "Left", [
					...RECORDED_OPTIONS,
					...staffOptions,
				])}
				key="left"
				label="Left"
				sortKey="left"
			/>
		),
		dob: (
			<SortableHead
				{...sortProps}
				filter={
					<DateRangeFilter
						columnName="DOB"
						onChange={setDobRange}
						range={dobRange}
					/>
				}
				key="dob"
				label="DOB"
				sortKey="dob"
			/>
		),
		insurance: <TableHead key="insurance">Insurance</TableHead>,
		memberId: <TableHead key="memberId">Member ID</TableHead>,
		taLink: <TableHead key="taLink">TA</TableHead>,
		insuranceVerified: (
			<SortableHead
				{...sortProps}
				filter={
					<DateRangeFilter
						columnName="Insurance Verified"
						onChange={setVerifiedRange}
						range={verifiedRange}
					/>
				}
				key="insuranceVerified"
				label="Insurance Verified"
				sortKey="verified"
			/>
		),
	};

	const cells: Record<ColumnId, (row: AppointmentRow) => React.ReactNode> = {
		date: (row) => (
			<TableCell key="date">
				{formatInBusinessTime(row.startTime, "MMM d, yyyy")}
				<div className="text-xs text-muted-foreground">
					{formatInBusinessTime(row.startTime, "h:mm a")}
				</div>
			</TableCell>
		),
		status: (row) => (
			<TableCell className="text-muted-foreground" key="status">
				{row.status}
			</TableCell>
		),
		client: (row) => (
			<TableCell className="truncate" key="client">
				<div className="flex items-center gap-1">
					<PinLineButton
						name={row.clientName}
						onClear={savedPlace.clear}
						onSet={() => savedPlace.set(row.id)}
						saved={row.id === savedPlace.savedKey}
					/>
					<div className="min-w-0 truncate">
						<ClientLink
							active={row.clientActive}
							hash={row.clientHash}
							name={row.clientName}
						/>
					</div>
				</div>
			</TableCell>
		),
		evaluator: (row) => (
			<TableCell className="truncate" key="evaluator">
				{evaluatorDisplayName(row.evaluatorName)}
			</TableCell>
		),
		type: (row) => <TableCell key="type">{formatDiagnosis(row)}</TableCell>,
		projected: (row) => (
			<TableCell className="text-muted-foreground" key="projected">
				{formatMinutes(row.projectedMinutes)}
			</TableCell>
		),
		logged: (row) => (
			<TableCell className="text-muted-foreground" key="logged">
				{isOutOfOrder(row) ? OUT_OF_ORDER : formatMinutes(row.loggedMinutes)}
			</TableCell>
		),
		vsProjected: (row) => (
			<TableCell className="text-muted-foreground" key="vsProjected">
				{formatDifference(overProjected(row), "over", "under", "On projection")}
			</TableCell>
		),
		lateStart: (row) => (
			<TableCell className="text-muted-foreground" key="lateStart">
				{formatDifference(row.lateStartMinutes, "late", "early", "On time")}
			</TableCell>
		),
		arrived: (row) => (
			<TableCell className="text-muted-foreground" key="arrived">
				{formatTime(row.arrivedAt)}
			</TableCell>
		),
		started: (row) => (
			<TableCell className="text-muted-foreground" key="started">
				{formatTime(row.startedAt)}
			</TableCell>
		),
		left: (row) => (
			<TableCell className="text-muted-foreground" key="left">
				{formatTime(row.leftAt)}
			</TableCell>
		),
		dob: (row) => (
			<TableCell className="text-muted-foreground" key="dob">
				<Redact>{formatShortDate(row.dob, "—")}</Redact>
			</TableCell>
		),
		insurance: (row) => (
			<TableCell key="insurance">
				{row.insurances.length === 0
					? "—"
					: row.insurances.map((p, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: static list per row
							<div className="truncate" key={i}>
								{p.company}
							</div>
						))}
			</TableCell>
		),
		memberId: (row) => (
			<TableCell className="text-muted-foreground" key="memberId">
				{row.insurances.length === 0
					? "—"
					: row.insurances.map((p, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: static list per row
							<div className="truncate" key={i}>
								<Redact>{p.memberId ?? "—"}</Redact>
							</div>
						))}
			</TableCell>
		),
		taLink: (row) => (
			<TableCell key="taLink">
				{row.taHash ? (
					<a
						aria-label={`Open  in TherapyAppointment`}
						className="inline-flex text-muted-foreground hover:text-foreground"
						href={`https://api.portal.therapyappointment.com/n/client/${row.taHash}`}
						rel="noreferrer"
						target="_blank"
					>
						<Armchair className="h-4 w-4" />
					</a>
				) : (
					"—"
				)}
			</TableCell>
		),
		insuranceVerified: (row) => (
			<TableCell key="insuranceVerified">
				<Label className="flex items-center gap-2 font-normal">
					<Checkbox
						aria-label={`Insurance verified for ${row.clientName}`}
						checked={row.insuranceVerifiedDate !== null}
						onCheckedChange={(checked) =>
							setInsuranceVerified.mutate({
								appointmentId: row.id,
								verified: checked === true,
							})
						}
					/>
					<span className="text-muted-foreground">
						{formatShortDate(row.insuranceVerifiedDate, "")}
					</span>
				</Label>
			</TableCell>
		),
	};

	const colCount = columns.visible.length;

	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Input
					className="h-9 w-64"
					onChange={(e) => setClientSearch(e.target.value)}
					placeholder="Search client..."
					value={clientSearch}
				/>
				<ColumnsMenu columns={columns} specs={COLUMNS} />
				<CurrentSessionToggle
					checked={currentSessionOnly}
					onChange={setCurrentSessionOnly}
				/>
				{(hasActiveFilters || clientSearch) && (
					<Button
						onClick={() => {
							setFilters(DEFAULT_FILTERS);
							setRange(NO_RANGE);
							setDobRange(NO_RANGE);
							setVerifiedRange(NO_RANGE);
							setCurrentSessionOnly(true);
							setClientSearch("");
						}}
						size="sm"
						variant="ghost"
					>
						<X className="h-4 w-4" />
						Clear filters
					</Button>
				)}
				{savedIndex !== -1 && (
					<Button
						onClick={() => scrollToIndex(savedIndex)}
						size="sm"
						variant="ghost"
					>
						<MapIcon className="h-3.5 w-3.5" />
						Go to saved
					</Button>
				)}
				<p className="ml-auto text-sm text-muted-foreground">
					{visibleRows.length} appointments
				</p>
			</div>

			<OverflowTitles className="rounded-lg border">
				<Table
					className="table-fixed"
					classNameWrapper={VIRTUAL_TABLE_HEIGHT}
					ref={scrollRef}
					// Grows with the column count; the table fills the page and only scrolls
					// sideways when the columns would be squeezed below this.
					style={{ minWidth: colCount * 80 }}
				>
					<FixedCols widths={visibleWidths(columns.visible)} />
					<TableHeader className={VIRTUAL_TABLE_HEADER}>
						<TableRow>{columns.visible.map((c) => heads[c.id])}</TableRow>
					</TableHeader>
					<TableBody>
						{visibleRows.length === 0 ? (
							<TableRow>
								<TableCell colSpan={colCount}>
									<EmptyState
										description={
											hasActiveFilters ? "Try removing a filter." : undefined
										}
										icon={CalendarX}
										title="No appointments found"
									/>
								</TableCell>
							</TableRow>
						) : (
							<>
								<SpacerRow colSpan={colCount} height={paddingTop} />
								{items.map((item) => {
									const row = visibleRows[item.index];
									if (!row) return null;
									return (
										<TableRow
											className={pinnedRowClass(row.id === savedPlace.savedKey)}
											data-index={item.index}
											key={row.id}
											ref={measureElement}
										>
											{columns.visible.map((c) => cells[c.id](row))}
										</TableRow>
									);
								})}
								<SpacerRow colSpan={colCount} height={paddingBottom} />
							</>
						)}
					</TableBody>
				</Table>
			</OverflowTitles>
		</>
	);
}
