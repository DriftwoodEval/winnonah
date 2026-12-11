"use client";

import {
	ColumnFilter,
	type FilterOption,
} from "@components/shared/ColumnFilter";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import type { inferRouterOutputs } from "@trpc/server";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Skeleton } from "@ui/skeleton";
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@ui/table";
import { FolderOpen, MapIcon, X } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import {
	RECORDS_STATUSES,
	type RecordsStatus,
} from "~/lib/records/records-status";
import {
	compareDateOnly,
	formatInBusinessTime,
	formatShortDate,
	formatShortInstantDate,
} from "~/lib/utils";
import type { AppRouter } from "~/server/api/root";
import { api } from "~/trpc/react";
import {
	CLIENT_STATUS_OPTIONS,
	ClientLink,
	type ColumnSpec,
	ColumnsMenu,
	clientStatusFilterChanged,
	clientStatusValue,
	countBy,
	type DateRange,
	DateRangeFilter,
	FIXED_TABLE,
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

type RecordsRow =
	inferRouterOutputs<AppRouter>["externalRecords"]["listAll"][number];

const STATUS_COLOR_CLASSES: Record<RecordsStatus, string> = {
	"Not requested": "text-error",
	Queued: "",
	"On hold": "",
	Requested: "",
	"Requested again": "text-warning",
	Reviewed: "text-success",
	"Not needed": "text-muted-foreground",
};

const STATUS_OPTIONS: FilterOption[] = RECORDS_STATUSES.map((status) => ({
	value: status,
	label: status,
}));

type SortKey =
	| "client"
	| "status"
	| "lastRequested"
	| "requests"
	| "holdUntil"
	| "notesUpdated";

interface Filters {
	search: string;
	statuses: string[];
	clientStatuses: string[];
	lastRequested: DateRange;
	holdUntil: DateRange;
	notesUpdated: DateRange;
}

type RangeKey = "lastRequested" | "holdUntil" | "notesUpdated";

const COLUMNS = [
	{ id: "client", label: "Client", width: 18, required: true },
	{ id: "status", label: "Status", width: 34 },
	{ id: "lastRequested", label: "Last Requested", width: 14 },
	{ id: "requests", label: "Requests Sent", width: 10 },
	{ id: "holdUntil", label: "Hold Until", width: 12 },
	{ id: "notesUpdated", label: "Notes Updated", width: 12 },
] as const satisfies readonly ColumnSpec<string>[];

type ColumnId = (typeof COLUMNS)[number]["id"];

const EMPTY_FILTERS: Filters = {
	search: "",
	statuses: [],
	clientStatuses: [],
	lastRequested: NO_RANGE,
	holdUntil: NO_RANGE,
	notesUpdated: NO_RANGE,
};

// Active clients, and every records status except Not needed, until the viewer
// changes those filters.
const DEFAULT_STATUSES = RECORDS_STATUSES.filter((s) => s !== "Not needed");
const DEFAULT_FILTERS: Filters = {
	...EMPTY_FILTERS,
	statuses: DEFAULT_STATUSES,
	clientStatuses: ["active"],
};

// Each filter is skipped when `except` names it, so a facet's own counts
// reflect every other active filter but not its own selection.
function matchesFilters(
	row: RecordsRow,
	filters: Filters,
	except?: keyof Filters,
): boolean {
	if (
		except !== "search" &&
		!fuzzyNameRowMatches(nameSearchWords(filters.search.trim()), row.clientName)
	) {
		return false;
	}

	if (except !== "statuses") {
		if (filters.statuses.length > 0 && !filters.statuses.includes(row.status)) {
			return false;
		}
	}

	if (
		except !== "clientStatuses" &&
		filters.clientStatuses.length > 0 &&
		!filters.clientStatuses.includes(clientStatusValue(row))
	) {
		return false;
	}

	return (
		inDateRange(row.latestRequestedDate, filters.lastRequested) &&
		inDateRange(row.holdUntil, filters.holdUntil) &&
		inDateRange(
			row.notesUpdatedAt &&
				formatInBusinessTime(row.notesUpdatedAt, "yyyy-MM-dd"),
			filters.notesUpdated,
		)
	);
}

// The filter a column owns. A hidden column's filter is ignored, like the
// directory, so nothing is filtered by a column the viewer can't see.
const COLUMN_FILTERS: Partial<Record<ColumnId, (keyof Filters)[]>> = {
	status: ["statuses"],
	lastRequested: ["lastRequested"],
	holdUntil: ["holdUntil"],
	notesUpdated: ["notesUpdated"],
};

function compareRows(a: RecordsRow, b: RecordsRow, sort: SortKey): number {
	switch (sort) {
		case "client":
			return a.clientName.localeCompare(b.clientName);
		case "status":
			return (
				RECORDS_STATUSES.indexOf(a.status) - RECORDS_STATUSES.indexOf(b.status)
			);
		case "lastRequested":
			return compareDateOnly(a.latestRequestedDate, b.latestRequestedDate);
		case "requests":
			return a.requestCount - b.requestCount;
		case "holdUntil":
			return compareDateOnly(a.holdUntil, b.holdUntil);
		case "notesUpdated":
			return (
				(a.notesUpdatedAt?.getTime() ?? 0) - (b.notesUpdatedAt?.getTime() ?? 0)
			);
	}
}

export function ExternalRecordsDataView() {
	const { data, isLoading, isError, refetch } =
		api.externalRecords.listAll.useQuery();

	const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
	const [sort, setSort] = useState<SortKey>("status");
	const [sortDir, setSortDir] = useState<SortDir>("asc");
	const columns = useColumnLayout(COLUMNS);
	const savedPlace = useSavedPlace("database-externalRecords");

	useSavedView(
		"externalRecords",
		{ filters, sort, sortDir, columns: columns.layout },
		(saved) => {
			if (saved.filters) setFilters({ ...DEFAULT_FILTERS, ...saved.filters });
			if (saved.sort) setSort(saved.sort);
			if (saved.sortDir) setSortDir(saved.sortDir);
			if (saved.columns) columns.restore(saved.columns);
		},
	);

	const rows = useMemo(() => data ?? [], [data]);

	// The list and counts follow the deferred filters, so typing in the search
	// box stays responsive while the table catches up.
	const deferredFilters = useDeferredValue(filters);

	// Filters on hidden columns are cleared before matching.
	const shownIds = columns.visible.map((c) => c.id).join(",");
	const effectiveFilters = useMemo(() => {
		const shown = new Set(shownIds.split(","));
		const effective = { ...deferredFilters };
		for (const [column, keys] of Object.entries(COLUMN_FILTERS)) {
			if (shown.has(column)) continue;
			for (const key of keys ?? []) {
				Object.assign(effective, { [key]: EMPTY_FILTERS[key] });
			}
		}
		return effective;
	}, [deferredFilters, shownIds]);

	const setFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
		setFilters((prev) => ({ ...prev, [key]: value }));
	};

	const handleSort = (key: SortKey) => {
		if (key === sort) {
			setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
			return;
		}
		setSort(key);
		const startsNewestFirst =
			key === "lastRequested" || key === "notesUpdated" || key === "requests";
		setSortDir(startsNewestFirst ? "desc" : "asc");
	};

	const hasActiveFilters =
		filters.search !== "" ||
		filters.statuses.length !== DEFAULT_STATUSES.length ||
		!DEFAULT_STATUSES.every((s) => filters.statuses.includes(s)) ||
		clientStatusFilterChanged(filters.clientStatuses) ||
		rangeActive(filters.lastRequested) ||
		rangeActive(filters.holdUntil) ||
		rangeActive(filters.notesUpdated);

	const visibleRows = useMemo(() => {
		const dir = sortDir === "asc" ? 1 : -1;
		return rows
			.filter((row) => matchesFilters(row, effectiveFilters))
			.sort((a, b) => compareRows(a, b, sort) * dir);
	}, [rows, effectiveFilters, sort, sortDir]);

	// Only the rows in view are mounted; the rest are spacer rows.
	const {
		scrollRef,
		items,
		measureElement,
		paddingTop,
		paddingBottom,
		scrollToIndex,
	} = useVirtualRows(visibleRows.length, 49);

	const savedIndex = visibleRows.findIndex(
		(row) => row.clientHash === savedPlace.savedKey,
	);

	const statusCounts = useMemo(
		() =>
			countBy(
				rows.filter((row) => matchesFilters(row, effectiveFilters, "statuses")),
				(row) => row.status,
			),
		[rows, effectiveFilters],
	);
	const clientStatusCounts = useMemo(
		() =>
			countBy(
				rows.filter((row) =>
					matchesFilters(row, effectiveFilters, "clientStatuses"),
				),
				clientStatusValue,
			),
		[rows, effectiveFilters],
	);

	if (isError) {
		return (
			<ErrorState
				message="Could not load external records."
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
	const rangeFilter = (key: RangeKey, columnName: string) => (
		<DateRangeFilter
			columnName={columnName}
			onChange={(range) => setFilter(key, range)}
			range={filters[key]}
		/>
	);

	const heads: Record<ColumnId, React.ReactNode> = {
		client: (
			<SortableHead
				{...sortProps}
				filter={
					<ColumnFilter
						columnName="Client Status"
						counts={clientStatusCounts}
						defaultValues={DEFAULT_FILTERS.clientStatuses}
						onFilterChange={(values) => setFilter("clientStatuses", values)}
						options={CLIENT_STATUS_OPTIONS}
						selectedValues={filters.clientStatuses}
					/>
				}
				key="client"
				label="Client"
				sortKey="client"
			/>
		),
		status: (
			<SortableHead
				{...sortProps}
				filter={
					<ColumnFilter
						columnName="Status"
						counts={statusCounts}
						defaultValues={DEFAULT_FILTERS.statuses}
						onFilterChange={(values) => setFilter("statuses", values)}
						options={STATUS_OPTIONS}
						selectedValues={filters.statuses}
					/>
				}
				key="status"
				label="Status"
				sortKey="status"
			/>
		),
		lastRequested: (
			<SortableHead
				{...sortProps}
				filter={rangeFilter("lastRequested", "Last Requested")}
				key="lastRequested"
				label="Last Requested"
				sortKey="lastRequested"
			/>
		),
		requests: (
			<SortableHead
				{...sortProps}
				key="requests"
				label="Requests Sent"
				sortKey="requests"
			/>
		),
		holdUntil: (
			<SortableHead
				{...sortProps}
				filter={rangeFilter("holdUntil", "Hold Until")}
				key="holdUntil"
				label="Hold Until"
				sortKey="holdUntil"
			/>
		),
		notesUpdated: (
			<SortableHead
				{...sortProps}
				filter={rangeFilter("notesUpdated", "Notes Updated")}
				key="notesUpdated"
				label="Notes Updated"
				sortKey="notesUpdated"
			/>
		),
	};

	const cells: Record<ColumnId, (row: RecordsRow) => React.ReactNode> = {
		client: (row) => (
			<TableCell key="client">
				<div className="flex items-center gap-1">
					<PinLineButton
						name={row.clientName}
						onClear={savedPlace.clear}
						onSet={() => savedPlace.set(row.clientHash)}
						saved={row.clientHash === savedPlace.savedKey}
					/>
					<div className="min-w-0">
						<ClientLink
							active={row.clientActive}
							hash={row.clientHash}
							name={row.clientName}
						/>
					</div>
				</div>
			</TableCell>
		),
		status: (row) => (
			<TableCell className={STATUS_COLOR_CLASSES[row.status]} key="status">
				{row.status}
				{row.blockers.length > 0 && (
					<div className="mt-1 flex flex-col items-start gap-1">
						{row.blockers.map((reason) => (
							<Badge
								className="h-auto rounded-md py-1 whitespace-normal"
								key={reason}
								variant="warning"
							>
								{reason}
							</Badge>
						))}
					</div>
				)}
			</TableCell>
		),
		lastRequested: (row) => (
			<TableCell className="text-muted-foreground" key="lastRequested">
				{formatShortDate(row.latestRequestedDate, "—")}
			</TableCell>
		),
		requests: (row) => (
			<TableCell className="text-muted-foreground" key="requests">
				{row.requestCount}
			</TableCell>
		),
		holdUntil: (row) => (
			<TableCell className="text-muted-foreground" key="holdUntil">
				{formatShortDate(row.holdUntil, "—")}
			</TableCell>
		),
		notesUpdated: (row) => (
			<TableCell className="text-muted-foreground" key="notesUpdated">
				{row.notesUpdatedAt ? formatShortInstantDate(row.notesUpdatedAt) : "—"}
			</TableCell>
		),
	};

	const colCount = columns.visible.length;

	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Input
					className="w-64"
					onChange={(e) => setFilter("search", e.target.value)}
					placeholder="Search clients..."
					value={filters.search}
				/>
				<ColumnsMenu columns={columns} specs={COLUMNS} />
				{hasActiveFilters && (
					<Button
						onClick={() => setFilters(DEFAULT_FILTERS)}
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
					{visibleRows.length} clients
				</p>
			</div>

			<OverflowTitles className="rounded-lg border">
				<Table
					className={FIXED_TABLE}
					classNameWrapper={VIRTUAL_TABLE_HEIGHT}
					ref={scrollRef}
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
										icon={FolderOpen}
										title="No external records found"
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
											className={pinnedRowClass(
												row.clientHash === savedPlace.savedKey,
											)}
											data-index={item.index}
											key={row.clientId}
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
