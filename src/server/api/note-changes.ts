import type { JSONContent } from "@tiptap/core";
import { diffValues } from "~/server/api/audit";

function nodeText(node: JSONContent): string {
	return node.text ?? (node.content ?? []).map(nodeText).join("");
}

/** The text of each top-level block (paragraph, heading, list, ...), so edits diff by block. */
function blockTexts(doc: JSONContent | null | undefined): string[] {
	return (doc?.content ?? []).map(nodeText).filter((text) => text !== "");
}

/** True when two stored note bodies (TipTap JSON or plain text) are identical. */
export function sameNoteContent(a: unknown, b: unknown) {
	return JSON.stringify(a) === JSON.stringify(b);
}

const HISTORY_MERGE_WINDOW_MS = 5 * 60 * 1000;

/**
 * True when an edit should copy the previous version into history. Edits by the
 * same person within five minutes of their last save squash into one entry.
 */
export function shouldSnapshotHistory(
	current: { updatedBy: string | null; updatedAt: Date | null },
	editorEmail: string | null | undefined,
) {
	if (!current.updatedAt || current.updatedBy !== editorEmail) return true;
	return (
		Date.now() - new Date(current.updatedAt).getTime() >=
		HISTORY_MERGE_WINDOW_MS
	);
}

/** Only what an edit changed: the title from/to and the blocks added or removed. */
export function noteChanges(
	before: { content: JSONContent | null; title: string | null },
	after: { content: JSONContent | null; title: string | null },
) {
	return {
		title: diffValues(before.title, after.title),
		blocks: diffValues(blockTexts(before.content), blockTexts(after.content)),
	};
}
