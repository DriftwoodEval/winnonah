"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/tabs";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import ImportChangesView from "./ImportChangesView";
import TaMismatchesView from "./TaMismatchesView";

/** What each TherapyAppointment import changed, and what doesn't match now. The open tab is in the URL. */
export default function TaImportPage() {
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const tab =
		searchParams.get("tab") === "mismatches" ? "mismatches" : "changes";

	const openTab = (next: string) => {
		const params = new URLSearchParams(searchParams);
		params.set("tab", next);
		router.replace(`${pathname}?${params}`, { scroll: false });
	};

	return (
		<Tabs className="gap-4" onValueChange={openTab} value={tab}>
			<TabsList>
				<TabsTrigger value="changes">Import Changes</TabsTrigger>
				<TabsTrigger value="mismatches">Mismatches</TabsTrigger>
			</TabsList>
			<TabsContent value="changes">
				<ImportChangesView />
			</TabsContent>
			<TabsContent value="mismatches">
				<TaMismatchesView />
			</TabsContent>
		</Tabs>
	);
}
