import { describe, expect, it } from "vitest";
import { getNoTextHoliday } from "~/lib/no-text-holidays";

describe("getNoTextHoliday", () => {
	it.each([
		["2026-12-25T04:59:00Z", null],
		["2026-12-25T05:00:00Z", "Christmas Day"],
		["2026-12-26T04:59:00Z", "Christmas Day"],
		["2026-12-26T05:00:00Z", null],
		["2024-03-31T17:00:00Z", "Easter"],
		["2025-04-20T17:00:00Z", "Easter"],
		["2027-03-28T17:00:00Z", "Easter"],
		["2038-04-25T17:00:00Z", "Easter"],
		["2027-03-29T17:00:00Z", null],
		["2026-11-26T17:00:00Z", "Thanksgiving"],
		["2029-11-22T17:00:00Z", "Thanksgiving"],
		["2030-11-28T17:00:00Z", "Thanksgiving"],
		["2029-11-29T17:00:00Z", null],
	])("%s is %s", (instant, expected) => {
		expect(getNoTextHoliday(new Date(instant))).toBe(expected);
	});
});
