"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import { JumpSearchBox } from "@components/shared/JumpSearchBox";
import { Button } from "@ui/button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@ui/table";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@ui/tooltip";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useJumpSearch } from "~/hooks/use-jump-search";
import {
	cn,
	dateOnlyToLocalDate,
	formatInBusinessTime,
	toBusinessZonedTime,
} from "~/lib/utils";
import type { RouterOutputs } from "~/trpc/react";
import { api } from "~/trpc/react";
import { AppointmentNoteCell } from "./AppointmentNoteCell";
import { DueDateCell, isDue } from "./DueDateCell";
import { LastTaskDateCell } from "./LastTaskDateCell";
import { ReportCompleteButton } from "./ReportCompleteButton";

type Appointment =
	RouterOutputs["evaluatorDashboard"]["getAppointments"][number];

interface EvaluatorDashboardTableProps {
	appointments: Appointment[];
	isAdmin: boolean;
	tab: "active" | "archived";
}

function ClientNameCell({ name, hash }: { name: string; hash: string }) {
	const linkRef = useRef<HTMLAnchorElement>(null);
	const [isTruncated, setIsTruncated] = useState(false);

	useEffect(() => {
		const el = linkRef.current;
		if (el) setIsTruncated(el.scrollWidth > el.clientWidth);
	}, []);

	const link = (
		<Link
			className="block max-w-[160px] truncate text-sm hover:underline"
			href={`/clients/${hash}`}
			ref={linkRef}
		>
			<Redact>{name}</Redact>
		</Link>
	);

	if (!isTruncated) return link;

	return (
		<TooltipProvider>
			<Tooltip>
				<TooltipTrigger asChild>{link}</TooltipTrigger>
				<TooltipContent>{name}</TooltipContent>
			</Tooltip>
		</TooltipProvider>
	);
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Appointment age buckets for the active tab. Named by date, not by report
// status, so they don't clash with the past due / current / future counts.
const GROUP_LABELS = {
	older: "Report Reviews",
	recent: "Past 7 days",
	upcoming: "Upcoming",
} as const;

function groupOf(startTime: Date, now: Date): keyof typeof GROUP_LABELS {
	if (startTime > now) return "upcoming";
	return now.getTime() - startTime.getTime() <= WEEK_MS ? "recent" : "older";
}

export function EvaluatorDashboardTable({
	appointments,
	isAdmin,
	tab,
}: EvaluatorDashboardTableProps) {
	const search = useJumpSearch(appointments, (a) => a.clientFullName);
	const currentMatchId = appointments[search.currentIndex ?? -1]?.id;
	const utils = api.useUtils();
	const config = api.evaluatorDashboard.getConfig.useQuery();

	const archiveRow = api.evaluatorDashboard.archiveRow.useMutation({
		onSuccess: () => {
			void utils.evaluatorDashboard.getAppointments.invalidate();
			toast.success("Appointment archived.");
		},
		onError: (err) =>
			toast.error("Failed to archive", { description: err.message }),
	});

	const evaluatorFirstName = config.data?.evaluatorFirstName;
	const sendLabel = evaluatorFirstName
		? `Send to ${evaluatorFirstName}`
		: "Send to evaluator";

	const setLocked = api.evaluatorDashboard.setLocked.useMutation({
		onSuccess: () => {
			void utils.evaluatorDashboard.getAppointments.invalidate();
		},
		onError: (err) =>
			toast.error("Failed to update lock", { description: err.message }),
	});

	const unarchiveRow = api.evaluatorDashboard.unarchiveRow.useMutation({
		onSuccess: () => {
			void utils.evaluatorDashboard.getAppointments.invalidate();
			toast.success("Appointment restored.");
		},
		onError: (err) =>
			toast.error("Failed to restore", { description: err.message }),
	});

	// The mobile cards and the desktop table both render, so scroll the one that is visible.
	useEffect(() => {
		if (currentMatchId === undefined) return;
		const rows = document.querySelectorAll<HTMLElement>(
			`[data-appt-id="${currentMatchId}"]`,
		);
		const visible = [...rows].find((el) => el.offsetParent !== null);
		visible?.scrollIntoView({ block: "center", behavior: "smooth" });
	}, [currentMatchId]);

	if (appointments.length === 0) {
		return (
			<p className="py-8 text-center text-sm text-muted-foreground">
				No appointments to show.
			</p>
		);
	}

	const matchClass = (id: string) =>
		id === currentMatchId && "outline-2 -outline-offset-2 outline-primary";

	const now = new Date();
	const pastDue = appointments.filter(
		(a) =>
			!a.reportCompletedAt &&
			new Date(a.startTime) <= now &&
			isDue(a.effectiveDueDate, now),
	).length;
	const current = appointments.filter(
		(a) =>
			!a.reportCompletedAt &&
			new Date(a.startTime) <= now &&
			!isDue(a.effectiveDueDate, now),
	).length;
	const future = appointments.filter((a) => new Date(a.startTime) > now).length;

	const countParts = [
		pastDue > 0 ? `${pastDue} past due` : null,
		current > 0 ? `${current} current` : null,
		future > 0 ? `${future} future` : null,
	].filter(Boolean);

	// The list is sorted by start time, so each group is one contiguous run.
	// Only the active tab is grouped, archived rows are all old.
	const groupHeader = (index: number) => {
		const appt = appointments[index];
		if (tab !== "active" || !appt) return null;
		const group = groupOf(appt.startTime, now);
		const prev = appointments[index - 1];
		if (prev && groupOf(prev.startTime, now) === group) return null;
		return {
			label: GROUP_LABELS[group],
			count: appointments.filter((a) => groupOf(a.startTime, now) === group)
				.length,
		};
	};

	const count = (
		<p className="mb-2 text-sm text-muted-foreground">
			{countParts.length > 0
				? countParts.join(" / ")
				: `${appointments.length} appointment${appointments.length !== 1 ? "s" : ""}`}
		</p>
	);

	return (
		<>
			<div className="mb-3 flex sm:max-w-sm">
				<JumpSearchBox {...search.boxProps} compact />
			</div>
			{/* Mobile card layout */}
			<div className="sm:hidden">
				{count}
				<div className="flex flex-col gap-3">
					{appointments.map((appt, i) => {
						const isOverdue = isDue(appt.effectiveDueDate, new Date());
						const header = groupHeader(i);
						const isCompleted = !!appt.reportCompletedAt;
						const isLocked = appt.locked || (isAdmin && appt.lockedByAdmin);
						const redCard = isAdmin && (isCompleted || isOverdue);

						return (
							<Fragment key={appt.id}>
								{header && (
									<p className="text-xs font-medium text-muted-foreground">
										{header.label} ({header.count})
									</p>
								)}
								<div
									className={cn(
										"rounded-lg border bg-card p-4 shadow-xs",
										redCard && "border-destructive/40 bg-destructive/10",
										isCompleted && "opacity-60",
										isLocked && "opacity-50",
										matchClass(appt.id),
									)}
									data-appt-id={appt.id}
								>
									<div className="mb-3 flex items-start justify-between gap-2">
										<div>
											<Link
												className={cn(
													"text-sm font-medium hover:underline",
													isCompleted && "line-through",
												)}
												href={`/clients/${appt.clientHash}`}
											>
												<ClientHoverCard clientHash={appt.clientHash}>
													<Redact>{appt.clientFullName}</Redact>
												</ClientHoverCard>
											</Link>
											<p
												className={cn(
													"text-xs text-muted-foreground",
													isCompleted && "line-through",
												)}
											>
												{formatInBusinessTime(appt.startTime, "MMM d, yyyy")}
											</p>
										</div>
									</div>

									<div className="mb-3">
										<AppointmentNoteCell
											appointmentId={appt.id}
											disabled={appt.locked}
											initialContent={
												typeof appt.noteContent === "string"
													? appt.noteContent
													: null
											}
											isAdmin={isAdmin}
										/>
									</div>

									<div className="mb-3 grid grid-cols-2 gap-3 text-sm">
										<div>
											<p className="mb-1 text-xs text-muted-foreground">
												Last Task
											</p>
											<LastTaskDateCell
												appointmentId={appt.id}
												date={
													appt.lastTaskCompletedDate
														? (dateOnlyToLocalDate(
																appt.lastTaskCompletedDate,
															) ?? null)
														: null
												}
												fallbackDate={
													toBusinessZonedTime(appt.startTime) ?? null
												}
												isAdmin={isAdmin}
												sendLabel={sendLabel}
											/>
										</div>
										<div>
											<p className="mb-1 text-xs text-muted-foreground">
												Due Date
											</p>
											<DueDateCell
												appointmentId={appt.id}
												dueDateOverride={
													appt.dueDateOverride
														? (dateOnlyToLocalDate(appt.dueDateOverride) ??
															null)
														: null
												}
												effectiveDueDate={appt.effectiveDueDate}
												isAdmin={isAdmin}
											/>
										</div>
									</div>

									<div className="flex items-center justify-between gap-2">
										<ReportCompleteButton
											appointmentId={appt.id}
											completedAt={appt.reportCompletedAt}
											completedByName={appt.reportCompletedByName}
											disabled={appt.locked}
											isAdmin={isAdmin}
											showMarkComplete={config.data?.showMarkComplete ?? true}
										/>
										{isAdmin && tab === "active" && (
											<Button
												disabled={setLocked.isPending}
												onClick={() =>
													setLocked.mutate({
														appointmentId: appt.id,
														locked: !appt.lockedByAdmin,
													})
												}
												size="sm"
												variant="ghost"
											>
												{appt.lockedByAdmin
													? "Remove from Queue"
													: "Send to Queue"}
											</Button>
										)}
										{isAdmin && (
											<Button
												disabled={
													tab === "archived"
														? unarchiveRow.isPending
														: archiveRow.isPending
												}
												onClick={() =>
													tab === "archived"
														? unarchiveRow.mutate({ appointmentId: appt.id })
														: archiveRow.mutate({ appointmentId: appt.id })
												}
												size="sm"
												variant="ghost"
											>
												{tab === "archived" ? "Restore" : "Archive"}
											</Button>
										)}
									</div>
								</div>
							</Fragment>
						);
					})}
				</div>
			</div>

			{/* Desktop table layout */}
			<div className="hidden w-full overflow-x-auto sm:block">
				{count}
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Appointment Date</TableHead>
							<TableHead>Client</TableHead>
							<TableHead className="w-[240px]">Note</TableHead>
							<TableHead>Last Task</TableHead>
							<TooltipProvider>
								<Tooltip>
									<TooltipTrigger asChild>
										<TableHead>Due Date</TableHead>
									</TooltipTrigger>
									<TooltipContent>
										{config.data?.dueDateWeeks} weeks from appointment date or
										last task date if it exists, overrideable
									</TooltipContent>
								</Tooltip>
							</TooltipProvider>
							<TableHead>Complete</TableHead>
							{isAdmin && <TableHead />}
						</TableRow>
					</TableHeader>
					<TableBody>
						{appointments.map((appt, i) => {
							const isOverdue = isDue(appt.effectiveDueDate, new Date());
							const header = groupHeader(i);
							const isCompleted = !!appt.reportCompletedAt;
							const isLocked = appt.locked || (isAdmin && appt.lockedByAdmin);
							const redRow = isAdmin && (isCompleted || isOverdue);

							return (
								<Fragment key={appt.id}>
									{header && (
										<TableRow className="bg-muted/40 hover:bg-muted/40">
											<TableCell
												className="py-1.5 text-xs font-medium text-muted-foreground"
												colSpan={isAdmin ? 7 : 6}
											>
												{header.label} ({header.count})
											</TableCell>
										</TableRow>
									)}
									<TableRow
										className={cn(
											redRow && "bg-destructive/10 hover:bg-destructive/15",
											isCompleted && "line-through opacity-60",
											isLocked && "opacity-50",
											matchClass(appt.id),
										)}
										data-appt-id={appt.id}
									>
										<TableCell className="whitespace-nowrap">
											{formatInBusinessTime(appt.startTime, "MMM d, yyyy")}
										</TableCell>
										<TableCell>
											<ClientNameCell
												hash={appt.clientHash}
												name={appt.clientFullName}
											/>
										</TableCell>
										<TableCell className="w-[240px]">
											<AppointmentNoteCell
												appointmentId={appt.id}
												disabled={appt.locked}
												initialContent={
													typeof appt.noteContent === "string"
														? appt.noteContent
														: null
												}
												isAdmin={isAdmin}
											/>
										</TableCell>
										<TableCell>
											<LastTaskDateCell
												appointmentId={appt.id}
												date={
													appt.lastTaskCompletedDate
														? (dateOnlyToLocalDate(
																appt.lastTaskCompletedDate,
															) ?? null)
														: null
												}
												fallbackDate={
													toBusinessZonedTime(appt.startTime) ?? null
												}
												isAdmin={isAdmin}
												sendLabel={sendLabel}
											/>
										</TableCell>
										<TableCell>
											<div className="flex items-center gap-2">
												<DueDateCell
													appointmentId={appt.id}
													dueDateOverride={
														appt.dueDateOverride
															? (dateOnlyToLocalDate(appt.dueDateOverride) ??
																null)
															: null
													}
													effectiveDueDate={appt.effectiveDueDate}
													isAdmin={isAdmin}
												/>
											</div>
										</TableCell>
										<TableCell>
											<ReportCompleteButton
												appointmentId={appt.id}
												completedAt={appt.reportCompletedAt}
												completedByName={appt.reportCompletedByName}
												disabled={appt.locked}
												isAdmin={isAdmin}
												showMarkComplete={config.data?.showMarkComplete ?? true}
											/>
										</TableCell>
										{isAdmin && (
											<TableCell>
												{tab === "active" && (
													<Button
														disabled={setLocked.isPending}
														onClick={() =>
															setLocked.mutate({
																appointmentId: appt.id,
																locked: !appt.lockedByAdmin,
															})
														}
														size="sm"
														variant="ghost"
													>
														{appt.lockedByAdmin
															? "Remove from Queue"
															: "Send to Queue"}
													</Button>
												)}
												{tab === "archived" ? (
													<Button
														disabled={unarchiveRow.isPending}
														onClick={() =>
															unarchiveRow.mutate({ appointmentId: appt.id })
														}
														size="sm"
														variant="ghost"
													>
														Restore
													</Button>
												) : (
													<Button
														disabled={archiveRow.isPending}
														onClick={() =>
															archiveRow.mutate({ appointmentId: appt.id })
														}
														size="sm"
														variant="ghost"
													>
														Archive
													</Button>
												)}
											</TableCell>
										)}
									</TableRow>
								</Fragment>
							);
						})}
					</TableBody>
				</Table>
			</div>
		</>
	);
}
