"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import { Badge } from "@ui/badge";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Switch } from "@ui/switch";
import Link from "next/link";
import {
	type ComponentProps,
	useDeferredValue,
	useMemo,
	useState,
} from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";
import {
	TA_MISMATCH_CATEGORIES,
	type TaMismatch,
	type TaMismatchCategory,
} from "~/lib/ta-mismatches";
import { formatInBusinessTime } from "~/lib/utils";
import { api } from "~/trpc/react";
import { CardList, CardSkeletons, CategoryFilter } from "./CardList";

const CATEGORY_BADGES: Record<
	TaMismatchCategory,
	{ label: string; variant: ComponentProps<typeof Badge>["variant"] }
> = {
	client: { label: "Not in TA", variant: "destructive" },
	emrOnly: { label: "Not in TA", variant: "destructive" },
	taOnly: { label: "Not in EMR", variant: "warning" },
	different: { label: "Different", variant: "info" },
	noExport: { label: "Evaluator missing from TA", variant: "outline" },
};

function MismatchItem({ mismatch }: { mismatch: TaMismatch }) {
	const badge = CATEGORY_BADGES[mismatch.category];
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant={badge.variant}>{badge.label}</Badge>
				<span className="font-medium">{mismatch.title}</span>
				{mismatch.description && (
					<span className="text-muted-foreground">{mismatch.description}</span>
				)}
				<span className="text-xs text-muted-foreground">
					{mismatch.change
						? `${mismatch.change.label} ${formatInBusinessTime(mismatch.change.at, "MMM d, yyyy")}`
						: "Date not recorded"}
				</span>
			</div>
			{mismatch.fields.length > 0 && (
				<div className="grid max-w-3xl grid-cols-[5rem_1fr_1fr] gap-x-4 gap-y-1">
					<span />
					<span className="text-xs text-muted-foreground">EMR</span>
					<span className="text-xs text-muted-foreground">
						TherapyAppointment
					</span>
					{mismatch.fields.map((field) => (
						<div className="contents" key={field.label}>
							<span className="text-muted-foreground">{field.label}</span>
							<span>
								<Redact>{field.emr}</Redact>
							</span>
							<span>
								<Redact>{field.ta}</Redact>
							</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

/** Everything that differs right now between the EMR and the last TherapyAppointment import. */
export default function TaMismatchesView() {
	const [categories, setCategories] = useState<TaMismatchCategory[]>([]);
	const [includeInactive, setIncludeInactive] = useState(false);
	const [includeArchivedEvaluators, setIncludeArchivedEvaluators] =
		useState(false);
	const [search, setSearch] = useState("");
	const deferredSearch = useDeferredValue(search);

	const { data, isPending, isError, refetch } =
		api.taMismatches.getAll.useQuery({
			includeInactive,
			includeArchivedEvaluators,
		});

	// Before the category filter, so its counts stay visible when one is picked.
	const matchingClients = useMemo(() => {
		const words = nameSearchWords(deferredSearch.trim());
		return (data?.clients ?? []).filter((client) =>
			fuzzyNameRowMatches(words, client.fullName),
		);
	}, [data, deferredSearch]);

	const cards = useMemo(
		() =>
			matchingClients.flatMap((client) => {
				const mismatches = client.mismatches.filter(
					(m) => categories.length === 0 || categories.includes(m.category),
				);
				if (mismatches.length === 0) return [];
				return [
					{
						key: String(client.clientId),
						heading: client.hash ? (
							<Link
								className="hover:underline"
								href={`/clients/${client.hash}`}
							>
								<ClientHoverCard clientHash={client.hash}>
									<Redact>{client.fullName}</Redact>
								</ClientHoverCard>
							</Link>
						) : (
							client.fullName
						),
						body: mismatches.map((mismatch) => (
							<MismatchItem key={mismatch.key} mismatch={mismatch} />
						)),
					},
				];
			}),
		[matchingClients, categories],
	);

	const noImportYet = data && !data.asOf;

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
				<Input
					aria-label="Search by client name"
					className="w-full sm:w-[240px]"
					onChange={(e) => setSearch(e.target.value)}
					placeholder="Search by client name..."
					value={search}
				/>
				<div className="flex items-center gap-2">
					<Switch
						checked={includeInactive}
						id="ta-mismatches-inactive"
						onCheckedChange={setIncludeInactive}
					/>
					<Label htmlFor="ta-mismatches-inactive">
						Include inactive clients
					</Label>
				</div>
				<div className="flex items-center gap-2">
					<Switch
						checked={includeArchivedEvaluators}
						id="ta-mismatches-archived"
						onCheckedChange={setIncludeArchivedEvaluators}
					/>
					<Label htmlFor="ta-mismatches-archived">
						Include archived evaluators
					</Label>
				</div>
			</div>

			<CategoryFilter
				categories={TA_MISMATCH_CATEGORIES}
				items={matchingClients.flatMap((client) => client.mismatches)}
				label="Show only these kinds of mismatch"
				onChange={setCategories}
				value={categories}
			/>

			{isPending ? (
				<CardSkeletons />
			) : isError ? (
				<ErrorState onRetry={refetch} />
			) : noImportYet ? (
				<EmptyState title="Nothing to compare until the next TherapyAppointment import finishes" />
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						{cards.length} {cards.length === 1 ? "client" : "clients"} with
						mismatches. The EMR as it is now, against TherapyAppointment as of
						the {data.asOf && formatInBusinessTime(data.asOf, "MMM d, h:mm a")}{" "}
						import.
					</p>
					{cards.length === 0 ? (
						<EmptyState
							title={
								data.clients.length === 0
									? "Everything matches"
									: "No mismatches match these filters"
							}
						/>
					) : (
						<CardList cards={cards} />
					)}
				</>
			)}
		</div>
	);
}
