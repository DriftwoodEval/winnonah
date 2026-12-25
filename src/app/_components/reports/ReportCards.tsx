"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import { Label } from "@ui/label";
import Link from "next/link";
import type { ReactNode } from "react";
import { useId } from "react";
import { getHexFromColor } from "~/lib/colors";
import {
	cn,
	evaluatorDisplayName,
	formatCurrency,
	type ReportField,
} from "~/lib/utils";
import { ReportNoteCell } from "./ReportNoteCell";
import {
	ClientDriveLink,
	canApprove,
	Field,
	formatReportDate,
	isBethEvaluator,
	PaidBadge,
	type Report,
	StatusBadge,
	useReportMutations,
	useReportPermissions,
	WriterCell,
} from "./report-shared";

export type BillingField = ReportField;

// Same row styling as the Reports table: red for an outstanding balance, bold
// for Beth's evals.
function cardClass(r: Report) {
	return cn(
		"rounded-lg border bg-card p-3 text-sm shadow-xs",
		r.clientOutstandingBalance > 0 && "border-destructive/30 bg-destructive/15",
		isBethEvaluator(r.evalEvaluatorName) && "font-bold **:font-bold",
	);
}

function ClientHeader({ r }: { r: Report }) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-center gap-2",
				!r.clientActive && "opacity-50",
			)}
		>
			<Link
				className="flex min-w-0 flex-wrap items-center gap-2 font-medium no-underline! hover:no-underline! hover:underline"
				href={`/clients/${r.clientHash}`}
				rel="noopener noreferrer"
				target="_blank"
			>
				<span
					className="h-3 w-3 shrink-0 rounded-full"
					style={{ backgroundColor: getHexFromColor(r.clientColor) }}
				/>
				<ClientHoverCard clientHash={r.clientHash}>
					<Redact>{r.clientFullName}</Redact>
				</ClientHoverCard>
			</Link>
			<ClientDriveLink report={r} />
			{r.clientAutismStop && (
				<Badge size="sm" variant="destructive">
					Autism Stop
				</Badge>
			)}
			{r.clientPause && (
				<Badge size="sm" variant="destructive">
					Paused
				</Badge>
			)}
			{r.clientOutstandingBalance > 0 && (
				<Badge size="sm" variant="destructive">
					{formatCurrency(r.clientOutstandingBalance)} due
				</Badge>
			)}
			{r.asdAdhd && (
				<Badge size="sm" variant="secondary">
					{r.asdAdhd}
				</Badge>
			)}
			{r.selfWritten && (
				<Badge size="sm" variant="outline">
					self
				</Badge>
			)}
			<StatusBadge selfWritten={r.selfWritten} status={r.status} />
			<PaidBadge paidDate={r.paidDate} />
		</div>
	);
}

function EvalLine({ r }: { r: Report }) {
	return (
		<div
			className={cn(
				"text-xs text-muted-foreground",
				!r.clientActive && "opacity-50",
			)}
		>
			Eval{" "}
			{r.evalAppointmentAt
				? formatReportDate(r.evalAppointmentAt)
				: "date unknown"}
			{" · "}
			{r.evalEvaluatorName
				? evaluatorDisplayName(r.evalEvaluatorName)
				: "no evaluator"}
		</div>
	);
}

// A checkbox that says what it sets. Users without the permission for that
// checkbox see a badge when it is checked and nothing otherwise.
export function LabeledCheckbox({
	report: r,
	field,
	label,
}: {
	report: Report;
	field: BillingField;
	label: string;
}) {
	const id = useId();
	const { setBilling } = useReportMutations();
	const { fields } = useReportPermissions();
	if (!fields[field]) {
		return r[field] ? <Badge variant="secondary">{label}</Badge> : null;
	}
	return (
		<div className="flex items-center gap-1.5 text-xs">
			<Checkbox
				checked={r[field]}
				id={id}
				onCheckedChange={(v) =>
					setBilling.mutate({ id: r.id, field, value: v === true })
				}
			/>
			<Label className="text-xs font-normal" htmlFor={id}>
				{label}
			</Label>
		</div>
	);
}

/**
 * A report in a dashboard section: who and when (client, evaluator, eval date),
 * plus the action that clears it from the section, Approve and Archive.
 * `children` render after the buttons.
 */
export function SectionReportCard({
	report: r,
	doneField,
	doneLabel,
	className,
	children,
}: {
	report: Report;
	doneField: "writerCompletedAt" | BillingField;
	doneLabel: string;
	className?: string;
	children?: ReactNode;
}) {
	const perms = useReportPermissions();
	const { markComplete, approve, archive } = useReportMutations();

	return (
		<div className={cn(cardClass(r), className)}>
			<ClientHeader r={r} />
			<EvalLine r={r} />
			<div className="mt-2 flex flex-wrap items-center gap-2">
				{doneField === "writerCompletedAt" ? (
					(r.isMine || perms.editAny) && (
						<Button
							onClick={() => markComplete.mutate({ id: r.id, complete: true })}
							size="xs"
						>
							Mark writer done
						</Button>
					)
				) : (
					<LabeledCheckbox field={doneField} label={doneLabel} report={r} />
				)}
				{perms.approve && canApprove(r) && (
					<Button onClick={() => approve.mutate({ id: r.id })} size="xs">
						Approve
					</Button>
				)}
				{perms.approve && (
					<Button
						onClick={() => archive.mutate({ id: r.id })}
						size="xs"
						variant="destructive"
					>
						Archive
					</Button>
				)}
				{children}
			</div>
		</div>
	);
}

/**
 * When the writer finished, with the buttons that move a report along: writer
 * done, approve, and undoing either. Shows only what the user may do.
 */
export function ReportProgressActions({ report: r }: { report: Report }) {
	const { markComplete, approve, unapprove } = useReportMutations();
	const perms = useReportPermissions();
	const canEditWriting = r.isMine || perms.editAny;
	const canChangeApproval = perms.approve && !r.archivedAt;

	return (
		<div className="flex flex-wrap items-center gap-2 empty:hidden">
			{r.writerCompletedAt && (
				<span className="text-xs">
					Writer done {formatReportDate(r.writerCompletedAt)}
				</span>
			)}
			{canEditWriting && (
				<Button
					onClick={() =>
						markComplete.mutate({ id: r.id, complete: !r.writerCompletedAt })
					}
					size="xs"
					variant={r.writerCompletedAt ? "ghost" : "default"}
				>
					{r.writerCompletedAt ? "Undo writer done" : "Mark writer done"}
				</Button>
			)}
			{canChangeApproval && canApprove(r) && (
				<Button onClick={() => approve.mutate({ id: r.id })} size="xs">
					Approve
				</Button>
			)}
			{canChangeApproval && r.status === "approved" && (
				<Button
					onClick={() => unapprove.mutate({ id: r.id })}
					size="xs"
					variant="ghost"
				>
					Undo approval
				</Button>
			)}
		</div>
	);
}

/** Archives a report, or restores an archived one. Approvers only. */
export function ReportArchiveButton({ report: r }: { report: Report }) {
	const { archive, unarchive } = useReportMutations();
	const perms = useReportPermissions();
	if (!perms.approve) return null;

	return (
		<div className="flex justify-end">
			{r.archivedAt ? (
				<Button
					onClick={() => unarchive.mutate({ id: r.id })}
					size="xs"
					variant="ghost"
				>
					Restore
				</Button>
			) : (
				<Button
					onClick={() => archive.mutate({ id: r.id })}
					size="xs"
					variant="destructive"
				>
					Archive
				</Button>
			)}
		</div>
	);
}

/**
 * A report on the Reports page at narrow widths, with everything the table
 * columns show. In select mode the whole card toggles selection.
 */
export function ReportCard({
	report: r,
	billingFields,
	selectMode,
	selected,
	onToggleSelect,
}: {
	report: Report;
	billingFields: { key: BillingField; label: string }[];
	selectMode: boolean;
	selected: boolean;
	onToggleSelect: () => void;
}) {
	const perms = useReportPermissions();
	const canEditWriting = r.isMine || perms.editAny;
	const dim = !r.clientActive && "opacity-50";

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: selection is also available through the Select all control
		<div
			className={cn(
				cardClass(r),
				"flex flex-col gap-2",
				selectMode && "cursor-pointer select-none",
				selected && "ring-2 ring-primary",
			)}
			onClick={(e) => {
				if (
					selectMode &&
					!(e.target as HTMLElement).closest("button, input, a")
				) {
					onToggleSelect();
				}
			}}
		>
			<ClientHeader r={r} />
			<div className={cn("grid grid-cols-2 gap-2", dim)}>
				<Field label="Eval date">
					{r.evalAppointmentAt ? formatReportDate(r.evalAppointmentAt) : "-"}
				</Field>
				<Field label="Evaluator">
					{r.evalEvaluatorName
						? evaluatorDisplayName(r.evalEvaluatorName)
						: "-"}
				</Field>
				<Field label="Writer">
					<WriterCell report={r} />
				</Field>
				<Field label="Claimed on">
					{r.claimedAt ? formatReportDate(r.claimedAt) : "-"}
				</Field>
			</div>
			<ReportProgressActions report={r} />
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				{billingFields.map((f) => (
					<LabeledCheckbox
						field={f.key}
						key={f.key}
						label={f.label}
						report={r}
					/>
				))}
			</div>
			<ReportNoteCell canEdit={canEditWriting} note={r.notes} reportId={r.id} />
			<ReportArchiveButton report={r} />
		</div>
	);
}
