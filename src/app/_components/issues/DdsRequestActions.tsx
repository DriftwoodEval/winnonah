"use client";

import { ClientSearchAndAdd } from "@components/clients/ClientSearchAndAdd";
import { Redact } from "@components/redaction/Redact";
import { ResponsiveDialog } from "@components/shared/ResponsiveDialog";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { Textarea } from "@ui/textarea";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { ClientWithIssueInfo } from "~/lib/models";
import { api } from "~/trpc/react";

/**
 * The completed fax PDF for a request, cached per selected file so reopening
 * the dialog is instant. A failed build throws the service's error message.
 */
const ddsPreviewQuery = (
	requestId: number,
	fileId: string | null | undefined,
	coverNote: string | null | undefined,
) => ({
	queryKey: ["dds-preview", requestId, fileId, coverNote],
	staleTime: 10 * 60 * 1000,
	queryFn: async () => {
		const res = await fetch(`/api/dds-preview/${requestId}`);
		if (!res.ok) throw new Error(await res.text());
		return res.blob();
	},
});

export const DDS_REQUESTS_DESCRIPTION =
	"Disability Determination Services faxes asking for a psychological evaluation. Click a row to see the fax that would be sent, then approve or deny it. In the same window you can change the client, pick a different PDF, or send just the cover page with a note.";

/**
 * Changes who the request is for and what gets faxed after the cover page:
 * another PDF from the client's Drive folder, or nothing but a typed note at
 * the bottom of the cover page. Saving a PDF or note calls onDone.
 */
function ChangeForm({
	client,
	requestId,
	onDone,
}: {
	client: ClientWithIssueInfo;
	requestId: number;
	onDone: () => void;
}) {
	const utils = api.useUtils();
	const [note, setNote] = useState(client.ddsCoverNote ?? "");
	const pdfs = api.ddsQueue.listClientPdfs.useQuery(
		{ clientId: client.id },
		{ enabled: !client.ddsUnmatched },
	);
	const saved = {
		onSuccess: async () => {
			await utils.clients.getDdsRequests.invalidate();
			onDone();
		},
		onError: (error: { message: string }) => toast.error(error.message),
	};
	const setFile = api.ddsQueue.setFile.useMutation(saved);
	const setCoverNote = api.ddsQueue.setCoverNote.useMutation(saved);
	// Stays on this form after a swap so staff can check the auto-picked file or choose another.
	const setClient = api.ddsQueue.setClient.useMutation({
		onSuccess: async () => {
			setNote("");
			await utils.clients.getDdsRequests.invalidate();
		},
		onError: (error) => toast.error(error.message),
	});
	const isPending =
		setFile.isPending || setCoverNote.isPending || setClient.isPending;

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-col gap-2">
				<p className="text-sm font-medium">
					{client.ddsUnmatched
						? "Open the fax, then pick the client it names"
						: "Wrong client? Pick the right one"}
				</p>
				<ClientSearchAndAdd
					addButtonLabel="Use"
					excludeIds={client.ddsUnmatched ? [] : [client.id]}
					isAdding={setClient.isPending}
					onAdd={(picked) =>
						setClient.mutate({ id: requestId, clientId: picked.id })
					}
				/>
			</div>
			{!client.ddsUnmatched && (
				<>
					<div className="flex flex-col gap-2">
						<p className="text-sm font-medium">
							Send a PDF from the client's Drive folder after the cover page
						</p>
						{pdfs.isLoading ? (
							<p className="text-sm text-muted-foreground">Loading PDFs...</p>
						) : pdfs.data?.length ? (
							<Select
								disabled={isPending}
								onValueChange={(fileId) => {
									const file = pdfs.data?.find((pdf) => pdf.id === fileId);
									if (file) {
										setFile.mutate({
											id: requestId,
											fileId: file.id,
											fileName: file.name,
										});
									}
								}}
							>
								<SelectTrigger>
									<SelectValue placeholder="Select a PDF (newest first)" />
								</SelectTrigger>
								<SelectContent>
									{pdfs.data.map((pdf) => (
										<SelectItem key={pdf.id} value={pdf.id}>
											{pdf.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : (
							<p className="text-sm text-muted-foreground italic">
								No PDFs found in this client's Drive folder.
							</p>
						)}
					</div>
					<div className="flex flex-col gap-2">
						<p className="text-sm font-medium">
							Or send the cover page only, with a note
						</p>
						<Textarea
							onChange={(event) => setNote(event.target.value)}
							placeholder="Text to print at the bottom of the cover page"
							value={note}
						/>
						<Button
							className="self-end"
							disabled={!note.trim() || isPending}
							onClick={() => setCoverNote.mutate({ id: requestId, note })}
							size="sm"
						>
							Save note and review
						</Button>
					</div>
				</>
			)}
		</div>
	);
}

/**
 * The popup for one DDS request: the fax as it would be sent, with Approve,
 * Deny and a way to change the client, PDF or note. An unmatched request only
 * offers the incoming fax and a client picker until a client is chosen.
 */
export function DdsRequestDialog({
	client,
	onClose,
}: {
	client: ClientWithIssueInfo;
	onClose: () => void;
}) {
	const utils = api.useUtils();
	const [changing, setChanging] = useState(false);
	const requestId = client.ddsRequestId;
	const fileId = client.ddsFileId;
	const coverNote = client.ddsCoverNote;
	// With no PDF or note chosen the preview is the unsigned cover page alone:
	// staff see it but must pick the evaluation to append before approving.
	const hasChoice = Boolean(fileId || coverNote);
	const unmatched = client.ddsUnmatched;
	const preview = useQuery({
		...ddsPreviewQuery(requestId ?? 0, fileId, coverNote),
		enabled: requestId !== undefined && !unmatched,
	});
	const decide = api.ddsQueue.decide.useMutation({
		onSuccess: async () => {
			await utils.clients.getDdsRequests.invalidate();
			onClose();
		},
		onError: (error) => toast.error(error.message),
	});

	// A failed build would render the error body inside the iframe, so the PDF
	// is only embedded once the query has a good blob.
	const [pdfUrl, setPdfUrl] = useState<string>();
	useEffect(() => {
		// Drop the old PDF while a changed request rebuilds, so Approve can't
		// go out against a fax that is no longer the one shown.
		if (!preview.data) {
			setPdfUrl(undefined);
			return;
		}
		const objectUrl = URL.createObjectURL(preview.data);
		setPdfUrl(objectUrl);
		return () => URL.revokeObjectURL(objectUrl);
	}, [preview.data]);

	if (requestId === undefined) return null;

	const deny = (
		<Button
			disabled={decide.isPending}
			onClick={() => decide.mutate({ id: requestId, status: "denied" })}
			variant="ghost"
		>
			Deny
		</Button>
	);

	return (
		<ResponsiveDialog
			className="sm:max-w-5xl"
			open
			setOpen={(open) => !open && onClose()}
			title={<Redact>{client.fullName}</Redact>}
		>
			<div className="flex flex-col gap-3">
				{unmatched ? (
					<>
						<p className="text-sm">
							No client could be matched to this fax.{" "}
							<a
								className="underline"
								href={`/api/fax-categorization/${client.ddsFaxDriveFileId}`}
								rel="noreferrer"
								target="_blank"
							>
								Open the fax
							</a>
						</p>
						<ChangeForm
							client={client}
							onDone={() => setChanging(false)}
							requestId={requestId}
						/>
						<div className="flex justify-end">{deny}</div>
					</>
				) : (
					<>
						<p className="text-sm text-muted-foreground">
							<Link className="underline" href={`/clients/${client.hash}`}>
								Open client page
							</Link>
						</p>
						{!hasChoice && (
							<p className="text-sm">
								No psychological evaluation was found for this client. This is
								the cover page alone. Choose Change client, PDF or note to pick
								a PDF to send after it, or to send the cover page with a note.
							</p>
						)}
						{/* The fax stays on screen beside the change form. */}
						<div className="flex flex-col gap-3 md:flex-row">
							<div className="min-w-0 flex-1">
								{preview.error ? (
									<p className="text-sm text-destructive">
										{preview.error.message}
									</p>
								) : pdfUrl ? (
									<iframe
										className="h-[70vh] w-full rounded border"
										src={pdfUrl}
										title="Completed DDS fax"
									/>
								) : (
									<p className="text-sm text-muted-foreground">
										Building the fax...
									</p>
								)}
							</div>
							{changing && (
								<div className="w-full shrink-0 md:w-80">
									<ChangeForm
										client={client}
										onDone={() => setChanging(false)}
										requestId={requestId}
									/>
								</div>
							)}
						</div>
						<div className="flex flex-wrap justify-end gap-2">
							{deny}
							<Button onClick={() => setChanging(!changing)} variant="outline">
								{changing ? "Hide changes" : "Change client, PDF or note"}
							</Button>
							<Button
								disabled={!hasChoice || !pdfUrl || decide.isPending}
								onClick={() =>
									decide.mutate({ id: requestId, status: "approved" })
								}
							>
								Approve and send
							</Button>
						</div>
					</>
				)}
			</div>
		</ResponsiveDialog>
	);
}
