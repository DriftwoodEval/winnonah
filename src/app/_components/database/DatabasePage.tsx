"use client";

import { Tabs, TabsList, TabsTrigger } from "@ui/tabs";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSessionState } from "~/hooks/use-session-state";
import { AppointmentsDataView } from "./AppointmentsDataView";
import { ExternalRecordsDataView } from "./ExternalRecordsDataView";
import { QuestionnaireDataView } from "./QuestionnaireDataView";

const TABLES = [
	{
		id: "questionnaires",
		label: "Questionnaires",
		description: "Every questionnaire sent to a client.",
	},
	{
		id: "external-records",
		label: "External Records",
		description: "Where each client's school records request stands.",
	},
	{
		id: "appointments",
		label: "Appointments",
		description: "Every appointment with its check-in times and length.",
	},
] as const;

type TableId = (typeof TABLES)[number]["id"];

function isTableId(value: string | null): value is TableId {
	return TABLES.some((table) => table.id === value);
}

export function DatabasePage() {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();

	const rawTable = searchParams.get("table");

	// A visit without ?table= shows the tab last used in this browser session.
	const [lastTable, setLastTable, lastTableLoaded] = useSessionState<string>(
		"database-last-table",
		TABLES[0].id,
	);
	const fallbackTable: TableId = isTableId(lastTable)
		? lastTable
		: TABLES[0].id;
	const tableId: TableId = isTableId(rawTable) ? rawTable : fallbackTable;
	const table = TABLES.find((t) => t.id === tableId) ?? TABLES[0];
	// Wait for the saved tab to be read so the default tab never flashes.
	const ready = rawTable !== null || lastTableLoaded;

	return (
		<div className="container mx-auto flex flex-col gap-4 p-4">
			<div className="flex flex-wrap items-end justify-between gap-2">
				<div>
					<h1 className="text-2xl font-semibold">Database</h1>
					<p className="text-sm text-muted-foreground">{table.description}</p>
				</div>
				<Tabs
					onValueChange={(value) => {
						setLastTable(value);
						router.replace(`${pathname}?table=${value}`);
					}}
					value={tableId}
				>
					<TabsList>
						{TABLES.map((t) => (
							<TabsTrigger key={t.id} value={t.id}>
								{t.label}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>
			</div>

			{ready && tableId === "questionnaires" && <QuestionnaireDataView />}
			{ready && tableId === "external-records" && <ExternalRecordsDataView />}
			{ready && tableId === "appointments" && <AppointmentsDataView />}
		</div>
	);
}
