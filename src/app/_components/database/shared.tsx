"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import type { FilterOption } from "@components/shared/ColumnFilter";
import { DateRangeFields } from "@components/shared/DateRangeFields";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@ui/dropdown-menu";
import { Label } from "@ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { Switch } from "@ui/switch";
import { TableHead } from "@ui/table";
import {
	ArrowDown,
	ArrowUp,
	ArrowUpDown,
	Columns3,
	Filter,
	Pin,
	PinOff,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { type DateRange, NO_RANGE, rangeActive } from "~/lib/date-range";
import { cn, dateOnlyToLocalDate } from "~/lib/utils";

export {
	type DateRange,
	inDateRange,
	NO_RANGE,
	rangeActive,
} from "~/lib/date-range";

import { api } from "~/trpc/react";

export type SortDir = "asc" | "desc";

export const CLIENT_STATUS_OPTIONS: FilterOption[] = [
	{ value: "active", label: "Active" },
	{ value: "inactive", label: "Inactive" },
];

/** True unless the client status filter is the default of active clients only. */
export function clientStatusFilterChanged(selected: string[]): boolean {
	return selected.length !== 1 || selected[0] !== "active";
}

export function clientStatusValue(row: { clientActive: boolean }): string {
	return row.clientActive ? "active" : "inactive";
}

export function countBy<T>(
	rows: T[],
	getKey: (row: T) => string,
): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const row of rows) {
		const key = getKey(row);
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

export function SortableHead<K extends string>({
	label,
	sortKey,
	sort,
	sortDir,
	onSort,
	filter,
}: {
	label: string;
	sortKey: K;
	sort: K;
	sortDir: SortDir;
	onSort: (key: K) => void;
	filter?: React.ReactNode;
}) {
	const active = sort === sortKey;
	const SortIcon = active
		? sortDir === "asc"
			? ArrowUp
			: ArrowDown
		: ArrowUpDown;

	return (
		<TableHead>
			<div className="flex items-center gap-1">
				<button
					className={cn(
						"flex items-center gap-1 transition-colors",
						active
							? "font-semibold text-primary"
							: "text-foreground hover:text-primary",
					)}
					onClick={() => onSort(sortKey)}
					type="button"
				>
					{label}
					<SortIcon
						className={cn(
							"h-3.5 w-3.5",
							active ? "text-primary" : "text-muted-foreground",
						)}
					/>
				</button>
				{/* Pulled in so the filter icon reads as part of this header. */}
				{filter && <div className="-ml-1.5 flex items-center">{filter}</div>}
			</div>
		</TableHead>
	);
}

export function ClientLink({
	hash,
	name,
	active,
}: {
	hash: string;
	name: string;
	active: boolean;
}) {
	return (
		<>
			<Link className="font-medium hover:underline" href={`/clients/${hash}`}>
				<ClientHoverCard clientHash={hash}>
					<Redact>{name}</Redact>
				</ClientHoverCard>
			</Link>
			{!active && (
				<span className="ml-2 text-xs text-muted-foreground">Inactive</span>
			)}
		</>
	);
}

/** Max height of a virtualized table's scroll area. The table's own wrapper
 * scrolls, with the header pinned, so only the rows in view are mounted. */
export const VIRTUAL_TABLE_HEIGHT = "max-h-[calc(100dvh-16rem)]";

/** Pinned header for a virtualized table. */
export const VIRTUAL_TABLE_HEADER = "sticky top-0 z-10 bg-background";

/**
 * Windowed rows for a `<Table>`. Attach `scrollRef` to the Table (its wrapper
 * scrolls), render a SpacerRow of `paddingTop` height, then one element per
 * virtual item with `data-index={item.index}` and `ref={measureElement}`, then
 * a SpacerRow of `paddingBottom`. Rows are measured, so they may vary in height.
 */
export function useVirtualRows(count: number, estimateSize: number) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const virtualizer = useVirtualizer({
		count,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => estimateSize,
		overscan: 10,
	});
	const items = virtualizer.getVirtualItems();
	const first = items[0];
	const last = items[items.length - 1];
	return {
		scrollRef,
		items,
		measureElement: virtualizer.measureElement,
		scrollToIndex: (index: number) =>
			virtualizer.scrollToIndex(index, { align: "center" }),
		paddingTop: first?.start ?? 0,
		paddingBottom: last ? virtualizer.getTotalSize() - last.end : 0,
	};
}

/** Empty row standing in for the rows scrolled out of view. */
export function SpacerRow({
	height,
	colSpan,
}: {
	height: number;
	colSpan: number;
}) {
	if (height <= 0) return null;
	return (
		<tr aria-hidden>
			<td colSpan={colSpan} style={{ height, padding: 0 }} />
		</tr>
	);
}

/**
 * Saves a Database table's filters and sorts per user and restores them on the
 * next visit. `snapshot` is the current view state, `restore` applies a saved
 * one (it must tolerate missing or extra keys). Changes are saved after a short
 * pause, and nothing is saved until the saved view has been restored.
 */
export function useSavedView<T extends object>(
	table: "questionnaires" | "externalRecords" | "appointments",
	snapshot: T,
	restore: (saved: Partial<T>) => void,
	// When false the saved view is neither restored nor overwritten, so a view
	// opened from a link leaves the user's own saved filters alone.
	enabled = true,
) {
	const { data } = api.users.getDatabaseViews.useQuery(undefined, {
		refetchOnWindowFocus: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	const utils = api.useUtils();
	const save = api.users.setDatabaseView.useMutation();
	const [restored, setRestored] = useState(false);

	useEffect(() => {
		if (!enabled || restored || !data) return;
		try {
			const saved = JSON.parse(data[table] ?? "null");
			if (saved && typeof saved === "object") restore(saved as Partial<T>);
		} catch {
			// An unreadable saved view is ignored and the defaults stay.
		}
		setRestored(true);
	}, [data, restored, table, restore, enabled]);

	const key = JSON.stringify(snapshot);
	// The view not yet sent to the server. Flushed on unmount so leaving the tab
	// within the pause doesn't lose it.
	const pending = useRef<string | null>(null);
	const saveRef = useRef(save.mutate);
	saveRef.current = save.mutate;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the serialized snapshot
	useEffect(() => {
		if (!restored) return;
		// The query never refetches, so keep its cache current: remounting the tab
		// restores from the cache and must see the latest view, not the first load.
		utils.users.getDatabaseViews.setData(undefined, (prev) => ({
			...prev,
			[table]: key,
		}));
		pending.current = key;
		const timer = setTimeout(() => {
			saveRef.current({ table, view: key });
			pending.current = null;
		}, 500);
		return () => clearTimeout(timer);
	}, [key, restored, table]);

	useEffect(
		() => () => {
			if (pending.current !== null) {
				saveRef.current({ table, view: pending.current });
			}
		},
		[table],
	);
}

/** Fixed column widths (percentages summing to 100) so a virtualized table's
 * columns don't resize as different rows scroll into view. Pass `FIXED_TABLE`
 * as the Table's `className`. The minimum width keeps columns readable on narrow
 * screens: the table's wrapper scrolls sideways instead of squashing them. */
export const FIXED_TABLE = "table-fixed min-w-[1000px]";

export function FixedCols({ widths }: { widths: number[] }) {
	return (
		<colgroup>
			{widths.map((w, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static list that never reorders
				<col key={i} style={{ width: `${w}%` }} />
			))}
		</colgroup>
	);
}

/** Header filter that limits a date column to a from/to range. */
export function DateRangeFilter({
	columnName,
	range,
	onChange,
}: {
	columnName: string;
	range: DateRange;
	onChange: (range: DateRange) => void;
}) {
	const active = rangeActive(range);
	return (
		<Popover modal={false}>
			<PopoverTrigger asChild>
				<div className="relative inline-block pt-1 pr-1">
					<Button
						aria-label={`Filter by ${columnName} range`}
						className={active ? "text-primary" : "text-muted-foreground"}
						size="icon-sm"
						variant="ghost"
					>
						<Filter className="h-3.5 w-3.5" />
					</Button>
					{active && (
						<span className="absolute top-0 right-0 h-2.5 w-2.5 rounded-full bg-primary" />
					)}
				</div>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-80">
				<div className="flex flex-col gap-2">
					<DateRangeFields onChange={onChange} range={range} />
					{active && (
						<Button
							className="text-destructive"
							onClick={() => onChange(NO_RANGE)}
							size="sm"
							variant="ghost"
						>
							Clear range
						</Button>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}

/**
 * True when a row's date is before the client's current session started, the
 * same test the client page uses to grey out old rows. Rows with no date, and
 * clients with no session start, are never old.
 */
export function beforeSession(
	sessionStartedAt: Date | null,
	when: Date | string | null,
): boolean {
	if (!sessionStartedAt || !when) return false;
	const date = typeof when === "string" ? dateOnlyToLocalDate(when) : when;
	return date ? date < sessionStartedAt : false;
}

export function CurrentSessionToggle({
	checked,
	onChange,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<Label className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
			<Switch checked={checked} onCheckedChange={onChange} size="sm" />
			Current session only
		</Label>
	);
}

export interface ColumnSpec<Id extends string> {
	id: Id;
	label: string;
	/** Relative width, scaled so the visible columns fill the table. */
	width: number;
	/** Always shown: no checkbox, but it can still be moved. */
	required?: boolean;
	hiddenByDefault?: boolean;
}

export interface ColumnLayout<Id extends string> {
	order: Id[];
	hidden: Id[];
}

/**
 * Which of a table's columns are shown and in what order, for the Columns menu.
 * `layout` goes in the saved view and `restore` applies one back, so ids that
 * were added or removed since it was saved are handled.
 */
export function useColumnLayout<Id extends string>(
	specs: readonly ColumnSpec<Id>[],
) {
	const [layout, setLayout] = useState<ColumnLayout<Id>>(() => ({
		order: specs.map((s) => s.id),
		hidden: specs.filter((s) => s.hiddenByDefault).map((s) => s.id),
	}));

	const restore = useCallback(
		(saved: Partial<ColumnLayout<Id>>) => {
			const known = specs.map((s) => s.id);
			const savedOrder = (saved.order ?? []).filter((id) => known.includes(id));
			// A column the saved view has never seen (added since) keeps its own default.
			const added = specs.filter((s) => !savedOrder.includes(s.id));
			setLayout({
				order: [...savedOrder, ...added.map((s) => s.id)],
				hidden: [
					...(saved.hidden ?? []).filter((id) => known.includes(id)),
					...added.filter((s) => s.hiddenByDefault).map((s) => s.id),
				],
			});
		},
		[specs],
	);

	const toggle = (id: Id) =>
		setLayout((prev) => ({
			...prev,
			hidden: prev.hidden.includes(id)
				? prev.hidden.filter((h) => h !== id)
				: [...prev.hidden, id],
		}));

	const move = (id: Id, direction: -1 | 1) =>
		setLayout((prev) => {
			const index = prev.order.indexOf(id);
			const target = prev.order[index + direction];
			if (index === -1 || target === undefined) return prev;
			const order = [...prev.order];
			order[index + direction] = id;
			order[index] = target;
			return { ...prev, order };
		});

	const specById = new Map(specs.map((s) => [s.id, s]));
	const visible = layout.order.flatMap((id) => {
		const spec = specById.get(id);
		return spec && (spec.required || !layout.hidden.includes(id)) ? [spec] : [];
	});

	return { layout, restore, toggle, move, visible };
}

/** Column widths as percentages of the visible columns, summing to 100. */
export function visibleWidths<Id extends string>(
	visible: readonly ColumnSpec<Id>[],
): number[] {
	const total = visible.reduce((sum, c) => sum + c.width, 0);
	return visible.map((c) => (c.width / total) * 100);
}

/** Dropdown to show, hide, and reorder a table's columns. */
export function ColumnsMenu<Id extends string>({
	specs,
	columns,
}: {
	specs: readonly ColumnSpec<Id>[];
	columns: ReturnType<typeof useColumnLayout<Id>>;
}) {
	const { layout, toggle, move } = columns;
	const specById = new Map(specs.map((s) => [s.id, s]));
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild>
				<Button size="sm" variant="outline">
					<Columns3 className="h-4 w-4" />
					Columns
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="min-w-56">
				{layout.order.map((id, index) => {
					const spec = specById.get(id);
					if (!spec) return null;
					return (
						<div
							className="flex items-center gap-1.5 rounded-md py-1 pr-1 pl-1.5 text-sm"
							key={id}
						>
							<Checkbox
								checked={spec.required || !layout.hidden.includes(id)}
								disabled={spec.required}
								id={`database-column-${id}`}
								onCheckedChange={() => toggle(id)}
							/>
							<label
								className="flex-1 cursor-pointer select-none"
								htmlFor={`database-column-${id}`}
							>
								{spec.label}
							</label>
							<Button
								disabled={index === 0}
								onClick={() => move(id, -1)}
								size="icon-xs"
								type="button"
								variant="ghost"
							>
								<ArrowUp className="h-3.5 w-3.5" />
								<span className="sr-only">Move {spec.label} up</span>
							</Button>
							<Button
								disabled={index === layout.order.length - 1}
								onClick={() => move(id, 1)}
								size="icon-xs"
								type="button"
								variant="ghost"
							>
								<ArrowDown className="h-3.5 w-3.5" />
								<span className="sr-only">Move {spec.label} down</span>
							</Button>
						</div>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The row a user marked with a line under it, saved per user under `key` in
 * the same saved places the issues list uses. `rowKey` identifies a row (a
 * client hash or a record id), stored in the place's `hash` field.
 */
export function useSavedPlace(key: string) {
	const utils = api.useUtils();
	const { data } = api.users.getSavedPlaces.useQuery();
	const onSuccess = () => utils.users.getSavedPlaces.invalidate();
	const update = api.users.updateSavedPlaces.useMutation({ onSuccess });
	const remove = api.users.deleteSavedPlace.useMutation({ onSuccess });
	return {
		savedKey: data?.[key]?.hash,
		set: (rowKey: string) => update.mutate({ key, hash: rowKey }),
		clear: () => remove.mutate({ key }),
	};
}

/** Classes for a table row: shows its pin button on hover, and the line when saved. */
export function pinnedRowClass(saved: boolean): string {
	return cn("group/row", saved && "border-b-4 border-b-secondary");
}

/** Pin or unpin the line under a row. Hidden until the row is hovered or focused. */
export function PinLineButton({
	name,
	saved,
	onSet,
	onClear,
}: {
	name: string;
	saved: boolean;
	onSet: () => void;
	onClear: () => void;
}) {
	return (
		<Button
			aria-label={
				saved ? `Remove the line under ${name}` : `Put a line under ${name}`
			}
			className={cn(
				"shrink-0 text-muted-foreground transition-opacity focus-visible:opacity-100",
				saved
					? "opacity-100"
					: "opacity-0 group-hover/row:opacity-100 [@media(hover:none)]:opacity-40",
			)}
			onClick={saved ? onClear : onSet}
			size="icon-xs"
			type="button"
			variant="ghost"
		>
			{saved ? (
				<PinOff className="h-3.5 w-3.5" />
			) : (
				<Pin className="h-3.5 w-3.5" />
			)}
		</Button>
	);
}

/**
 * Wrap a table so hovering text that is cut off (truncated or line-clamped)
 * shows its full text as a tooltip. The scroll container itself is skipped by
 * only looking at elements that clip their own overflow.
 */
export function OverflowTitles({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only sets a hover title
		// biome-ignore lint/a11y/useKeyWithMouseEvents: the title is a hover-only extra
		<div
			className={className}
			onMouseOver={(e) => {
				for (
					let el = e.target as HTMLElement | null;
					el && el !== e.currentTarget;
					el = el.parentElement
				) {
					const cutOff =
						el.scrollWidth > el.clientWidth ||
						el.scrollHeight > el.clientHeight;
					if (cutOff && getComputedStyle(el).overflowX === "hidden") {
						el.title = el.textContent ?? "";
						return;
					}
				}
			}}
		>
			{children}
		</div>
	);
}
