import type { JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import { noteChanges, shouldSnapshotHistory } from "./note-changes";

const doc = (...paragraphs: string[]): JSONContent => ({
	type: "doc",
	content: paragraphs.map((text) => ({
		type: "paragraph",
		content: [{ type: "text", text }],
	})),
});

describe("noteChanges", () => {
	it("logs only the added and removed blocks, not the whole note", () => {
		const changes = noteChanges(
			{ content: doc("one", "two"), title: "T" },
			{ content: doc("one", "three"), title: "T" },
		);
		expect(changes.title).toBeUndefined();
		expect(changes.blocks).toEqual({ added: ["three"], removed: ["two"] });
	});

	it("logs a title change as from/to", () => {
		const changes = noteChanges(
			{ content: doc("a"), title: "Old" },
			{ content: doc("a"), title: "New" },
		);
		expect(changes.title).toEqual({ from: "Old", to: "New" });
		expect(changes.blocks).toBeUndefined();
	});
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60 * 1000);

describe("shouldSnapshotHistory", () => {
	it("squashes a quick re-edit by the same person", () => {
		const current = { updatedBy: "a@x.com", updatedAt: minutesAgo(2) };
		expect(shouldSnapshotHistory(current, "a@x.com")).toBe(false);
	});

	it("snapshots after the merge window", () => {
		const current = { updatedBy: "a@x.com", updatedAt: minutesAgo(6) };
		expect(shouldSnapshotHistory(current, "a@x.com")).toBe(true);
	});

	it("snapshots when someone else edits", () => {
		const current = { updatedBy: "a@x.com", updatedAt: minutesAgo(1) };
		expect(shouldSnapshotHistory(current, "b@x.com")).toBe(true);
	});

	it("snapshots when the last save time is unknown", () => {
		const current = { updatedBy: "a@x.com", updatedAt: null };
		expect(shouldSnapshotHistory(current, "a@x.com")).toBe(true);
	});
});
