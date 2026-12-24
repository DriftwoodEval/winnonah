"use client";

import {
	LabeledCheckbox,
	ReportArchiveButton,
	ReportProgressActions,
} from "@components/reports/ReportCards";
import { ReportNoteCell } from "@components/reports/ReportNoteCell";
import {
	Field,
	formatReportDate,
	PaidBadge,
	type Report,
	StatusBadge,
	useReportPermissions,
	WriterCell,
} from "@components/reports/report-shared";
import { ErrorState } from "@components/shared/ErrorState";
import { Badge } from "@ui/badge";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import {
	canAccessReportsBeta,
	evaluatorDisplayName,
	type ReportField,
} from "~/lib/utils";
import { api } from "~/trpc/react";

function dateOrDash(date: Date | null) {
	return date ? formatReportDate(date) : "-";
}

function ClientReport({ report: r }: { report: Report }) {
	const { editAny } = useReportPermissions();
	const { data: config } = api.reportQueue.getConfig.useQuery();
	const secondReview = config?.secondReviewLabel ?? "Second review";
	const checks: { key: ReportField; label: string }[] = [
		{ key: "secondReviewNeeded", label: `${secondReview} needed` },
		{ key: "secondReviewDone", label: `${secondReview} done` },
		{ key: "billed", label: "Billed" },
		{
			key: "firstReviewDone",
			label: config?.firstReviewLabel ?? "First review",
		},
	];

	return (
		<li className="flex flex-col gap-3 border-t p-4 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge selfWritten={r.selfWritten} status={r.status} />
				{r.archivedAt && <Badge variant="outline">Archived</Badge>}
				{r.asdAdhd && <Badge variant="secondary">{r.asdAdhd}</Badge>}
				{r.selfWritten && <Badge variant="outline">self</Badge>}
				<PaidBadge paidDate={r.paidDate} />
			</div>
			<div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
				<Field label="Eval date">{dateOrDash(r.evalAppointmentAt)}</Field>
				<Field label="Evaluator">
					{r.evalEvaluatorName
						? evaluatorDisplayName(r.evalEvaluatorName)
						: "-"}
				</Field>
				<Field label="Writer">
					<WriterCell report={r} />
				</Field>
				<Field label="Claimed on">{dateOrDash(r.claimedAt)}</Field>
				<Field label="Approved on">{dateOrDash(r.approvedAt)}</Field>
			</div>
			<ReportProgressActions report={r} />
			<div className="flex flex-wrap gap-x-4 gap-y-1 empty:hidden">
				{checks.map((check) => (
					<LabeledCheckbox
						field={check.key}
						key={check.key}
						label={check.label}
						report={r}
					/>
				))}
			</div>
			<Field label="Notes">
				<ReportNoteCell
					canEdit={r.isMine || editAny}
					note={r.notes}
					reportId={r.id}
				/>
			</Field>
			<ReportArchiveButton report={r} />
		</li>
	);
}

/**
 * A client's reports with the same controls as the Reports (beta) page, for
 * users who can open that page. Renders nothing when there are no reports the user may see.
 */
export function ClientReports({ clientId }: { clientId: number }) {
	const { data: session } = useSession();
	const enabled = !!session?.user && canAccessReportsBeta(session.user);
	const {
		data: reports,
		isError,
		refetch,
	} = api.reports.getByClientId.useQuery(
		{ clientId },
		{ enabled, refetchInterval: POLL_INTERVAL_MS },
	);

	if (!enabled || (!reports?.length && !isError)) return null;

	return (
		<div className="w-full rounded-md border shadow-sm">
			<div className="flex items-center justify-between gap-2 p-4">
				<h4 className="leading-none font-bold">Reports (Beta)</h4>
				<Link className="text-sm" href="/reports">
					Open Reports
				</Link>
			</div>
			{reports ? (
				<ul>
					{reports.map((report) => (
						<ClientReport key={report.id} report={report} />
					))}
				</ul>
			) : (
				<ErrorState onRetry={refetch} />
			)}
		</div>
	);
}
