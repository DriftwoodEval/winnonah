"use client";

import { ListSkeleton } from "@components/shared/ListSkeleton";
import {
	DiffRenderer,
	VersionCardHeader,
} from "@components/shared/NoteHistory";
import type { JSONContent } from "@tiptap/core";
import { Card, CardContent } from "@ui/card";
import { ScrollArea } from "@ui/scroll-area";
import { calculateDiff, extractTextFromTipTap } from "~/lib/diff-utils";
import { api } from "~/trpc/react";

export function AppointmentNoteHistory({
	appointmentId,
}: {
	appointmentId: string;
}) {
	const { data: history, isLoading } =
		api.evaluatorDashboard.getNoteHistory.useQuery({ appointmentId });

	if (isLoading) {
		return <ListSkeleton rows={3} />;
	}

	const versionCards = history
		?.map((version, index) => {
			const previousVersion = history[index + 1];

			const currentText = extractTextFromTipTap(
				version.content as JSONContent | string | null | undefined,
			);
			const previousText = previousVersion
				? extractTextFromTipTap(
						previousVersion.content as JSONContent | string | null | undefined,
					)
				: "";

			const diffChanges = calculateDiff(previousText, currentText);
			const hasChanges = diffChanges.some((p) => p.added || p.removed);

			if (!hasChanges && index !== history.length - 1) return null;

			const isCurrent = "isCurrent" in version;

			return (
				<Card key={version.id}>
					<VersionCardHeader isCurrent={isCurrent} version={version} />
					<CardContent className="p-4 pt-0">
						<div className="rounded-md bg-muted/30 p-4 font-mono text-sm leading-relaxed">
							<DiffRenderer diffChanges={diffChanges} />
						</div>
					</CardContent>
				</Card>
			);
		})
		.filter(Boolean);

	if (!versionCards?.length) {
		return (
			<div className="text-sm text-muted-foreground">No history found.</div>
		);
	}

	return (
		<ScrollArea className="max-h-[60vh]">
			<div className="min-w-[400px] space-y-4">{versionCards}</div>
		</ScrollArea>
	);
}
