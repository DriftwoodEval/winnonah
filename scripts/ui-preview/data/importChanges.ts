import {
	describeImportChanges,
	type ImportAuditRow,
} from "~/lib/import-changes";
import { FAKE_CLIENTS, isNotesOnlyClient } from "./clients";

const DATE = "2026-11-20";
const RUNS = [
	{ id: 501, startedAt: new Date(`${DATE}T11:00:00.000Z`) },
	{ id: 502, startedAt: new Date(`${DATE}T17:00:00.000Z`) },
].map((run) => ({ ...run, status: "completed" as const }));

const change = (from: unknown, to: unknown) => ({ old: from, new: to });

const LOOKUPS = {
	appointments: new Map([
		["a2", { startTime: new Date("2026-12-03T15:00:00Z"), daEval: "DA" }],
		["a3", { startTime: new Date("2026-12-08T18:00:00Z"), daEval: "EVAL" }],
	]),
	policies: new Map([["p1", "Healthy Blue"]]),
	evaluators: new Map([
		[1, "Dr. Avery Stone"],
		[2, "Dr. Morgan Lee"],
	]),
	offices: new Map([["COL", "Columbia"]]),
};

/** Audit log rows as the Python import writes them, one list per fake client. */
const SCENARIOS: Omit<ImportAuditRow, "id">[][] = [
	[
		{ action: "python.client.create", detail: null },
		{
			action: "python.insurance.addPolicy",
			detail: {
				policyId: "p9",
				insuranceCompanyName: "Molina Healthcare",
				insuranceNumber: "MH00012345",
				policyType: "Primary",
				policyStartDate: "2026-11-01",
			},
		},
		{
			action: "python.appointments.create",
			detail: {
				appointmentId: "a1",
				startTime: "2027-01-05T15:00:00",
				endTime: "2027-01-05T17:00:00",
				evaluatorNpi: 1,
				cpt: "90791",
				daEval: "DA",
				cancelled: false,
				billingOnly: false,
			},
		},
	],
	[
		{
			action: "python.client.update",
			detail: {
				address: change(
					"12 Old Mill Rd, Columbia, SC 29201",
					"480 Lakeside Dr, Lexington, SC 29072",
				),
				schoolDistrict: change("Richland 1", "Lexington 1"),
				email: change(null, "family@example.com"),
				latitude: change("34.0", 33.9),
			},
		},
		{
			action: "python.client.balanceUpdate",
			detail: { outstandingBalance: change(120, 0) },
		},
	],
	[
		{
			action: "python.appointments.reschedule",
			detail: {
				appointmentId: "a2",
				oldStartTime: "2026-11-24T15:00:00",
				newStartTime: "2026-12-03T15:00:00",
			},
		},
		{
			action: "python.appointments.update",
			detail: {
				appointmentId: "a2",
				changes: {
					endTime: change("2026-11-24 16:00:00", "2026-12-03 16:00:00"),
					evaluatorNpi: change(1, 2),
					locationKey: change(null, "COL"),
				},
			},
		},
	],
	[
		{ action: "python.appointments.cancel", detail: { appointmentId: "a3" } },
		{
			action: "python.insurance.updatePolicy",
			detail: {
				policyId: "p1",
				changes: { precertExpireDate: change("2026-12-01", "2027-06-01") },
			},
		},
	],
	[{ action: "python.client.update", detail: { status: change(1, false) } }],
	[
		{ action: "python.client.removedInTa", detail: { inEmr: true } },
		{
			action: "python.appointments.removedInTa",
			detail: {
				appointmentId: "a3",
				startTime: "2026-12-08T18:00:00",
				endTime: "2026-12-08T20:00:00",
				evaluatorNpi: 2,
				cpt: "96136",
				cancelled: false,
				inEmr: true,
				cancelledInEmr: false,
			},
		},
		{
			action: "python.appointments.changedInTa",
			detail: {
				appointmentId: "a2",
				startTime: "2026-12-04T15:00:00",
				inEmr: true,
				cancelledInEmr: false,
				changes: {
					startTime: change("2026-12-03T15:00:00", "2026-12-04T15:00:00"),
				},
				emrDiffersOn: ["startTime"],
			},
		},
	],
	[
		{
			action: "python.contacts.update",
			detail: {
				added: [
					{
						firstName: "Robin",
						lastName: "Hayes",
						relationship: "Grandparent",
						isEmergencyContact: true,
						phone: "(803) 555-0142",
					},
				],
				removed: [],
				updated: [
					{
						name: "Jamie Hayes",
						changes: { phone: change("(803) 555-0110", "(803) 555-0177") },
					},
				],
			},
		},
	],
];

const clientPool = FAKE_CLIENTS.filter((c) => !isNotesOnlyClient(c));

const CLIENTS = clientPool.slice(0, 40).map((client, i) => {
	const run = RUNS[i % 3 === 2 ? 1 : 0] as (typeof RUNS)[number];
	const rows = (SCENARIOS[i % SCENARIOS.length] ?? []).map((row, j) => ({
		...row,
		id: i * 10 + j,
	}));
	return {
		clientId: client.id,
		hash: client.hash,
		fullName: client.fullName,
		changes: describeImportChanges(rows, LOOKUPS).map((entry) => ({
			...entry,
			runId: run.id,
		})),
	};
});

const EARLIER_DATE = "2026-11-19";
const EARLIER_RUN = {
	id: 500,
	startedAt: new Date(`${EARLIER_DATE}T17:00:00.000Z`),
	status: "completed" as const,
};

/** `importChanges.getDay`: two imports on `DATE`, one the day before, none on other days. */
export const importChangesDay = (raw: unknown) => {
	const date = (raw as { date?: string } | undefined)?.date ?? DATE;
	const earlier = { id: EARLIER_RUN.id, date: EARLIER_DATE };
	const later = { id: 501, date: DATE };
	if (date === DATE) {
		return {
			date,
			runs: RUNS,
			previousRun: earlier,
			nextRun: null,
			clients: CLIENTS,
		};
	}
	if (date === EARLIER_DATE) {
		const clients = CLIENTS.slice(0, 5).map((client) => ({
			...client,
			changes: client.changes.map((c) => ({ ...c, runId: EARLIER_RUN.id })),
		}));
		return {
			date,
			runs: [EARLIER_RUN],
			previousRun: null,
			nextRun: later,
			clients,
		};
	}
	return {
		date,
		runs: [],
		previousRun: date > DATE ? { id: 502, date: DATE } : null,
		nextRun: date < EARLIER_DATE ? earlier : null,
		clients: [],
	};
};

/** `importChanges.getClient`: every scenario in turn, one import a day, then one with no run on record. */
export const importChangesClient = SCENARIOS.map((rows, i) => ({
	key: `history-${i}`,
	runId: i === SCENARIOS.length - 1 ? null : 502 - i,
	startedAt: new Date(
		new Date(`${DATE}T17:00:00.000Z`).getTime() - i * 86_400_000,
	),
	changes: describeImportChanges(
		rows.map((row, id) => ({ ...row, id })),
		LOOKUPS,
	),
}));
