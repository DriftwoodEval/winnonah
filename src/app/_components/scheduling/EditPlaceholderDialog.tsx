"use client";

import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@ui/dialog";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Textarea } from "@ui/textarea";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "~/trpc/react";

// The marker the appointment sync uses to tell a hold from a real event. The
// dialog shows it as a fixed badge and always writes it back.
const MARKER = "plchldr";

// The generated tail of a title: the DA/EVAL type, the evaluation type and the
// [LOC-TYPE] office tag. The greedy name group makes the last DA/EVAL word
// start the tail.
const LOCKED_TAIL_RE = /^(.*)\s+((?:DAEVAL|EVAL|DA)(?:\s.*)?)$/;

/**
 * Edits a placeholder's calendar event title and description. The event is
 * loaded live so changes made in Google Calendar show up here. The marker is
 * not editable; the server also rejects a title that lacks it.
 */
export function EditPlaceholderDialog({
	appointmentId,
	onClose,
	onSaved,
}: {
	appointmentId: string | null;
	onClose: () => void;
	onSaved: () => void;
}) {
	return (
		<Dialog onOpenChange={(open) => !open && onClose()} open={!!appointmentId}>
			<DialogContent>
				{appointmentId && (
					<EditForm
						appointmentId={appointmentId}
						key={appointmentId}
						onClose={onClose}
						onSaved={onSaved}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

function EditForm({
	appointmentId,
	onClose,
	onSaved,
}: {
	appointmentId: string;
	onClose: () => void;
	onSaved: () => void;
}) {
	const details = api.schedulingHelper.getPlaceholderDetails.useQuery(
		{ appointmentId },
		{ refetchOnWindowFocus: false, staleTime: 0, gcTime: 0 },
	);
	// Null until the user types, so the form shows the loaded values meanwhile.
	const [title, setTitle] = useState<string | null>(null);
	const [description, setDescription] = useState<string | null>(null);

	const update = api.schedulingHelper.updatePlaceholderDetails.useMutation({
		onSuccess: () => {
			toast.success("Placeholder updated");
			onSaved();
			onClose();
		},
		onError: (error) => {
			toast.error("Failed to update placeholder", {
				description: error.message,
			});
		},
	});

	// A title that starts with the marker edits only the client name between
	// the marker and the generated tail. Any other title (the marker was moved
	// in Google Calendar) stays fully editable and the server checks it.
	const loadedTitle = details.data?.title ?? "";
	const markerFixed = loadedTitle.startsWith(`${MARKER} `);
	const afterMarker = markerFixed
		? loadedTitle.slice(MARKER.length + 1)
		: loadedTitle;
	const tailMatch = markerFixed ? LOCKED_TAIL_RE.exec(afterMarker) : null;
	const loadedText = tailMatch?.[1] ?? afterMarker;
	const lockedTail = tailMatch?.[2] ?? "";
	const shownTitle = title ?? loadedText;
	const shownDescription = description ?? details.data?.description ?? "";
	const dirty = title !== null || description !== null;

	return (
		<>
			<DialogHeader>
				<DialogTitle>Edit placeholder</DialogTitle>
				<DialogDescription>
					Changes are written to the Google Calendar event.
				</DialogDescription>
			</DialogHeader>
			{details.isError ? (
				<p className="text-sm text-destructive">{details.error.message}</p>
			) : (
				<div className="space-y-3">
					<div className="space-y-1.5">
						<Label htmlFor="placeholder-title">Title</Label>
						<div className="flex flex-wrap items-center gap-2">
							{markerFixed && <Badge variant="secondary">{MARKER}</Badge>}
							<Input
								className="min-w-40 flex-1"
								disabled={details.isLoading}
								id="placeholder-title"
								maxLength={255 - MARKER.length - lockedTail.length - 2}
								onChange={(e) => setTitle(e.target.value)}
								value={shownTitle}
							/>
							{lockedTail && <Badge variant="secondary">{lockedTail}</Badge>}
						</div>
					</div>
					<div className="space-y-1.5">
						<Label htmlFor="placeholder-description">Description</Label>
						<Textarea
							disabled={details.isLoading}
							id="placeholder-description"
							onChange={(e) => setDescription(e.target.value)}
							rows={6}
							value={shownDescription}
						/>
					</div>
				</div>
			)}
			<DialogFooter>
				<Button onClick={onClose} variant="outline">
					Cancel
				</Button>
				<Button
					disabled={!dirty || !shownTitle.trim() || update.isPending}
					onClick={() =>
						update.mutate({
							appointmentId,
							baseTitle: loadedTitle,
							baseDescription: details.data?.description ?? "",
							title:
								title === null
									? undefined
									: markerFixed
										? [MARKER, title.trim(), lockedTail]
												.filter(Boolean)
												.join(" ")
										: title,
							description: description ?? undefined,
						})
					}
				>
					Save
				</Button>
			</DialogFooter>
		</>
	);
}
