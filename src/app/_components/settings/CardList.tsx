"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import { Skeleton } from "@ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@ui/toggle-group";
import { type ReactNode, useRef } from "react";

/** Buttons that narrow a list to some categories. None picked shows all. */
export function CategoryFilter<T extends string>({
	label,
	categories,
	items,
	value,
	onChange,
}: {
	label: string;
	categories: readonly { id: T; label: string }[];
	/** Every item on screen before this filter, for the counts. */
	items: { category: T }[];
	value: T[];
	onChange: (value: T[]) => void;
}) {
	return (
		<ToggleGroup
			aria-label={label}
			className="flex-wrap"
			onValueChange={(next) => onChange(next as T[])}
			type="multiple"
			value={value}
			variant="outline"
		>
			{categories.map((category) => (
				<ToggleGroupItem key={category.id} value={category.id}>
					{category.label}
					<span className="text-muted-foreground tabular-nums">
						{items.filter((item) => item.category === category.id).length}
					</span>
				</ToggleGroupItem>
			))}
		</ToggleGroup>
	);
}

type Card = { key: string; heading: ReactNode; body: ReactNode };

/** A scrolling list of cards, each a heading and the items under it. */
export function CardList({ cards }: { cards: Card[] }) {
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
								{card.body}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

const SKELETON_ROWS = ["a", "b", "c", "d"];

export function CardSkeletons() {
	return (
		<div className="space-y-3">
			{SKELETON_ROWS.map((key) => (
				<Skeleton className="h-28 w-full rounded-lg" key={key} />
			))}
		</div>
	);
}
