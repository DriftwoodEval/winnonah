"use client";

import { DoorOpen, LogOut } from "lucide-react";
import { api } from "~/trpc/react";
import {
	type CheckInStage,
	CheckInStages,
	useCheckInMutationOptions,
} from "./CheckInOutControl";

export interface EvaluatorCheckinData {
	arrivedAt: Date | null;
	arrivedBy: string | null;
	leftAt: Date | null;
	leftBy: string | null;
}

interface EvaluatorCheckInOutControlProps extends EvaluatorCheckinData {
	evaluatorNpi: number;
	date: string;
	compact?: boolean;
	// Shows logged times only: no buttons, no edit dialog.
	readOnly?: boolean;
}

export function EvaluatorCheckInOutControl({
	evaluatorNpi,
	date,
	compact,
	readOnly,
	arrivedAt,
	leftAt,
}: EvaluatorCheckInOutControlProps) {
	const utils = api.useUtils();
	const options = useCheckInMutationOptions(() => {
		void utils.appointments.getDayAhead.invalidate();
		void utils.appointments.getEvaluatorCheckins.invalidate();
	});
	const save = {
		arrived: api.appointments.evaluatorArrive.useMutation(
			options("log arrival"),
		),
		left: api.appointments.evaluatorDepart.useMutation(
			options("log departure"),
		),
	};
	const undo = api.appointments.undoLastEvaluatorCheckinStep.useMutation(
		options("undo"),
	);

	const now = new Date();
	const stages: CheckInStage<keyof typeof save>[] = [
		{
			kind: "arrived",
			label: "In for the day",
			icon: DoorOpen,
			at: arrivedAt,
			defaultAt: now,
		},
		{
			kind: "left",
			label: "Out for the day",
			icon: LogOut,
			at: leftAt,
			defaultAt: now,
		},
	];

	return (
		<CheckInStages
			compact={compact}
			isPending={Object.values(save).some((m) => m.isPending) || undo.isPending}
			onSave={(kind, occurredAt) =>
				save[kind].mutateAsync({ evaluatorNpi, date, occurredAt })
			}
			onUndo={() => undo.mutateAsync({ evaluatorNpi, date })}
			readOnly={readOnly}
			stages={stages}
		/>
	);
}
