"use client";

import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import { Button } from "@ui/button";
import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import type { ImportChangeCategory } from "~/lib/import-changes";
import { formatInBusinessTime } from "~/lib/utils";
import { api } from "~/trpc/react";
import { CardSkeletons } from "./CardList";
import {
	ChangeCardList,
	ChangeCategoryFilter,
	filterByCategory,
} from "./ImportChangeCards";

/** Everything the imports have changed for one client, with a card per import. */
export function ClientImportHistory({
	client,
	onBack,
	onOpenImport,
}: {
	client: { id: number; fullName: string };
	onBack: () => void;
	onOpenImport: (date: string, runId: number) => void;
}) {
	const [categories, setCategories] = useState<ImportChangeCategory[]>([]);
	const {
		data: imports = [],
		isPending,
		isError,
		refetch,
	} = api.importChanges.getClient.useQuery({ clientId: client.id });

	const visibleImports = filterByCategory(imports, categories);
	const cards = visibleImports.map(({ key, runId, startedAt, changes }) => ({
		key,
		heading: (
			<>
				{formatInBusinessTime(
					startedAt,
					runId === null ? "MMM d, yyyy" : "MMM d, yyyy h:mm a",
				)}
				{runId !== null && (
					<Button
						onClick={() =>
							onOpenImport(formatInBusinessTime(startedAt, "yyyy-MM-dd"), runId)
						}
						size="sm"
						variant="outline"
					>
						Whole import
					</Button>
				)}
			</>
		),
		changes,
	}));

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center gap-3">
				<Button onClick={onBack} size="sm" variant="outline">
					<ArrowLeft />
					Imports
				</Button>
				<h3 className="font-semibold">
					<Redact>{client.fullName}</Redact>
				</h3>
			</div>

			<ChangeCategoryFilter
				changes={imports.flatMap((entry) => entry.changes)}
				onChange={setCategories}
				value={categories}
			/>

			{isPending ? (
				<CardSkeletons />
			) : isError ? (
				<ErrorState onRetry={refetch} />
			) : cards.length === 0 ? (
				<EmptyState
					title={
						imports.length === 0
							? "No import has changed anything for this client"
							: "No changes match these filters"
					}
				/>
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						Changed in {cards.length}{" "}
						{cards.length === 1 ? "import" : "imports"}, newest first
					</p>
					<ChangeCardList cards={cards} />
				</>
			)}
		</div>
	);
}
