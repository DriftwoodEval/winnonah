import { describe, expect, it } from "vitest";
import {
	describeImportChanges,
	type ImportAuditRow,
	type ImportChangeLookups,
	importedAppointmentId,
} from "./import-changes";

const lookups: ImportChangeLookups = {
	appointments: new Map([
		["a1", { startTime: new Date("2027-01-05T15:00:00Z"), daEval: "DAEVAL" }],
	]),
	policies: new Map([["p1", "Aetna"]]),
	evaluators: new Map([[1, "Dr. Stone"]]),
	offices: new Map([["COL", "Columbia"]]),
};

const describeRows = (...rows: Omit<ImportAuditRow, "id">[]) =>
	describeImportChanges(
		rows.map((row, id) => ({ ...row, id })),
		lookups,
	);

describe("describeImportChanges", () => {
	it("labels client fields and drops ones staff do not see", () => {
		const [change, ...rest] = describeRows({
			action: "python.client.update",
			detail: {
				dob: { old: "2015-03-01", new: "2015-03-02" },
				fullName: { old: "A B", new: "A C" },
				latitude: { old: "34.0", new: 33 },
			},
		});
		expect(rest).toEqual([]);
		expect(change?.fields).toEqual([
			{ label: "Date of birth", from: "Mar 1, 2015", to: "Mar 2, 2015" },
		]);
	});

	it("drops an update that only touched hidden fields", () => {
		expect(
			describeRows({
				action: "python.client.update",
				detail: { latitude: { old: "34.0", new: 33 } },
			}),
		).toEqual([]);
	});

	it.each([
		[1, false, "Deactivated"],
		[0, true, "Reactivated"],
	])("shows a status change from %s to %s as %s", (from, to, title) => {
		const changes = describeRows({
			action: "python.client.update",
			detail: { status: { old: from, new: to } },
		});
		expect(changes.map((c) => c.title)).toEqual([title]);
	});

	it("merges a move into one change in business time", () => {
		const changes = describeRows(
			{
				action: "python.appointments.reschedule",
				detail: {
					appointmentId: "a1",
					oldStartTime: "2027-01-04T14:00:00",
					newStartTime: "2027-01-05T15:00:00",
				},
			},
			{
				action: "python.appointments.uncancel",
				detail: { appointmentId: "a1" },
			},
			{
				action: "python.appointments.update",
				detail: {
					appointmentId: "a1",
					changes: {
						endTime: { old: "2027-01-04 15:00:00", new: "2027-01-05 16:00:00" },
						evaluatorNpi: { old: 2, new: 1 },
					},
				},
			},
		);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({
			kind: "moved",
			title: "DA+Eval, Jan 5, 2027 10:00 AM",
			fields: [
				{
					label: "Start",
					from: "Jan 4, 2027 9:00 AM",
					to: "Jan 5, 2027 10:00 AM",
				},
				{ label: "Evaluator", from: "NPI 2", to: "Dr. Stone" },
			],
		});
	});

	it("keeps the end time of a move that also changed the length", () => {
		const [change] = describeRows(
			{
				action: "python.appointments.reschedule",
				detail: {
					appointmentId: "a1",
					oldStartTime: "2027-01-04T14:00:00",
					newStartTime: "2027-01-05T15:00:00",
				},
			},
			{
				action: "python.appointments.update",
				detail: {
					appointmentId: "a1",
					changes: {
						endTime: { old: "2027-01-04 15:00:00", new: "2027-01-05 18:00:00" },
					},
				},
			},
		);
		expect(change?.fields.map((f) => f.label)).toEqual(["Start", "End"]);
	});

	it("names a cancelled appointment from its current row", () => {
		expect(
			describeRows({
				action: "python.appointments.cancel",
				detail: { appointmentId: "a1" },
			}),
		).toMatchObject([
			{ kind: "cancelled", title: "DA+Eval, Jan 5, 2027 10:00 AM", fields: [] },
		]);
	});

	it("leaves out placeholders staff booked and calendar-only edits", () => {
		expect(
			describeRows(
				{
					action: "python.appointments.create",
					detail: {
						appointmentId: "plchldr-1",
						startTime: "2027-01-05T15:00:00",
					},
				},
				{
					action: "python.appointments.update",
					detail: {
						appointmentId: "a1",
						changes: { calendarEventTitle: { old: "x", new: "y" } },
					},
				},
			),
		).toEqual([]);
	});

	it("describes policy changes", () => {
		const changes = describeRows(
			{
				action: "python.insurance.addPolicy",
				detail: {
					policyId: "p2",
					insuranceCompanyName: "Cigna",
					insuranceNumber: "123",
				},
			},
			{
				action: "python.insurance.updatePolicy",
				detail: {
					policyId: "p1",
					changes: {
						precertExpireDate: { old: null, new: "2027-06-01" },
						isCopay: { old: 1, new: true },
						policyModifiedDate: { old: "2026-01-01", new: "2026-02-01" },
					},
				},
			},
			// Rows from before the import logged which policy was removed.
			{
				action: "python.insurance.removeStalePolicy",
				detail: { policyId: "x" },
			},
		);
		expect(changes).toMatchObject([
			{
				kind: "added",
				title: "Cigna",
				fields: [{ label: "Member ID", from: null, to: "123" }],
			},
			{
				kind: "updated",
				title: "Aetna",
				fields: [
					{ label: "Prior auth expires", from: null, to: "Jun 1, 2027" },
				],
			},
			{ kind: "removed", title: "Insurance policy", fields: [] },
		]);
	});

	it("lists each changed contact", () => {
		expect(
			describeRows({
				action: "python.contacts.update",
				detail: {
					added: [{ firstName: "Ann", lastName: "Smith", phone: "555" }],
					removed: [],
					updated: [
						{ name: "Bob Smith", changes: { zip: { old: "1", new: "2" } } },
						{
							name: "Cy Smith",
							changes: { addedDate: { old: null, new: "x" } },
						},
					],
				},
			}).map((c) => [c.kind, c.title]),
		).toEqual([
			["added", "Ann Smith"],
			["updated", "Bob Smith"],
		]);
	});

	it("skips rows whose detail is not in the expected shape", () => {
		expect(
			describeRows(
				{ action: "python.client.update", detail: null },
				{ action: "python.contacts.update", detail: {} },
			),
		).toEqual([]);
	});
});

describe("importedAppointmentId", () => {
	it("ignores rows about other things", () => {
		expect(
			importedAppointmentId({
				id: 1,
				action: "python.client.update",
				detail: { appointmentId: "a1" },
			}),
		).toBeNull();
	});
});
