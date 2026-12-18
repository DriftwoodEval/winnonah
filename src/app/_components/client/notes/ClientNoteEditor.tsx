import { NoteHistory } from "@components/shared/NoteHistory";
import { ResponsiveDialog } from "@components/shared/ResponsiveDialog";
import { RichTextEditor } from "@components/shared/RichTextEditor";
import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Skeleton } from "@ui/skeleton";
import { debounce } from "es-toolkit/function";
import { isEqual } from "es-toolkit/predicate";
import { History } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import { logger } from "~/lib/logger";
import { isServerUnavailableError } from "~/lib/utils";
import { api } from "~/trpc/react";

const log = logger.child({ module: "ClientNoteEditor" });

// Autosave runs in the background, so it regularly fires during brief backend
// blips (deploys, health-check flaps) when the proxy serves an HTML error page.
// Keep retrying those transient failures until the save goes through.
const retryOnServerUnavailable = (_failureCount: number, error: unknown) =>
	isServerUnavailableError(error);
const retryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 15000);

function describeSaveError(error: { message: string }) {
	return isServerUnavailableError(error)
		? "The server is temporarily unreachable. Your note will save automatically once the connection is back. We'll keep retrying until it saves. Keep this page open."
		: String(error.message);
}

interface ClientNoteEditorProps {
	clientId: number;
	readOnly?: boolean;
}

export function ClientNoteEditor({
	clientId,
	readOnly,
}: ClientNoteEditorProps) {
	const can = useCheckPermission();
	const canNote = can("clients:notes");

	const utils = api.useUtils();

	const { data: note, isLoading } = api.notes.getNoteByClientId.useQuery(
		clientId,
		{
			enabled: !!clientId,
			refetchInterval: POLL_INTERVAL_MS,
		},
	);

	api.notes.onNoteUpdate.useSubscription(clientId, {
		enabled: !!clientId,
		onData: (updatedNote) => {
			utils.notes.getNoteByClientId.setData(clientId, updatedNote);
		},
	});

	const [localTitle, setLocalTitle] = useState(note?.title ?? "");
	const [localContent, setLocalContent] = useState(note?.contentJson ?? "");
	const isTyping = useRef(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: we exclude localTitle from deps to avoid loops, we only care when note updates
	useEffect(() => {
		if (note?.title && note.title !== localTitle && !isTyping.current) {
			setLocalTitle(note.title);
		}
	}, [note?.title]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: We exclude localContent from deps to avoid loops, we only care when note updates
	useEffect(() => {
		if (
			note?.contentJson &&
			!isEqual(note.contentJson, localContent) &&
			!isTyping.current
		) {
			setLocalContent(note.contentJson);
		}
	}, [note?.contentJson]);

	const updateNoteMutation = api.notes.updateNote.useMutation({
		retry: retryOnServerUnavailable,
		retryDelay,
		onSettled: () => {
			isTyping.current = false;
		},
		onError: (error) => {
			log.error(error, "Failed to update note");
			toast.error("Failed to update note", {
				description: describeSaveError(error),
				duration: 10000,
			});
		},
	});

	const createNoteMutation = api.notes.createNote.useMutation({
		retry: retryOnServerUnavailable,
		retryDelay,
		onSuccess: () => {
			if (clientId) {
				utils.notes.getNoteByClientId.invalidate(clientId);
			}
		},
		onSettled: () => {
			isTyping.current = false;
		},
		onError: (error) => {
			log.error(error, "Failed to create note");
			toast.error("Failed to create note", {
				description: describeSaveError(error),
				duration: 10000,
			});
		},
	});

	// Retries are silent in the mutations themselves, so surface the first failure.
	const saveFailure = updateNoteMutation.failureReason
		? updateNoteMutation
		: createNoteMutation;
	const { failureCount, failureReason } = saveFailure;
	useEffect(() => {
		if (failureCount === 1 && failureReason) {
			log.warn(failureReason, "Note save failed, retrying");
			toast.error("Failed to save note", {
				id: "note-retry",
				description: describeSaveError(failureReason),
				duration: 10000,
			});
		}
	}, [failureCount, failureReason]);

	const stateRef = useRef({
		note,
		updateNoteMutation,
		createNoteMutation,
		clientId,
		canNote,
	});

	useEffect(() => {
		stateRef.current = {
			note,
			updateNoteMutation,
			createNoteMutation,
			clientId,
			canNote,
		};
	});

	const debouncedSaveTitle = useMemo(
		() =>
			debounce((newTitle: string) => {
				const {
					note,
					updateNoteMutation,
					createNoteMutation,
					clientId,
					canNote,
				} = stateRef.current;
				if (!clientId || !canNote) return;

				if (note?.clientId) {
					updateNoteMutation.mutate({
						clientId: note.clientId,
						title: newTitle,
					});
				} else {
					createNoteMutation.mutate({
						clientId,
						title: newTitle,
					});
				}
			}, 1000),
		[],
	);

	const debouncedSaveContent = useMemo(
		() =>
			debounce((editorContent: object) => {
				const {
					note,
					updateNoteMutation,
					createNoteMutation,
					clientId,
					canNote,
				} = stateRef.current;
				if (!clientId || !canNote) return;

				if (note?.clientId) {
					updateNoteMutation.mutate({
						clientId: note.clientId,
						contentJson: editorContent,
					});
				} else {
					createNoteMutation.mutate({
						clientId,
						contentJson: editorContent,
					});
				}
			}, 2000),
		[],
	);

	useEffect(() => {
		return () => {
			// Save on unmount (navigation away from page, browser close, etc.)
			debouncedSaveContent.flush();
			debouncedSaveTitle.flush();
			debouncedSaveContent.cancel();
			debouncedSaveTitle.cancel();
		};
	}, [debouncedSaveContent, debouncedSaveTitle]);

	const historyTrigger = (
		<Button className="cursor-pointer rounded-full" size="icon" variant="ghost">
			<History />
		</Button>
	);

	return (
		<div className="w-full">
			<div className="mb-2 flex items-center justify-between">
				<h4 className="leading-none font-bold">Notes</h4>
				<ResponsiveDialog
					className="max-h-[calc(100vh-4rem)] max-w-2xl overflow-x-hidden overflow-y-scroll sm:max-w-2xl"
					title="Note History"
					trigger={historyTrigger}
				>
					<NoteHistory id={clientId} type="note" />
				</ResponsiveDialog>
			</div>
			{isLoading ? (
				<div className="flex flex-col gap-2">
					<Skeleton className="h-9 w-full rounded-md" />
					<Skeleton className="h-9 w-1/4 rounded-md" />
					<Skeleton className="h-20 w-full rounded-md" key="skeleton-editor" />
				</div>
			) : (
				<div>
					<Input
						autoComplete="off"
						className="mb-3 text-xl placeholder:text-sm disabled:opacity-100 md:text-xl"
						disabled={!canNote || readOnly}
						name="title"
						onChange={(e) => {
							if (!canNote || readOnly) return;
							isTyping.current = true;
							setLocalTitle(e.target.value);
							debouncedSaveTitle(e.target.value);
						}}
						placeholder="Add a title..."
						value={localTitle}
					/>
					<RichTextEditor
						allowImages
						onChange={(content) => {
							isTyping.current = true;
							setLocalContent(content);
							debouncedSaveContent(content);
						}}
						placeholder="Start typing client notes..."
						readonly={!canNote || readOnly}
						value={localContent}
					/>
				</div>
			)}
		</div>
	);
}
