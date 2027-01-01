import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InsuranceWithAliases } from "~/lib/models";
import type { PermissionsObject } from "~/lib/types";
import {
	cn,
	compareDateOnly,
	dateOnlyToLocalDate,
	formatClientAge,
	formatError,
	formatInBusinessTime,
	formatPhoneNumber,
	formatReminderOffset,
	formatShortDate,
	formatShortInstantDate,
	formatTaMessage,
	getClosestOfficeKey,
	getInsuranceShortName,
	getInsuranceShortNamesList,
	getOfficeDistanceMiles,
	getReminderColorClass,
	getStatusColorClass,
	hasPermission,
	isBeforeBusinessToday,
	isNotesOnlyClientId,
	localDateToDateOnly,
	mapInsuranceToShortNames,
	normalizePhoneNumber,
	parseDateOnly,
	recordsNeededForDob,
	reportPaidDate,
	sanitizeFailureReason,
	toBusinessZonedTime,
	toTitleCase,
	uniqueFailureReasons,
	userBadgeStyle,
} from "./utils";

describe("cn", () => {
	it("merges class names and resolves tailwind conflicts", () => {
		expect(cn("px-2", "px-4")).toBe("px-4");
	});

	it("drops falsy values", () => {
		expect(cn("a", false, undefined, null, "b")).toBe("a b");
	});
});

describe("toTitleCase", () => {
	it("capitalizes the first letter of each word and lowercases the rest", () => {
		expect(toTitleCase("hello WORLD")).toBe("Hello World");
	});
});

describe("hasPermission", () => {
	it("returns true when the permission is truthy", () => {
		expect(hasPermission({ "clients:notes": true }, "clients:notes")).toBe(
			true,
		);
	});

	it("returns false when the permission is missing", () => {
		expect(hasPermission({}, "clients:notes")).toBe(false);
	});

	it("grants every permission under a heading's all flag", () => {
		const perms = { "system:issues:all": true };
		expect(hasPermission(perms, "issues:dd4")).toBe(true);
		expect(hasPermission(perms, "issues:partial-battery")).toBe(true);
		expect(hasPermission(perms, "settings:users:edit")).toBe(false);
	});

	// Heading flags from before the regroup are no longer in the permission types.
	const legacy = (flags: Record<string, boolean>): PermissionsObject => flags;

	it("keeps honoring a heading flag from before the regroup", () => {
		expect(
			hasPermission(legacy({ "clients:admin:all": true }), "reports:billed"),
		).toBe(true);
		expect(
			hasPermission(legacy({ "clients:general:all": true }), "clients:pause"),
		).toBe(true);
		expect(
			hasPermission(
				legacy({ "clients:admin:all": true, "reports:reports:all": false }),
				"reports:billed",
			),
		).toBe(false);
	});

	it("lets an explicit value override the heading's all flag", () => {
		expect(
			hasPermission(
				{ "system:issues:all": true, "issues:dd4": false },
				"issues:dd4",
			),
		).toBe(false);
		expect(
			hasPermission(
				{ "system:issues:all": false, "issues:dd4": true },
				"issues:dd4",
			),
		).toBe(true);
	});

	it("uses the subgroup heading, not the permission id prefix", () => {
		expect(
			hasPermission(legacy({ "clients:admin:all": true }), "reports:approve"),
		).toBe(true);
	});
});

describe("reportPaidDate", () => {
	it.each([
		[
			"paid after the writer finished",
			"2026-11-05",
			"2026-11-03T15:00:00Z",
			"2026-11-05",
		],
		[
			"paid the day the writer finished",
			"2026-11-03",
			"2026-11-03T15:00:00Z",
			"2026-11-03",
		],
		[
			"paid before a later report was finished",
			"2026-10-01",
			"2026-11-03T15:00:00Z",
			null,
		],
		["writer not finished", "2026-11-05", null, null],
		["never paid", null, "2026-11-03T15:00:00Z", null],
		[
			"finished late evening, business-local day",
			"2026-11-03",
			"2026-11-04T02:00:00Z",
			"2026-11-03",
		],
	])("%s", (_name, tracked, completed, expected) => {
		expect(
			reportPaidDate(tracked, completed ? new Date(completed) : null),
		).toBe(expected);
	});
});

describe("formatError", () => {
	it("returns a friendly message for UNAUTHORIZED", () => {
		expect(formatError("UNAUTHORIZED")).toBe(
			"You do not have permission to perform this action.",
		);
	});

	it("replaces permission ids with their titles", () => {
		expect(formatError("Missing permission clients:notes")).toBe(
			'Missing permission "Edit Client Note Title & Content"',
		);
	});

	it("returns the message unchanged when no permission id matches", () => {
		expect(formatError("some other error")).toBe("some other error");
	});
});

describe("sanitizeFailureReason", () => {
	it("returns normal reasons unchanged", () => {
		expect(sanitizeFailureReason("docs not signed")).toBe("docs not signed");
	});

	it("replaces a raw Selenium stack trace with a generic message", () => {
		expect(sanitizeFailureReason("Message: boom\nStacktrace:\n  at foo")).toBe(
			"automation error, remaining questionnaires must be sent manually",
		);
	});

	it("matches the prefix case-insensitively and with leading whitespace", () => {
		expect(
			sanitizeFailureReason("  message: boom\nStacktrace:\n  at foo"),
		).toBe("automation error, remaining questionnaires must be sent manually");
	});

	it("keeps a readable prefix before the trace", () => {
		expect(
			sanitizeFailureReason(
				"Could not assign charter-school consent forms: Message: Stacktrace: (No symbol) [0x1] .",
			),
		).toBe("Could not assign charter-school consent forms (automation error)");
	});

	it("shortens the old long charter-school forms reason", () => {
		expect(
			sanitizeFailureReason(
				"Client is marked charter school but has no Charter School Release of Information consent forms. Assign them in TherapyAppointment (older charter-school clients are not assigned automatically).",
			),
		).toBe("Charter school release forms not assigned in TherapyAppointment");
	});

	it("leaves a reason with only 'Message:' unchanged", () => {
		expect(sanitizeFailureReason("Message: docs not signed")).toBe(
			"Message: docs not signed",
		);
	});

	it("leaves a reason with only 'Stacktrace:' unchanged", () => {
		expect(sanitizeFailureReason("Stacktrace: something odd")).toBe(
			"Stacktrace: something odd",
		);
	});

	it("matches a lowercased stack trace (qsend re-adds prior reasons lowercased)", () => {
		expect(sanitizeFailureReason("message: boom\nstacktrace:\n  at foo")).toBe(
			"automation error, remaining questionnaires must be sent manually",
		);
	});
});

const insurances: InsuranceWithAliases[] = [
	{
		id: 1,
		shortName: "BCBS",
		aliases: [{ name: "Blue Cross Blue Shield" }, { name: "Blue Cross" }],
	} as InsuranceWithAliases,
];

describe("getInsuranceShortName", () => {
	it("returns null for a null official name", () => {
		expect(getInsuranceShortName(null, insurances)).toBeNull();
	});

	it("matches by short name", () => {
		expect(getInsuranceShortName("BCBS", insurances)).toBe("BCBS");
	});

	it("matches by alias", () => {
		expect(getInsuranceShortName("Blue Cross", insurances)).toBe("BCBS");
	});

	it("falls back to the given name when there is no match", () => {
		expect(getInsuranceShortName("Unknown Payer", insurances)).toBe(
			"Unknown Payer",
		);
	});
});

describe("mapInsuranceToShortNames", () => {
	it("joins primary and secondary short names with a pipe", () => {
		expect(mapInsuranceToShortNames("BCBS", ["Blue Cross"], insurances)).toBe(
			"BCBS | BCBS",
		);
	});

	it("skips a null primary", () => {
		expect(mapInsuranceToShortNames(null, ["BCBS"], insurances)).toBe("BCBS");
	});

	it("handles no secondary insurances", () => {
		expect(mapInsuranceToShortNames("BCBS", null, insurances)).toBe("BCBS");
	});
});

describe("getInsuranceShortNamesList", () => {
	it("dedupes repeated short names across primary and secondary", () => {
		expect(
			getInsuranceShortNamesList("BCBS", ["Blue Cross"], insurances),
		).toEqual(["BCBS"]);
	});

	it("returns an empty list when nothing is set", () => {
		expect(getInsuranceShortNamesList(null, null, insurances)).toEqual([]);
	});
});

describe("formatClientAge", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		// Noon EDT (not UTC midnight), so "today" is unambiguously 2026-08-10
		// in business-local time regardless of the runner's own timezone.
		vi.setSystemTime(new Date("2026-08-10T16:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("formats a long age under 3 years with years and months", () => {
		expect(formatClientAge("2025-02-10")).toBe("1 years, 6 months");
	});

	it("formats a long age of 3 years or more as just years", () => {
		expect(formatClientAge("2020-08-10")).toBe("6 years");
	});

	it("formats the short form as years:months under 3 years", () => {
		expect(formatClientAge("2025-02-10", "short")).toBe("1:6");
	});

	it("formats the short form as just years at 3 years or more", () => {
		expect(formatClientAge("2020-08-10", "short")).toBe("6");
	});

	it("formats the years-only form", () => {
		expect(formatClientAge("2020-08-10", "years")).toBe("6");
	});
});

describe("recordsNeededForDob", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-10T16:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("needs records from 33 months on its exact day", () => {
		expect(recordsNeededForDob("2023-11-10")).toBe("Needed");
		expect(recordsNeededForDob("2023-11-11")).toBeNull();
	});

	it("leaves 19 undecided and marks 20 and up not needed", () => {
		expect(recordsNeededForDob("2007-08-10")).toBeNull();
		expect(recordsNeededForDob("2006-08-10")).toBe("Not Needed");
	});

	it("returns null for a missing DOB", () => {
		expect(recordsNeededForDob(null)).toBeNull();
	});
});

describe("getStatusColorClass", () => {
	it("returns the mapped class for a known status", () => {
		expect(getStatusColorClass("COMPLETED")).toBe("text-success");
	});

	it("returns the default class for null", () => {
		expect(getStatusColorClass(null)).toBe("text-muted-foreground");
	});
});

describe("getReminderColorClass", () => {
	it("returns empty string for null, undefined, or zero", () => {
		expect(getReminderColorClass(null)).toBe("");
		expect(getReminderColorClass(undefined)).toBe("");
		expect(getReminderColorClass(0)).toBe("");
	});

	it("returns success for a count of 1 or 2", () => {
		expect(getReminderColorClass(1)).toBe("text-success");
	});

	it("returns warning for a count of 2", () => {
		expect(getReminderColorClass(2)).toBe("text-warning");
	});

	it("returns error for a count of 3 or more", () => {
		expect(getReminderColorClass(3)).toBe("text-error");
	});
});

describe("formatReminderOffset", () => {
	it("formats sub-24-hour offsets in hours", () => {
		expect(formatReminderOffset(6)).toBe("6h before");
	});

	it("formats a 1-day offset as singular", () => {
		expect(formatReminderOffset(24)).toBe("1 day before");
	});

	it("formats multi-day offsets as plural", () => {
		expect(formatReminderOffset(48)).toBe("2 days before");
	});

	it("formats a fractional day offset to one decimal", () => {
		expect(formatReminderOffset(36)).toBe("1.5 days before");
	});
});

describe("formatPhoneNumber", () => {
	it("formats a 10-digit number", () => {
		expect(formatPhoneNumber("8435551234")).toBe("(843) 555-1234");
	});

	it("formats an 11-digit number with a leading 1 as +1", () => {
		expect(formatPhoneNumber("18435551234")).toBe("+1 (843) 555-1234");
	});
});

describe("normalizePhoneNumber", () => {
	it("prefixes a 10-digit number with +1", () => {
		expect(normalizePhoneNumber("8435551234")).toBe("+18435551234");
	});

	it("prefixes an 11-digit number starting with 1 with +", () => {
		expect(normalizePhoneNumber("18435551234")).toBe("+18435551234");
	});

	it("prefixes any other digit string with +", () => {
		expect(normalizePhoneNumber("+448435551234")).toBe("+448435551234");
	});
});

describe("toBusinessZonedTime", () => {
	it("returns undefined for nullish input", () => {
		expect(toBusinessZonedTime(null)).toBeUndefined();
		expect(toBusinessZonedTime(undefined)).toBeUndefined();
	});

	it("returns undefined for an invalid date string", () => {
		expect(toBusinessZonedTime("not a date")).toBeUndefined();
	});

	it("converts a UTC instant to America/New_York wall-clock getters (EDT, UTC-4)", () => {
		// July: EDT.
		const result = toBusinessZonedTime("2026-07-15T13:00:00Z");
		expect(result?.getHours()).toBe(9);
		expect(result?.getDate()).toBe(15);
	});

	it("converts a UTC instant to America/New_York wall-clock getters (EST, UTC-5)", () => {
		// January: EST.
		const result = toBusinessZonedTime("2026-01-15T13:00:00Z");
		expect(result?.getHours()).toBe(8);
		expect(result?.getDate()).toBe(15);
	});

	it("can shift the calendar day when near midnight UTC", () => {
		// 2:00 AM UTC is 9:00 PM the previous day in EST.
		const result = toBusinessZonedTime("2026-01-15T02:00:00Z");
		expect(result?.getDate()).toBe(14);
		expect(result?.getHours()).toBe(21);
	});
});

describe("formatInBusinessTime", () => {
	it("returns the fallback for nullish input", () => {
		expect(formatInBusinessTime(null, "h:mm a")).toBe("N/A");
		expect(formatInBusinessTime(undefined, "h:mm a", "unknown")).toBe(
			"unknown",
		);
	});

	it("formats a UTC instant in business-local time", () => {
		expect(formatInBusinessTime("2026-07-15T13:00:00Z", "h:mm a")).toBe(
			"9:00 AM",
		);
	});
});

describe("isBeforeBusinessToday", () => {
	// 2:00 PM on 1/5 in New York.
	const appointment = new Date("2027-01-05T19:00:00Z");

	it.each([
		["the day before", "2027-01-04T19:00:00Z", false],
		["later the same day", "2027-01-05T22:00:00Z", false],
		[
			"the same evening, already the next day in UTC",
			"2027-01-06T04:59:00Z",
			false,
		],
		["midnight the next day", "2027-01-06T05:00:00Z", true],
	])("%s", (_label, now, expected) => {
		expect(isBeforeBusinessToday(appointment, new Date(now))).toBe(expected);
	});
});

describe("formatShortInstantDate", () => {
	it("formats the business-local calendar day as M/D/YY", () => {
		expect(formatShortInstantDate("2026-01-15T02:00:00Z")).toBe("1/14/26");
	});

	it("returns the fallback for nullish input", () => {
		expect(formatShortInstantDate(null)).toBe("N/A");
	});
});

describe("formatTaMessage", () => {
	it("numbers each questionnaire link", () => {
		const result = formatTaMessage([
			{ questionnaireType: "DA", link: "https://a" },
			{ questionnaireType: "EVAL", link: "https://b" },
		]);
		expect(result).toBe("1) https://a\n2) https://b");
	});

	it("annotates self-report questionnaires", () => {
		const result = formatTaMessage([
			{ questionnaireType: "DA Self", link: "https://a" },
		]);
		expect(result).toBe("1) https://a - For client being tested");
	});
});

describe("formatShortDate", () => {
	it("formats a date as M/D/YY", () => {
		expect(formatShortDate("2026-08-10T15:00:00Z")).toBe("8/10/26");
	});

	it("returns the fallback for nullish input", () => {
		expect(formatShortDate(null)).toBe("N/A");
		expect(formatShortDate(undefined, "unknown")).toBe("unknown");
	});
});

describe("parseDateOnly", () => {
	it("returns undefined for nullish input", () => {
		expect(parseDateOnly(null)).toBeUndefined();
		expect(parseDateOnly(undefined)).toBeUndefined();
	});

	it("returns undefined for a malformed string", () => {
		expect(parseDateOnly("not a date")).toBeUndefined();
	});

	it("parses year, month, and day parts", () => {
		expect(parseDateOnly("2026-08-10")).toEqual({
			year: 2026,
			month: 8,
			day: 10,
		});
	});
});

describe("compareDateOnly", () => {
	it("sorts chronologically", () => {
		expect(compareDateOnly("2026-01-01", "2026-06-01")).toBeLessThan(0);
		expect(compareDateOnly("2026-06-01", "2026-01-01")).toBeGreaterThan(0);
		expect(compareDateOnly("2026-06-01", "2026-06-01")).toBe(0);
	});

	it("sorts nullish values first", () => {
		expect(compareDateOnly(null, "2026-01-01")).toBeLessThan(0);
		expect(compareDateOnly("2026-01-01", null)).toBeGreaterThan(0);
		expect(compareDateOnly(null, undefined)).toBe(0);
	});
});

describe("dateOnlyToLocalDate / localDateToDateOnly", () => {
	it("round-trips a date-only string through a local Date", () => {
		const date = dateOnlyToLocalDate("2026-08-10");
		expect(date).toBeDefined();
		expect(localDateToDateOnly(date)).toBe("2026-08-10");
	});

	it("returns undefined for nullish input", () => {
		expect(dateOnlyToLocalDate(null)).toBeUndefined();
		expect(localDateToDateOnly(null)).toBeUndefined();
	});
});

describe("isNotesOnlyClientId", () => {
	it("returns true for a 5-character id", () => {
		expect(isNotesOnlyClientId("12345")).toBe(true);
	});

	it("returns false for other lengths", () => {
		expect(isNotesOnlyClientId("1234")).toBe(false);
		expect(isNotesOnlyClientId(123456)).toBe(false);
	});

	it("returns false for nullish input", () => {
		expect(isNotesOnlyClientId(null)).toBe(false);
		expect(isNotesOnlyClientId(undefined)).toBe(false);
	});
});

describe("getClosestOfficeKey", () => {
	const offices = [
		{ key: "near", latitude: "34.00", longitude: "-81.00" },
		{ key: "far", latitude: "34.50", longitude: "-81.00" },
	];

	it("picks the straight-line closest office with no drive data", () => {
		expect(getClosestOfficeKey(34.05, -81.0, offices)).toBe("near");
	});

	it("prefers a cached drive distance over the straight-line estimate", () => {
		const driveMiles = new Map([
			["near", 40],
			["far", 5],
		]);
		expect(getClosestOfficeKey(34.05, -81.0, offices, driveMiles)).toBe("far");
	});

	it("falls back to straight-line for an office with no drive row", () => {
		const driveMiles = new Map([["far", 500]]);
		expect(getClosestOfficeKey(34.05, -81.0, offices, driveMiles)).toBe("near");
	});
});

describe("getOfficeDistanceMiles", () => {
	const office = { latitude: "34.50", longitude: "-81.00" };

	it("returns the cached drive distance when given one", () => {
		expect(getOfficeDistanceMiles(34.0, -81.0, office, 12.3)).toBe(12.3);
	});

	it("falls back to straight-line miles with no cached distance", () => {
		const miles = getOfficeDistanceMiles(34.0, -81.0, office);
		expect(miles).toBeGreaterThan(30);
		expect(miles).toBeLessThan(40);
	});
});

describe("userBadgeStyle", () => {
	it("is deterministic for the same name", () => {
		expect(userBadgeStyle("Jane Doe")).toEqual(userBadgeStyle("Jane Doe"));
	});

	it("returns a hsl background color and white text", () => {
		const style = userBadgeStyle("Jane Doe");
		expect(style.backgroundColor).toMatch(/^hsl\(\d+ 55% 40%\)$/);
		expect(style.color).toBe("white");
	});
});

describe("uniqueFailureReasons", () => {
	it("sanitizes traces and collapses repeats", () => {
		const prefix = "Could not assign charter-school consent forms: ";
		expect(
			uniqueFailureReasons([
				{ reason: `${prefix}Message: x\nStacktrace:\n(No symbol) [0x1]` },
				{ reason: `${prefix}Message: x\nStacktrace:\n(No symbol) [0x2]` },
				{ reason: "docs not signed" },
				{ reason: "docs not signed" },
			]),
		).toEqual([
			"Could not assign charter-school consent forms (automation error)",
			"docs not signed",
		]);
	});

	it("returns an empty list for no failures", () => {
		expect(uniqueFailureReasons(undefined)).toEqual([]);
	});
});
