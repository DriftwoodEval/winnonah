"use client";

import { Badge } from "@ui/badge";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@ui/dialog";
import { formatInBusinessTime } from "~/lib/utils";
import { api } from "~/trpc/react";

const TYPE_LABELS = { bug: "Bug", feature: "Feature request" } as const;

function Field({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1">
			<h3 className="text-sm font-medium">{label}</h3>
			{children}
		</div>
	);
}

/** Full text, details, and screenshots of one bug report or feature request. */
export function IssueReportDetailDialog({
	reportId,
	onClose,
}: {
	reportId: number | null;
	onClose: () => void;
}) {
	const { data: report, isLoading } = api.issueReport.get.useQuery(
		{ id: reportId ?? 0 },
		{ enabled: reportId !== null },
	);

	return (
		<Dialog
			onOpenChange={(open) => !open && onClose()}
			open={reportId !== null}
		>
			<DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle>{report?.subject ?? "Report"}</DialogTitle>
					<DialogDescription>
						{report
							? `${TYPE_LABELS[report.type]} sent by ${report.reporterName ?? "unknown"} on ${formatInBusinessTime(report.createdAt, "MMM d, yyyy h:mm a")}`
							: "Loading..."}
					</DialogDescription>
				</DialogHeader>
				{isLoading && (
					<p className="text-sm text-muted-foreground">Loading...</p>
				)}
				{report && (
					<div className="flex flex-col gap-4">
						<div className="flex flex-wrap gap-2">
							<Badge variant="outline">Priority: {report.priority}</Badge>
							<Badge variant="outline">
								{report.jiraStatus ?? "Submitted"}
							</Badge>
							{report.jiraKey && (
								<Badge variant="secondary">{report.jiraKey}</Badge>
							)}
						</div>
						<Field label="Description">
							<p className="text-sm whitespace-pre-wrap">{report.body}</p>
						</Field>
						{report.pageUrl && (
							<Field label="Page">
								<p className="text-sm break-all text-muted-foreground">
									{report.pageUrl}
								</p>
							</Field>
						)}
						{report.screenshots.length > 0 && (
							<Field label={`Screenshots (${report.screenshots.length})`}>
								<div className="flex flex-col gap-3">
									{report.screenshots.map((shot) => (
										<figure className="flex flex-col gap-1" key={shot.id}>
											{/* biome-ignore lint/performance/noImgElement: base64 data URL, not optimizable by next/image */}
											<img
												alt={`Screenshot of ${shot.pageUrl}`}
												className="w-full rounded border"
												src={`data:image/jpeg;base64,${shot.base64}`}
											/>
											<figcaption className="text-xs break-all text-muted-foreground">
												{shot.pageUrl}
											</figcaption>
										</figure>
									))}
								</div>
							</Field>
						)}
						{report.recentErrors && (
							<Field label="Recent errors">
								<pre className="max-h-60 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">
									{report.recentErrors}
								</pre>
							</Field>
						)}
						{report.userAgent && (
							<Field label="Browser">
								<p className="text-xs break-all text-muted-foreground">
									{report.userAgent}
								</p>
							</Field>
						)}
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
