import { addMismatchDates } from "~/lib/ta-mismatch-dates";
import { findTaMismatches, type TaRecord } from "~/lib/ta-mismatches";
import { FAKE_CLIENTS, isNotesOnlyClient } from "./clients";

const clientPool = FAKE_CLIENTS.filter((c) => !isNotesOnlyClient(c)).slice(
	0,
	60,
);
const EVALUATORS = [
	{ npi: 1, name: "Dr. Avery Stone", archived: false },
	{ npi: 2, name: "Dr. Morgan Lee", archived: false },
	{ npi: 3, name: "Dr. Riley Moss", archived: true },
];
const START = new Date("2026-12-08T15:00:00Z");
const END = new Date("2026-12-08T17:00:00Z");

const appointments = clientPool.map((client, i) => ({
	id: `a${i}`,
	clientId: client.id,
	evaluatorNpi: (i % 3) + 1,
	startTime: START,
	endTime: END,
	cpt: "90791",
	daEval: "DA",
	cancelled: i % 5 === 4,
	billingOnly: false,
}));

const taAppointment = (
	id: string,
	clientId: number,
	npi: number,
	fields: Record<string, unknown> = {},
): TaRecord => ({
	kind: "appointment",
	id,
	clientId,
	removedAt: null,
	data: {
		therapists: [npi],
		fields: {
			startTime: "2026-12-08T15:00:00",
			endTime: "2026-12-08T17:00:00",
			evaluatorNpi: npi,
			cpt: "90791",
			cancelled: false,
			...fields,
		},
	},
});

/** Dr. Riley Moss (3) is archived and has nothing in the export. Clients cycle through the kinds of mismatch. */
const taRecords = clientPool.flatMap((client, i): TaRecord[] => {
	if (i % 3 === 2 || i % 5 === 0) return [];
	const npi = (i % 3) + 1;
	return [
		{
			kind: "client",
			id: String(client.id),
			clientId: client.id,
			removedAt: null,
			data: { therapists: [npi], fields: {} },
		},
		taAppointment(
			`a${i}`,
			client.id,
			npi,
			i % 5 === 1
				? {
						startTime: "2026-12-10T18:00:00",
						endTime: "2026-12-10T20:00:00",
						evaluatorNpi: 3 - npi,
					}
				: {},
		),
		...(i % 5 === 2
			? [
					taAppointment(`old${i}`, client.id, npi, {
						startTime: "2025-09-04T15:00:00",
						cpt: "96136",
					}),
				]
			: []),
	];
});

/** The change in TherapyAppointment behind each client whose appointment differs. */
const auditRows = clientPool.flatMap((client, i) =>
	i % 5 === 1
		? [
				{
					action: "python.appointments.changedInTa",
					clientId: client.id,
					detail: { appointmentId: `a${i}`, changes: { startTime: {} } },
					createdAt: new Date("2026-11-18T17:00:00Z"),
				},
			]
		: [],
);

/** `taMismatches.getAll`: every kind of mismatch, from the same function the server uses. */
export const taMismatches = (raw: unknown) => {
	const input = raw as
		| { includeInactive?: boolean; includeArchivedEvaluators?: boolean }
		| undefined;
	return {
		asOf: new Date("2026-11-20T17:00:00Z"),
		clients: addMismatchDates(
			findTaMismatches({
				clients: clientPool,
				appointments,
				taRecords,
				evaluators: EVALUATORS,
				ignoredAppointmentIds: [],
				includeInactive: input?.includeInactive ?? false,
				includeArchivedEvaluators: input?.includeArchivedEvaluators ?? false,
			}),
			auditRows,
		),
	};
};
