import { describe, expect, it } from "vitest";
import {
	type PinnedListEntry,
	pinnedListKey,
	pinnedListPosition,
	pinnedListSchema,
} from "./pinned-list";

const entries: PinnedListEntry[] = ["a", "b", "c"].map((hash) => ({
	hash,
	name: hash,
	chips: [],
	meta: [],
}));

describe("pinnedListSchema", () => {
	it("accepts a known issue list and rejects an unknown one", () => {
		const valid = { kind: "issueList", id: "dd4" };
		expect(pinnedListSchema.parse(valid)).toEqual(valid);
		expect(
			pinnedListSchema.safeParse({ kind: "issueList", id: "nope" }).success,
		).toBe(false);
	});
});

describe("pinnedListKey", () => {
	it("tells an issue list from a dashboard section with the same title", () => {
		expect(pinnedListKey({ kind: "issueList", id: "dropList" })).not.toBe(
			pinnedListKey({ kind: "dashboardSection", title: "Drop List" }),
		);
	});
});

describe("pinnedListPosition", () => {
	it.each([
		["first", "a", null, undefined, "b"],
		["middle", "b", null, "a", "c"],
		["last", "c", null, "b", undefined],
		["never on the list", "x", null, undefined, undefined],
		["left from the start", "x", 0, undefined, "a"],
		["left from the middle", "x", 1, "a", "b"],
		["left from the end", "x", 3, "c", undefined],
		["left a list that shrank further", "x", 9, "c", undefined],
	])(
		"finds the neighbors of a client who is %s",
		(_, hash, lastIndex, prev, next) => {
			const result = pinnedListPosition(entries, hash, lastIndex);
			expect(result.prev?.hash).toBe(prev);
			expect(result.next?.hash).toBe(next);
		},
	);
});
