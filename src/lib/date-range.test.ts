import { afterEach, describe, expect, it, vi } from "vitest";
import { inDateRange, NO_RANGE, resolveRange } from "./date-range";

// 2026-12-11 is a Friday.
function setToday(iso: string) {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(`${iso}T17:00:00Z`));
}

describe("resolveRange", () => {
	afterEach(() => vi.useRealTimers());

	it("rolls a preset with the calendar", () => {
		setToday("2026-12-11");
		expect(resolveRange({ from: "", to: "", preset: "nextWeek" })).toEqual({
			from: "2026-12-14",
			to: "2026-12-20",
		});
		setToday("2026-12-18");
		expect(resolveRange({ from: "", to: "", preset: "nextWeek" })).toEqual({
			from: "2026-12-21",
			to: "2026-12-27",
		});
	});

	it("covers month presets and next 7 days", () => {
		setToday("2026-12-11");
		expect(resolveRange({ from: "", to: "", preset: "lastMonth" })).toEqual({
			from: "2026-11-01",
			to: "2026-11-30",
		});
		expect(resolveRange({ from: "", to: "", preset: "next7" })).toEqual({
			from: "2026-12-11",
			to: "2026-12-18",
		});
	});

	it("keeps fixed dates when there is no preset", () => {
		expect(resolveRange({ from: "2026-01-01", to: "" })).toEqual({
			from: "2026-01-01",
			to: "",
		});
	});
});

describe("inDateRange", () => {
	it("passes everything when inactive and drops undated rows when active", () => {
		expect(inDateRange(null, NO_RANGE)).toBe(true);
		expect(inDateRange(null, { from: "2026-01-01", to: "" })).toBe(false);
		expect(
			inDateRange("2026-01-01", { from: "2026-01-01", to: "2026-01-01" }),
		).toBe(true);
	});
});
