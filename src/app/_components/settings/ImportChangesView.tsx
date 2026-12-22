"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { ClientSearchAndAdd } from "@components/clients/ClientSearchAndAdd";
import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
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
import { ChevronLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useDeferredValue, useMemo, useState } from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import type { ImportChangeCategory } from "~/lib/import-changes";
import {
	dateOnlyToLocalDate,
	formatDateOnlyMedium,
	formatInBusinessTime,
	localDateToDateOnly,
} from "~/lib/utils";
import { api } from "~/trpc/react";
import { CardSkeletons } from "./CardList";
import { ClientImportHistory } from "./ClientImportHistory";
import {
	ChangeCardList,
	ChangeCategoryFilter,
	filterByCategory,
} from "./ImportChangeCards";

type ImportSelection = {
	/** Undefined shows the day of the latest import. */
	date: string | undefined;
	/** "latest" is the last import of the day, "all" is every import of the day. */
	run: number | "latest" | "all";
};
type PickedClient = { id: number; fullName: string };

export default function ImportChangesView() {
	const [selection, setSelection] = useState<ImportSelection>({
		date: undefined,
		run: "latest",
	});
	const [client, setClient] = useState<PickedClient | null>(null);

	if (client) {
		return (
			<ClientImportHistory
				client={client}
				onBack={() => setClient(null)}
				onOpenImport={(date, run) => {
					setSelection({ date, run });
					setClient(null);
				}}
			/>
		);
	}
	return (
		<ImportBrowser
			onPickClient={setClient}
			onSelect={setSelection}
			selection={selection}
		/>
	);
}

/** One import, or one day of them, with a card per client. */
function ImportBrowser({
	selection,
	onSelect,
	onPickClient,
}: {
	selection: ImportSelection;
	onSelect: (selection: ImportSelection) => void;
	onPickClient: (client: PickedClient) => void;
}) {
	const { date: selectedDate, run: selectedRun } = selection;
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
		onSelect({ date: run.date ?? date, run: run.id });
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

	const visibleClients = useMemo(
		() => filterByCategory(matchingClients, categories),
		[matchingClients, categories],
	);

	const runTime = (run: (typeof runs)[number]) =>
		formatInBusinessTime(run.startedAt, "h:mm a");
	const runTimes =
		runId === null ? new Map(runs.map((run) => [run.id, runTime(run)])) : null;
	const cards = visibleClients.map((client) => ({
		key: String(client.clientId),
		heading: (
			<>
				{client.hash ? (
					<Link className="hover:underline" href={`/clients/${client.hash}`}>
						<ClientHoverCard clientHash={client.hash}>
							<Redact>{client.fullName}</Redact>
						</ClientHoverCard>
					</Link>
				) : (
					client.fullName
				)}
				<Button
					onClick={() =>
						onPickClient({ id: client.clientId, fullName: client.fullName })
					}
					size="sm"
					variant="outline"
				>
					All imports
				</Button>
			</>
		),
		changes: client.changes.map((change) => ({
			...change,
			time: runTimes?.get(change.runId),
		})),
	}));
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
						setDate={(next) =>
							onSelect({ date: localDateToDateOnly(next), run: "all" })
						}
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
							onSelect({ date, run: value === "all" ? "all" : Number(value) })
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
					aria-label="Filter this list by name"
					className="w-full sm:w-[240px]"
					onChange={(e) => setSearch(e.target.value)}
					placeholder="Filter this list by name..."
					value={search}
				/>
				<div className="w-full sm:w-[280px]">
					<ClientSearchAndAdd
						addButtonLabel="Show"
						floating
						onAdd={(c) => onPickClient({ id: c.id, fullName: c.fullName })}
						placeholder="Find a client in every import..."
						status="all"
						type="real"
					/>
				</div>
			</div>

			<ChangeCategoryFilter
				changes={matchingClients.flatMap((client) => client.changes)}
				onChange={setCategories}
				value={categories}
			/>

			{failedRuns.length > 0 && (
				<p className="text-sm text-warning">
					The {failedRuns.map(runTime).join(", ")} import did not finish, so
					some changes may be missing until the next one.
				</p>
			)}

			{isPending ? (
				<CardSkeletons />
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
					<ChangeCardList cards={cards} />
				</>
			)}
		</div>
	);
}
