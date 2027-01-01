import { describe, expect, it } from "vitest";
import { issueListEntries, sortNotesOnlyClients } from "./issue-clients";
import type { IssueListData } from "./issue-counts";

/** Only the fields the entries are built from matter here. */
const asData = (data: unknown) => data as IssueListData;

describe("issueListEntries", () => {
	it("keeps list order and carries the row's extra text", () => {
		const data = asData({
			dropList: [
				{
					hash: "b",
					fullName: "Bea",
					additionalInfo: "Qs pending",
					initialFailureDate: "2026-11-02",
				},
				{ hash: "a", fullName: "Abe" },
			],
		});
		const entries = issueListEntries("dropList", data);
		expect(entries.map((e) => e.hash)).toEqual(["b", "a"]);
		expect(entries[0]?.meta).toEqual(["Qs pending", "first failed 11/2/26"]);
	});

	it("lists a client once when several rows are theirs", () => {
		const [a, b, c] = ["a", "b", "c"].map((hash) => ({ hash, fullName: hash }));
		const data = asData({
			duplicateNames: [
				{
					name: "x",
					pairs: [
						{ clientA: a, clientB: b },
						{ clientA: a, clientB: c },
						{ clientA: b, clientB: c },
					],
				},
			],
		});
		expect(issueListEntries("duplicateNames", data).map((e) => e.hash)).toEqual(
			["a", "b", "c"],
		);
	});

	it("leaves out rows with no client page", () => {
		const data = asData({
			ddsRequests: [
				{ hash: "fax", fullName: "Unmatched client", ddsUnmatched: true },
				{ hash: "a", fullName: "Abe" },
			],
			punchlist: { duplicateIdClients: [{ "Client Name": "No record" }] },
		});
		expect(issueListEntries("ddsRequests", data).map((e) => e.hash)).toEqual([
			"a",
		]);
		expect(issueListEntries("punchlistDuplicateIds", data)).toEqual([]);
	});

	it("is empty until the data loads", () => {
		expect(issueListEntries("dd4", {})).toEqual([]);
	});
});

describe("sortNotesOnlyClients", () => {
	it("puts clients with a suggested match first and keeps the rest in order", () => {
		const clients = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
		const suggestions = [
			{ notesOnlyClient: { id: 4 } },
			{ notesOnlyClient: { id: 2 } },
		];
		expect(sortNotesOnlyClients(clients, suggestions).map((c) => c.id)).toEqual(
			[2, 4, 1, 3],
		);
	});
});
