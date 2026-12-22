"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { DatePicker } from "@ui/date-picker";
import { Input } from "@ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { Skeleton } from "@ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@ui/toggle-group";
import { ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import {
	type ComponentProps,
	useDeferredValue,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import {
	IMPORT_CHANGE_CATEGORIES,
	type ImportChange,
	type ImportChangeCategory,
	type ImportChangeKind,
	type ImportFieldChange,
} from "~/lib/import-changes";
import {
	dateOnlyToLocalDate,
	formatDateOnlyMedium,
	formatInBusinessTime,
	localDateToDateOnly,
} from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";

type ClientChanges =
	RouterOutputs["importChanges"]["getDay"]["clients"][number];

const SKELETON_ROWS = ["a", "b", "c", "d"];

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
				<Badge variant={badge.variant}>{badge.label}</Badge>
				<span className="font-medium">
					{change.category === "contact" ? (
						<>
							Contact: <Redact>{change.title}</Redact>
						</>
					) : (
						change.title
					)}
				</span>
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

function ClientCard({
	client,
	runTimes,
}: {
	client: ClientChanges;
	/** Import time by run id, shown on each change when several imports are listed together. */
	runTimes: Map<number, string> | null;
}) {
	return (
		<div className="space-y-3 rounded-lg border bg-card p-4 text-sm">
			<div className="text-base font-semibold">
				{client.hash ? (
					<Link className="hover:underline" href={`/clients/${client.hash}`}>
						<ClientHoverCard clientHash={client.hash}>
							<Redact>{client.fullName}</Redact>
						</ClientHoverCard>
					</Link>
				) : (
					client.fullName
				)}
			</div>
			{client.changes.map((change) => (
				<ChangeItem
					change={change}
					key={`${change.runId}-${change.key}`}
					time={runTimes?.get(change.runId)}
				/>
			))}
		</div>
	);
}

function ClientChangesList({
	clients,
	runTimes,
}: {
	clients: ClientChanges[];
	runTimes: Map<number, string> | null;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const virtualizer = useVirtualizer({
		count: clients.length,
		getScrollElement: () => scrollRef.current,
		getItemKey: (index) => clients[index]?.clientId ?? index,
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
					const client = clients[item.index];
					if (!client) return null;
					return (
						<div
							className="absolute top-0 left-0 w-full pb-3"
							data-index={item.index}
							key={item.key}
							ref={virtualizer.measureElement}
							style={{ transform: `translateY(${item.start}px)` }}
						>
							<ClientCard client={client} runTimes={runTimes} />
						</div>
					);
				})}
			</div>
		</div>
	);
}

export default function ImportChangesView() {
	// Undefined shows the day of the latest import.
	const [selectedDate, setSelectedDate] = useState<string | undefined>();
	// "latest" is the last import of the day, "all" is every import of the day.
	const [selectedRun, setSelectedRun] = useState<number | "latest" | "all">(
		"latest",
	);
	const [categories, setCategories] = useState<ImportChangeCategory[]>([]);
	const [search, setSearch] = useState("");
	const deferredSearch = useDeferredValue(search);

	const { data, isPending, isError, refetch } =
		api.importChanges.getDay.useQuery({ date: selectedDate });

	const date = selectedDate ?? data?.date;
	const runs = data?.runs ?? [];
	// Null shows every import of the day together.
	const runId =
		selectedRun === "latest" || runs.length === 1
			? (runs.at(-1)?.id ?? null)
			: selectedRun === "all"
				? null
				: selectedRun;

	// The imports either side of the one on screen, which can be on another day.
	const runIndex = runs.findIndex((run) => run.id === runId);
	const olderRun = runs[runIndex - 1] ?? data?.previousRun;
	const newerRun =
		(runIndex >= 0 ? runs[runIndex + 1] : undefined) ?? data?.nextRun;

	const goToRun = (run: { id: number; date?: string } | null | undefined) => {
		if (!run) return;
		setSelectedDate(run.date ?? date);
		setSelectedRun(run.id);
	};

	// Clients matching the run and name filters, before the category filter, so
	// the category counts stay visible when one is picked.
	const matchingClients = useMemo(() => {
		const words = nameSearchWords(deferredSearch.trim());
		return (data?.clients ?? [])
			.filter((client) => fuzzyNameRowMatches(words, client.fullName))
			.map((client) => ({
				...client,
				changes: client.changes.filter(
					(change) => runId === null || change.runId === runId,
				),
			}));
	}, [data, deferredSearch, runId]);

	const countFor = (category: ImportChangeCategory) =>
		matchingClients.reduce(
			(count, client) =>
				count + client.changes.filter((c) => c.category === category).length,
			0,
		);

	const visibleClients = useMemo(
		() =>
			matchingClients
				.map((client) => ({
					...client,
					changes: client.changes.filter(
						(change) =>
							categories.length === 0 || categories.includes(change.category),
					),
				}))
				.filter((client) => client.changes.length > 0),
		[matchingClients, categories],
	);

	const runTime = (run: (typeof runs)[number]) =>
		formatInBusinessTime(run.startedAt, "h:mm a");
	const runTimes =
		runId === null ? new Map(runs.map((run) => [run.id, runTime(run)])) : null;
	const failedRuns = runs.filter(
		(run) => run.status === "failed" && (runId === null || run.id === runId),
	);

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center gap-2">
				<div className="flex w-full items-center gap-1 sm:w-auto">
					<Button
						aria-label="Previous import"
						disabled={!olderRun}
						onClick={() => goToRun(olderRun)}
						size="icon"
						variant="outline"
					>
						<ChevronLeft />
					</Button>
					<DatePicker
						date={dateOnlyToLocalDate(date)}
						id="import-changes-date"
						setDate={(next) => {
							setSelectedDate(localDateToDateOnly(next));
							setSelectedRun("all");
						}}
						size="default"
						triggerClassName="w-full max-w-none sm:w-[160px]"
					/>
					<Button
						aria-label="Next import"
						disabled={!newerRun}
						onClick={() => goToRun(newerRun)}
						size="icon"
						variant="outline"
					>
						<ChevronRight />
					</Button>
				</div>
				{runs.length > 0 && (
					<Select
						onValueChange={(value) =>
							setSelectedRun(value === "all" ? "all" : Number(value))
						}
						value={runId === null ? "all" : String(runId)}
					>
						<SelectTrigger className="w-full sm:w-[180px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper">
							{runs.length > 1 && (
								<SelectItem value="all">All {runs.length} imports</SelectItem>
							)}
							{runs.map((run) => (
								<SelectItem key={run.id} value={String(run.id)}>
									{runTime(run)} import
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				)}
				<Input
					aria-label="Search by client name"
					className="w-full sm:w-[240px]"
					onChange={(e) => setSearch(e.target.value)}
					placeholder="Search by client name..."
					value={search}
				/>
			</div>

			<ToggleGroup
				aria-label="Show only these kinds of change"
				className="flex-wrap"
				onValueChange={(value: ImportChangeCategory[]) => setCategories(value)}
				type="multiple"
				value={categories}
				variant="outline"
			>
				{IMPORT_CHANGE_CATEGORIES.map(({ id, label }) => (
					<ToggleGroupItem key={id} value={id}>
						{label}
						<span className="text-muted-foreground tabular-nums">
							{countFor(id)}
						</span>
					</ToggleGroupItem>
				))}
			</ToggleGroup>

			{failedRuns.length > 0 && (
				<p className="text-sm text-warning">
					The {failedRuns.map(runTime).join(", ")} import did not finish, so
					some changes may be missing until the next one.
				</p>
			)}

			{isPending ? (
				<div className="space-y-3">
					{SKELETON_ROWS.map((key) => (
						<Skeleton className="h-28 w-full rounded-lg" key={key} />
					))}
				</div>
			) : isError ? (
				<ErrorState onRetry={refetch} />
			) : runs.length === 0 ? (
				<EmptyState title={`No imports ran on ${formatDateOnlyMedium(date)}`} />
			) : visibleClients.length === 0 ? (
				<EmptyState
					title={
						matchingClients.every((client) => client.changes.length === 0) &&
						search === ""
							? "Nothing changed in this import"
							: "No changes match these filters"
					}
				/>
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						{visibleClients.length}{" "}
						{visibleClients.length === 1 ? "client" : "clients"} with changes
					</p>
					<ClientChangesList clients={visibleClients} runTimes={runTimes} />
				</>
			)}
		</div>
	);
}
