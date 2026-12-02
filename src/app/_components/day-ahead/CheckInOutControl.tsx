"use client";

import {
	ResponsiveDialog,
	useResponsiveDialog,
} from "@components/shared/ResponsiveDialog";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { format } from "date-fns";
import { DoorOpen, LogIn, LogOut, type LucideIcon, Undo2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
	businessZonedTimeToUtcInstant,
	formatInBusinessTime,
	toBusinessZonedTime,
} from "~/lib/utils";
import { api } from "~/trpc/react";

export interface CheckinData {
	arrivedAt: Date | null;
	arrivedBy: string | null;
	startedAt: Date | null;
	startedBy: string | null;
	leftAt: Date | null;
	leftBy: string | null;
}

interface CheckInOutControlProps extends CheckinData {
	appointmentId: string;
	startTime: Date;
	endTime: Date;
	isToday: boolean;
	compact?: boolean;
	// Shows logged times only: no buttons, no edit dialog.
	readOnly?: boolean;
}

function formatClock(date: Date) {
	return formatInBusinessTime(date, "h:mm a");
}

export interface CheckInStage<K extends string> {
	kind: K;
	label: string;
	icon: LucideIcon;
	at: Date | null;
	// Prefilled in the dialog when the stage isn't logged yet.
	defaultAt: Date;
	// Shown in the dialog subtitle when set.
	scheduledAt?: Date;
}

// Errors are toasted by each mutation's onError; the dialog just stays open.
const ignoreError = () => {};

/**
 * A row of check-in stages, each logged in order. An unlogged stage is a button,
 * a logged one is a time badge; either opens a dialog to set its time. The last
 * logged stage's dialog can also undo it.
 */
export function CheckInStages<K extends string>({
	stages,
	compact,
	readOnly,
	isPending,
	onSave,
	onUndo,
	children,
}: {
	stages: CheckInStage<K>[];
	compact?: boolean;
	readOnly?: boolean;
	isPending: boolean;
	onSave: (kind: K, occurredAt: Date) => Promise<unknown>;
	onUndo: () => Promise<unknown>;
	// Extra badges after the stages.
	children?: ReactNode;
}) {
	const dialog = useResponsiveDialog();
	const [openIndex, setOpenIndex] = useState(0);
	// The calendar day is fixed when the dialog opens; only the time of day
	// can be edited, so this never changes while the dialog is open.
	const [entryDate, setEntryDate] = useState<Date>(new Date());
	const [timeValue, setTimeValue] = useState("00:00");

	const openStage = stages[openIndex];
	const lastLoggedIndex = stages.findLastIndex((stage) => stage.at);

	const openDialog = (index: number) => {
		const stage = stages[index];
		if (!stage) return;
		const wallClock =
			toBusinessZonedTime(stage.at ?? stage.defaultAt) ?? new Date();
		setOpenIndex(index);
		setEntryDate(wallClock);
		setTimeValue(format(wallClock, "HH:mm"));
		dialog.openDialog();
	};

	const closeWhenDone = (pending: Promise<unknown>) =>
		pending.then(() => dialog.closeDialog(), ignoreError);

	const submitDialog = () => {
		const [hours, minutes] = timeValue.split(":").map(Number);
		if (!openStage || hours === undefined || minutes === undefined) return;
		const combined = new Date(entryDate);
		combined.setHours(hours, minutes, 0, 0);
		void closeWhenDone(
			onSave(openStage.kind, businessZonedTimeToUtcInstant(combined)),
		);
	};

	if (readOnly && !stages[0]?.at) return null;

	const badgeClass = `${compact ? "h-5 px-1.5 text-[10px]" : "h-5 px-1.5 text-xs"} inline-flex items-center gap-1 rounded-md border bg-secondary text-secondary-foreground`;

	return (
		<>
			<div className="flex shrink-0 flex-wrap items-center gap-1">
				{stages.map(({ kind, label, icon: Icon, at }, i) => {
					if (!at) {
						const prevDone = i === 0 || stages[i - 1]?.at;
						if (!prevDone || readOnly) return null;
						return (
							<Button
								className={compact ? "h-6 px-2 text-xs" : "h-7 px-2.5 text-xs"}
								key={kind}
								onClick={() => openDialog(i)}
								size="sm"
								variant="outline"
							>
								<Icon className="h-3 w-3" />
								{label}
							</Button>
						);
					}
					if (readOnly) {
						return (
							<span className={badgeClass} key={kind}>
								<Icon className="h-2.5 w-2.5" />
								{formatClock(at)}
							</span>
						);
					}
					return (
						<button
							className={`${badgeClass} transition-colors hover:opacity-80`}
							key={kind}
							onClick={() => openDialog(i)}
							type="button"
						>
							<Icon className="h-2.5 w-2.5" />
							{formatClock(at)}
						</button>
					);
				})}
				{children}
			</div>

			{!readOnly && openStage && (
				<ResponsiveDialog
					description={
						openStage.scheduledAt
							? `${format(entryDate, "MMM d")}, scheduled for ${formatClock(openStage.scheduledAt)}`
							: format(entryDate, "MMM d")
					}
					open={dialog.open}
					setOpen={dialog.setOpen}
					title={openStage.label}
				>
					<div className="flex w-full min-w-72 flex-col gap-4 py-2">
						<div className="flex flex-col gap-1.5">
							<Label>Time</Label>
							<Input
								onChange={(e) => setTimeValue(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										submitDialog();
									}
								}}
								type="time"
								value={timeValue}
							/>
						</div>

						<div className="flex items-center justify-between gap-2">
							{openIndex === lastLoggedIndex ? (
								<Button
									disabled={isPending}
									onClick={() => void closeWhenDone(onUndo())}
									type="button"
									variant="outline"
								>
									<Undo2 className="h-3.5 w-3.5" />
									Back a step
								</Button>
							) : (
								<div />
							)}
							<div className="flex gap-2">
								<Button
									onClick={() => dialog.closeDialog()}
									type="button"
									variant="ghost"
								>
									Cancel
								</Button>
								<Button
									disabled={isPending}
									onClick={submitDialog}
									type="button"
								>
									Save
								</Button>
							</div>
						</div>
					</div>
				</ResponsiveDialog>
			)}
		</>
	);
}

// Success refetches the day views; failure shows a toast.
export function useCheckInMutationOptions(invalidate: () => void) {
	return (failure: string) => ({
		onSuccess: invalidate,
		onError: (error: { message: string }) =>
			toast.error(`Couldn't ${failure}`, { description: error.message }),
	});
}

export function CheckInOutControl({
	appointmentId,
	startTime,
	endTime,
	isToday,
	compact,
	readOnly,
	arrivedAt,
	startedAt,
	leftAt,
}: CheckInOutControlProps) {
	const utils = api.useUtils();
	const options = useCheckInMutationOptions(() => {
		void utils.appointments.getDayAhead.invalidate();
		void utils.appointments.getByClientId.invalidate();
		void utils.appointments.getCalendarRange.invalidate();
	});
	const save = {
		arrived: api.appointments.arrive.useMutation(options("log arrival")),
		started: api.appointments.start.useMutation(options("log start")),
		left: api.appointments.depart.useMutation(options("log departure")),
	};
	const undo = api.appointments.undoLastCheckinStep.useMutation(
		options("undo"),
	);

	// Today defaults to now; another day defaults to the scheduled time.
	const now = new Date();
	const stages: CheckInStage<keyof typeof save>[] = [
		{
			kind: "arrived",
			label: "Arrived",
			icon: DoorOpen,
			at: arrivedAt,
			scheduledAt: startTime,
			defaultAt: isToday ? now : startTime,
		},
		{
			kind: "started",
			label: "Started",
			icon: LogIn,
			at: startedAt,
			scheduledAt: startTime,
			defaultAt: isToday ? now : startTime,
		},
		{
			kind: "left",
			label: "Left",
			icon: LogOut,
			at: leftAt,
			scheduledAt: endTime,
			defaultAt: isToday ? now : endTime,
		},
	];

	return (
		<CheckInStages
			compact={compact}
			isPending={Object.values(save).some((m) => m.isPending) || undo.isPending}
			onSave={(kind, occurredAt) =>
				save[kind].mutateAsync({ appointmentId, occurredAt })
			}
			onUndo={() => undo.mutateAsync({ appointmentId })}
			readOnly={readOnly}
			stages={stages}
		>
			{startedAt && leftAt && !compact && (
				<Badge className="h-5 px-1.5 text-[10px]" variant="outline">
					Actual: {Math.round((leftAt.getTime() - startedAt.getTime()) / 60000)}{" "}
					min
				</Badge>
			)}
		</CheckInStages>
	);
}
