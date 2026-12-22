import { describe, expect, it } from "vitest";
import { withExplicitOffsets } from "./audit-timestamps";

describe("withExplicitOffsets", () => {
	it.each([
		["python.appointments.create", "2027-01-05T15:00:00"],
		["python.appointments.update", "2027-01-05 15:00:00"],
		["python.gcal.event_created", "2027-01-05T10:00:00"],
		["schedulingHelper.createPlaceholder", "2027-01-05T10:00:00"],
	])("reads %s times in the timezone they were logged in", (action, time) => {
		expect(withExplicitOffsets(action, { startTime: time })).toEqual({
			startTime: "2027-01-05T15:00:00.000Z",
		});
	});

	it("follows daylight saving for wall-clock times", () => {
		expect(
			withExplicitOffsets("python.gcal.event_created", "2027-07-05T10:00:00"),
		).toBe("2027-07-05T14:00:00.000Z");
	});

	it("converts nested values", () => {
		expect(
			withExplicitOffsets("python.appointments.update", {
				changes: { endTime: { old: null, new: "2027-01-05 15:00:00" } },
			}),
		).toEqual({
			changes: { endTime: { old: null, new: "2027-01-05T15:00:00.000Z" } },
		});
	});

	it.each([
		"2027-01-05T15:00:00Z",
		"2027-01-05T15:00:00.123456+00:00",
		"2027-01-05",
		"2027-01-05 15:00:00 call back",
	])("leaves %s alone", (value) => {
		expect(withExplicitOffsets("python.appointments.create", value)).toBe(
			value,
		);
	});
});
