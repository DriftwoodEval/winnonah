"use client";

import { Redact } from "@components/redaction/Redact";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Badge } from "@ui/badge";
import { Skeleton } from "@ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@ui/toggle-group";
import { type ComponentProps, type ReactNode, useRef } from "react";
import {
	IMPORT_CHANGE_CATEGORIES,
	type ImportChange,
	type ImportChangeCategory,
	type ImportChangeKind,
	type ImportFieldChange,
} from "~/lib/import-changes";

const KIND_BADGES: Record<
	ImportChangeKind,
	{ label: string; variant: ComponentProps<typeof Badge>["variant"] }
> = {
	added: { label: "Added", variant: "success" },
	removed: { label: "Removed", variant: "destructive" },
	updated: { label: "Changed", variant: "info" },
	moved: { label: "Moved", variant: "warning" },
	cancelled: { label: "Cancelled", variant: "destructive" },
	restored: { label: "Restored", variant: "success" },
};

function FieldValue({
	kind,
	field,
}: {
	kind: ImportChangeKind;
	field: ImportFieldChange;
}) {
	// Something added or removed as a whole has one value per field, not a before and after.
	if (kind === "added" || kind === "removed") {
		return <Redact>{field.to ?? field.from ?? ""}</Redact>;
	}
	return (
		<span className="flex flex-wrap items-baseline gap-x-2">
			<span className="text-muted-foreground line-through">
				{field.from === null ? "None" : <Redact>{field.from}</Redact>}
			</span>
			<span aria-hidden className="text-muted-foreground">
				→
			</span>
			{field.to === null ? (
				<span className="text-muted-foreground">None</span>
			) : (
				<Redact>{field.to}</Redact>
			)}
		</span>
	);
}

function ChangeItem({ change, time }: { change: ImportChange; time?: string }) {
	const badge = KIND_BADGES[change.kind];
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant={badge.variant}>
					{badge.label}
					{change.category === "ta" && " in TA"}
				</Badge>
				<span className="font-medium">
					{change.category === "contact" ? (
						<>
							Contact: <Redact>{change.title}</Redact>
						</>
					) : (
						change.title
					)}
				</span>
				{change.note && (
					<span className="text-xs text-muted-foreground">{change.note}</span>
				)}
				{time && <span className="text-xs text-muted-foreground">{time}</span>}
			</div>
			{change.fields.length > 0 && (
				<dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[11rem_1fr]">
					{change.fields.map((field) => (
						<div className="contents" key={field.label}>
							<dt className="text-muted-foreground">{field.label}</dt>
							<dd className="mb-1 min-w-0 break-words whitespace-pre-wrap sm:mb-0">
								<FieldValue field={field} kind={change.kind} />
							</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

/** Buttons that narrow the list to some kinds of change. None picked shows all. */
export function CategoryFilter({
	changes,
	value,
	onChange,
}: {
	/** Every change on screen before this filter, for the counts. */
	changes: ImportChange[];
	value: ImportChangeCategory[];
	onChange: (value: ImportChangeCategory[]) => void;
}) {
	return (
		<ToggleGroup
			aria-label="Show only these kinds of change"
			className="flex-wrap"
			onValueChange={onChange}
			type="multiple"
			value={value}
			variant="outline"
		>
			{IMPORT_CHANGE_CATEGORIES.map(({ id, label }) => (
				<ToggleGroupItem key={id} value={id}>
					{label}
					<span className="text-muted-foreground tabular-nums">
						{changes.filter((change) => change.category === id).length}
					</span>
				</ToggleGroupItem>
			))}
		</ToggleGroup>
	);
}

/** Drops changes outside the picked categories, then items left with none. */
export function filterByCategory<T extends { changes: ImportChange[] }>(
	items: T[],
	categories: ImportChangeCategory[],
): T[] {
	if (categories.length === 0) {
		return items.filter((item) => item.changes.length > 0);
	}
	return items
		.map((item) => ({
			...item,
			changes: item.changes.filter((c) => categories.includes(c.category)),
		}))
		.filter((item) => item.changes.length > 0);
}

export type ChangeCard = {
	key: string;
	heading: ReactNode;
	changes: (ImportChange & { time?: string })[];
};

/** A scrolling list of cards, each a heading and the changes under it. */
export function ChangeCardList({ cards }: { cards: ChangeCard[] }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const virtualizer = useVirtualizer({
		count: cards.length,
		getScrollElement: () => scrollRef.current,
		getItemKey: (index) => cards[index]?.key ?? index,
		estimateSize: () => 140,
		overscan: 5,
	});

	return (
		<div
			className="h-[calc(100dvh-20rem)] min-h-96 overflow-y-auto"
			ref={scrollRef}
		>
			<div className="relative" style={{ height: virtualizer.getTotalSize() }}>
				{virtualizer.getVirtualItems().map((item) => {
					const card = cards[item.index];
					if (!card) return null;
					return (
						<div
							className="absolute top-0 left-0 w-full pb-3"
							data-index={item.index}
							key={item.key}
							ref={virtualizer.measureElement}
							style={{ transform: `translateY(${item.start}px)` }}
						>
							<div className="space-y-3 rounded-lg border bg-card p-4 text-sm">
								<div className="flex flex-wrap items-center justify-between gap-2 text-base font-semibold">
									{card.heading}
								</div>
								{card.changes.map((change) => (
									<ChangeItem
										change={change}
										key={`${change.time}-${change.key}`}
										time={change.time}
									/>
								))}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

const SKELETON_ROWS = ["a", "b", "c", "d"];

export function ChangeCardSkeletons() {
	return (
		<div className="space-y-3">
			{SKELETON_ROWS.map((key) => (
				<Skeleton className="h-28 w-full rounded-lg" key={key} />
			))}
		</div>
	);
}
