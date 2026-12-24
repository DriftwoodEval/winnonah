import type { Session } from "next-auth";
import { describe, expect, it, vi } from "vitest";

// google.ts pulls in the env and database modules at import time.
vi.mock("~/env", () => ({
	env: { PUNCHLIST_ID: "sheet", PUNCHLIST_RANGE: "PUNCH!A1:Z" },
}));
vi.mock("~/server/db", () => ({ db: {} }));

const sheetsApi = {
	spreadsheets: {
		get: vi.fn(async () => ({
			data: { sheets: [{ properties: { title: "PUNCH", sheetId: 7 } }] },
		})),
		batchUpdate: vi.fn(async (_request: unknown) => ({})),
		values: {
			get: vi.fn(async () => ({
				data: {
					values: [
						["Client Name", "Client ID", "MCS Review Needed"],
						["A", "1", "FALSE"],
					],
				},
			})),
		},
	},
};
vi.mock("@googleapis/sheets", () => ({ sheets: () => sheetsApi }));

const { classifyReviewColor, secondReviewFromCell, updatePunchSecondReview } =
	await import("./google");

describe("secondReviewFromCell", () => {
	it.each([
		{ color: null, ticked: false, needed: false, done: false },
		{ color: null, ticked: true, needed: true, done: false },
		{ color: "red" as const, ticked: false, needed: true, done: false },
		{ color: "green" as const, ticked: true, needed: true, done: true },
		{ color: "green" as const, ticked: false, needed: true, done: true },
	])("reads %o", ({ color, ticked, needed, done }) => {
		expect(secondReviewFromCell(color, ticked)).toEqual({ needed, done });
	});
});

describe("updatePunchSecondReview", () => {
	const session = {
		user: { accessToken: "a", refreshToken: "r" },
	} as unknown as Session;

	it.each([
		{ needed: true, done: false, ticked: true },
		{ needed: true, done: true, ticked: true },
		{ needed: false, done: false, ticked: false },
	])(
		"writes a real checkbox value for %o",
		async ({ needed, done, ticked }) => {
			sheetsApi.spreadsheets.batchUpdate.mockClear();
			await updatePunchSecondReview(session, "1", { needed, done });
			const request = sheetsApi.spreadsheets.batchUpdate.mock.calls[0]?.[0];
			expect(request).toMatchObject({
				requestBody: {
					requests: [
						{
							updateCells: {
								rows: [
									{ values: [{ userEnteredValue: { boolValue: ticked } }] },
								],
							},
						},
					],
				},
			});
		},
	);
});

describe("classifyReviewColor", () => {
	it("treats #ff0000 as red, omitting the channels that are 0", () => {
		expect(classifyReviewColor({ red: 1 })).toBe("red");
		expect(classifyReviewColor({ red: 1, green: 0, blue: 0 })).toBe("red");
	});

	it("treats #00ff00 as green", () => {
		expect(classifyReviewColor({ green: 1 })).toBe("green");
	});

	it("treats every other color as neither", () => {
		expect(classifyReviewColor({ red: 1, green: 1, blue: 1 })).toBeNull();
		expect(
			classifyReviewColor({ red: 0.957, green: 0.8, blue: 0.8 }),
		).toBeNull();
		expect(classifyReviewColor({ blue: 1 })).toBeNull();
		expect(classifyReviewColor({})).toBeNull();
		expect(classifyReviewColor(null)).toBeNull();
	});
});

describe("classifyAvailabilityEvents", () => {
	const offices = [{ prettyName: "Greenville", key: "greenville" }];
	const event = (summary: string) => ({
		id: "e1",
		summary,
		start: { dateTime: "2026-11-09T14:00:00Z" },
		end: { dateTime: "2026-11-09T18:00:00Z" },
	});

	it("maps Virtual availability to the VIRTUAL key regardless of case", async () => {
		const { classifyAvailabilityEvents } = await import("./google");
		for (const title of ["Available - Virtual", "Available - virtual"]) {
			const [classified] = classifyAvailabilityEvents([event(title)], offices);
			expect(classified?.officeKeys).toEqual(["VIRTUAL"]);
		}
	});
});
