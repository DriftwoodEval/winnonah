import { describe, expect, it } from "vitest";
import { addMismatchDates, type MismatchAuditRow } from "./ta-mismatch-dates";
import type { TaMismatch } from "./ta-mismatches";

const DAY_1 = new Date("2027-01-01T12:00:00Z");
const DAY_2 = new Date("2027-01-02T12:00:00Z");

const mismatch = (overrides: Partial<TaMismatch>): TaMismatch => ({
	key: "a1",
	category: "different",
	title: "Appointment",
	fields: [],
	change: null,
	...overrides,
});
const different = (name: string) =>
	mismatch({ fields: [{ name, label: name, emr: "x", ta: "y" }] });
const taOnly = mismatch({ category: "taOnly" });

const row = (
	action: string,
	changed: string[] = [],
	createdAt = DAY_1,
	appointmentId: string | undefined = "a1",
): MismatchAuditRow => ({
	action,
	clientId: 10,
	createdAt,
	detail: {
		appointmentId,
		changes: Object.fromEntries(changed.map((f) => [f, { old: 1, new: 2 }])),
	},
});
const CHANGED = "python.appointments.changedInTa";
const ADDED = "python.appointments.addedInTa";
const CANCELLED = "schedulingHelper.markAppointmentCancelled";

const changeOf = (item: TaMismatch, rows: MismatchAuditRow[]) =>
	addMismatchDates(
		[{ clientId: 10, hash: "h", fullName: "Ann Lee", mismatches: [item] }],
		rows,
	)[0]?.mismatches[0]?.change;

describe("addMismatchDates", () => {
	it.each<[string, TaMismatch, MismatchAuditRow[], string, Date]>([
		[
			"the latest change to a field that differs",
			different("startTime"),
			[row(CHANGED, ["startTime"]), row(CHANGED, ["startTime"], DAY_2)],
			"Changed in TA",
			DAY_2,
		],
		[
			"the change to the field that differs, not a later one to another field",
			different("startTime"),
			[row(CHANGED, ["startTime"]), row(CHANGED, ["cpt"], DAY_2)],
			"Changed in TA",
			DAY_1,
		],
		[
			"staff cancelling in the EMR",
			different("cancelled"),
			[row(CANCELLED, ["cancelled"])],
			"Cancelled in the EMR",
			DAY_1,
		],
		["an addition", taOnly, [row(ADDED)], "Added in TA", DAY_1],
		[
			"an addition whose time changed later",
			taOnly,
			[row(ADDED), row(CHANGED, ["startTime"], DAY_2)],
			"Added in TA",
			DAY_1,
		],
		[
			"an appointment that is no longer cancelled",
			taOnly,
			[row(ADDED), row(CHANGED, ["cancelled"], DAY_2)],
			"Restored in TA",
			DAY_2,
		],
	])("dates %s", (_, item, rows, label, at) => {
		expect(changeOf(item, rows)).toEqual({ label, at });
	});

	it("dates a client who came back", () => {
		const returned: MismatchAuditRow = {
			action: "python.client.returnedInTa",
			clientId: 10,
			createdAt: DAY_1,
			detail: { inEmr: false },
		};
		expect(changeOf({ ...taOnly, key: "client" }, [returned])).toEqual({
			label: "Back in TA",
			at: DAY_1,
		});
	});

	it.each<[string, TaMismatch, MismatchAuditRow[]]>([
		["nothing was recorded", different("cpt"), []],
		[
			"only another field changed",
			different("cpt"),
			[row(CHANGED, ["startTime"])],
		],
		[
			"only another appointment changed",
			different("cpt"),
			[row(CHANGED, ["cpt"], DAY_1, "a2")],
		],
		[
			"staff cancelled it but another field differs",
			different("cpt"),
			[row(CANCELLED, ["cancelled"])],
		],
	])("has no date when %s", (_, item, rows) => {
		expect(changeOf(item, rows)).toBeNull();
	});

	it("keeps the date of a removal", () => {
		const change = { label: "Removed from TA", at: DAY_1 };
		const removed = mismatch({ category: "emrOnly", change });
		expect(changeOf(removed, [row(ADDED, [], DAY_2)])).toEqual(change);
	});
});
