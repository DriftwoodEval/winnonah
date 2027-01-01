"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { ChevronDown, ChevronLeft, ChevronRight, Pin, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { usePinnedListNav } from "~/hooks/use-pinned-list";
import { getHexFromColor, isClientColor } from "~/lib/colors";
import type { PinnedListEntry } from "~/lib/pinned-list";

function entryHref(entry: PinnedListEntry): string {
	return `/clients/${entry.hash}${entry.tab ? `?tab=${entry.tab}` : ""}`;
}

function ExpandedRow({
	entry,
	position,
	current,
}: {
	entry: PinnedListEntry;
	position: number;
	current: boolean;
}) {
	const hasSubline = entry.meta.length > 0 || !!entry.danger;

	return (
		<Link
			className={`block px-3 py-1.5 text-foreground no-underline! hover:bg-muted hover:no-underline! ${
				current ? "bg-muted" : ""
			}`}
			href={entryHref(entry)}
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<span className="w-6 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
					{position}
				</span>
				{entry.color && isClientColor(entry.color) && (
					<span
						className="h-2.5 w-2.5 shrink-0 rounded-full"
						style={{ backgroundColor: getHexFromColor(entry.color) }}
					/>
				)}
				<span className={current ? "font-medium" : ""}>
					<ClientHoverCard clientHash={entry.hash}>
						<Redact>{entry.name}</Redact>
					</ClientHoverCard>
				</span>
				{entry.waiting && (
					<Badge className="" size="sm" variant="warning">
						Waiting
					</Badge>
				)}
				{entry.chips.map((chip) => (
					<Badge className="" key={chip} size="sm" variant="destructive">
						{chip}
					</Badge>
				))}
			</div>
			{hasSubline && (
				<div className="pl-8 text-xs text-muted-foreground">
					<Redact>{entry.meta.join(" · ")}</Redact>
					{entry.danger && (
						<span className="text-destructive">
							{entry.meta.length > 0 ? " · " : ""}
							{entry.danger}
						</span>
					)}
				</div>
			)}
		</Link>
	);
}

/**
 * Prev/next bar shown on a client page when the user has pinned a list on the
 * dashboard or Issues page and this client is being walked through it. A client
 * who drops off the list while open keeps Prev and Next, so the walk continues. Click the label to
 * expand the whole list, with the same badges and notes the dashboard shows.
 */
export function PinnedListNav({ clientHash }: { clientHash: string }) {
	const {
		pinned,
		label,
		entries,
		onList,
		index,
		total,
		prev,
		next,
		clearPinned,
		adminFilters,
		setAdminFilter,
		clearAdminFilters,
	} = usePinnedListNav(clientHash);
	const [expanded, setExpanded] = useState(false);

	if (!label) return null;

	const isAdminReview = pinned?.kind === "adminReview";
	const mineOn = adminFilters.includes("mine");
	const waitingOn = adminFilters.includes("waiting");
	const filtered = mineOn || waitingOn;

	return (
		<div className="w-full rounded-md border bg-card text-sm">
			<div className="flex items-center gap-2 px-3 py-1.5">
				<Pin className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
				<button
					className="flex min-w-0 items-center gap-1 font-medium"
					onClick={() => setExpanded((v) => !v)}
					type="button"
				>
					<span className="truncate">{label}</span>
					<ChevronDown
						className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${
							expanded ? "rotate-180" : ""
						}`}
					/>
				</button>
				<span className="ml-auto shrink-0 text-xs text-muted-foreground">
					{onList ? `${index + 1} / ${total}` : `not on list · ${total}`}
				</span>
				<Button
					aria-label="Unpin list"
					className="shrink-0"
					onClick={clearPinned}
					size="icon-sm"
					variant="ghost"
				>
					<X className="h-4 w-4" />
				</Button>
			</div>
			{isAdminReview && (
				<div className="flex items-center gap-2 border-t px-3 py-1.5 text-xs">
					<span className="text-muted-foreground">
						{filtered ? "Filtered:" : "Filter:"}
					</span>
					<button
						className={`rounded-sm px-1.5 py-0.5 ${
							mineOn
								? "bg-primary text-primary-foreground"
								: "bg-muted text-muted-foreground"
						}`}
						onClick={() => setAdminFilter("mine", !mineOn)}
						type="button"
					>
						Mine
					</button>
					<button
						className={`rounded-sm px-1.5 py-0.5 ${
							waitingOn
								? "bg-primary text-primary-foreground"
								: "bg-muted text-muted-foreground"
						}`}
						onClick={() => setAdminFilter("waiting", !waitingOn)}
						type="button"
					>
						Waiting
					</button>
					{filtered && (
						<Button
							className="ml-auto h-auto justify-start p-0 font-normal text-muted-foreground underline max-md:h-auto"
							onClick={clearAdminFilters}
							type="button"
							variant="link"
						>
							Clear
						</Button>
					)}
				</div>
			)}
			{(onList || prev || next) && (
				<div className="flex gap-1 border-t px-2 py-1">
					{prev ? (
						<Button asChild className="flex-1" size="sm" variant="ghost">
							<Link href={entryHref(prev)}>
								<ChevronLeft className="h-4 w-4" />
								Prev
							</Link>
						</Button>
					) : (
						<span className="flex flex-1 items-center justify-center gap-1 py-1.5 text-xs text-muted-foreground">
							<ChevronLeft className="h-4 w-4" />
							Prev
						</span>
					)}
					{next ? (
						<Button asChild className="flex-1" size="sm" variant="ghost">
							<Link href={entryHref(next)}>
								Next
								<ChevronRight className="h-4 w-4" />
							</Link>
						</Button>
					) : (
						<span className="flex flex-1 items-center justify-center gap-1 py-1.5 text-xs text-muted-foreground">
							Next
							<ChevronRight className="h-4 w-4" />
						</span>
					)}
				</div>
			)}
			{expanded && (
				<ol className="max-h-72 divide-y overflow-y-auto border-t">
					{entries.map((entry, i) => (
						<li key={entry.hash}>
							<ExpandedRow
								current={entry.hash === clientHash}
								entry={entry}
								position={i + 1}
							/>
						</li>
					))}
				</ol>
			)}
		</div>
	);
}
