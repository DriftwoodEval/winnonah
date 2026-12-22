import { groupBy } from "es-toolkit/array";
import { appointmentTitle, parseUtc } from "~/lib/import-changes";
import { formatInBusinessTime } from "~/lib/utils";

export const TA_MISMATCH_CATEGORIES = [
	{ id: "client", label: "Client not in TA" },
	{ id: "emrOnly", label: "Appointment not in TA" },
	{ id: "taOnly", label: "Not in EMR" },
	{ id: "different", label: "Different" },
	{ id: "noExport", label: "Evaluator missing from TA" },
] as const;

export type TaMismatchCategory = (typeof TA_MISMATCH_CATEGORIES)[number]["id"];

export type TaMismatch = {
	/** Unique within one client. */
	key: string;
	category: TaMismatchCategory;
	title: string;
	/** Evaluator, CPT code and anything else that helps place the record. */
	description?: string;
	/** Fields with a different value on each side, by their name in ta_record. */
	fields: { name: string; label: string; emr: string; ta: string }[];
	/** What last made the two sides differ and when, or null when that isn't recorded. */
	change: { label: string; at: Date } | null;
};

export type ClientMismatches = {
	clientId: number;
	/** Null when TherapyAppointment has the client and the EMR does not. */
	hash: string | null;
	fullName: string;
	mismatches: TaMismatch[];
};

export type EmrClient = {
	id: number;
	hash: string;
	fullName: string;
	status: boolean;
};

export type EmrAppointment = {
	id: string;
	clientId: number;
	evaluatorNpi: number;
	startTime: Date;
	endTime: Date;
	cpt: string | null;
	daEval: string | null;
	/** Staff marked it cancelled or rescheduled, or the import cancelled it. */
	cancelled: boolean;
	billingOnly: boolean;
};

/** A client or appointment as the Python import stores it in ta_record. */
export type TaRecord = {
	kind: "client" | "appointment";
	id: string;
	clientId: number;
	data: { therapists: number[]; fields: Record<string, unknown> };
	removedAt: Date | null;
};

export type TaMismatchInput = {
	/** Real clients only, without notes-only ones. */
	clients: EmrClient[];
	/** Without placeholders, which never exist in TherapyAppointment. */
	appointments: EmrAppointment[];
	taRecords: TaRecord[];
	evaluators: { npi: number; name: string; archived: boolean }[];
	/** Appointments staff told the sync to ignore. They are left out here too. */
	ignoredAppointmentIds: string[];
	includeInactive: boolean;
	/** Whether to list appointments and clients that belong to archived evaluators. */
	includeArchivedEvaluators: boolean;
};

/**
 * The import skips appointments before this day, because they predate the
 * calendars it matches against. Same day as in python/utils/appointments.py.
 */
const FIRST_IMPORTED_DAY = "2025-07-01";
/** The import treats anything shorter as an insurance billing entry, not a visit. */
const MIN_VISIT_MS = 30 * 60 * 1000;
/** CPT code for writing the report, which the import also treats as billing. */
const REPORT_CPT = "96130";
const TIME_FORMAT = "MMM d, yyyy h:mm a";

/**
 * Everything that differs between the EMR and TherapyAppointment's last
 * export, by client. An appointment that is off on one side and absent from the
 * other counts as matching. Appointments the import filters out are skipped.
 */
export function findTaMismatches(input: TaMismatchInput): ClientMismatches[] {
	const evaluators = new Map(input.evaluators.map((e) => [e.npi, e]));
	const evaluatorName = (npi: number) =>
		evaluators.get(npi)?.name ?? `NPI ${npi}`;
	const isHidden = (npi: number | null) =>
		!input.includeArchivedEvaluators &&
		npi !== null &&
		(evaluators.get(npi)?.archived ?? false);
	const areAllHidden = (npis: number[]) =>
		npis.length > 0 && npis.every(isHidden);

	const recordsOf = (kind: TaRecord["kind"]) =>
		new Map(
			input.taRecords.filter((r) => r.kind === kind).map((r) => [r.id, r]),
		);
	const taClients = recordsOf("client");
	const taAppointments = recordsOf("appointment");
	const exportedEvaluators = new Set(
		input.taRecords
			.filter((record) => !record.removedAt)
			.flatMap((record) => record.data.therapists),
	);

	const result = new Map<number, ClientMismatches>();
	const clients = new Map(input.clients.map((c) => [c.id, c]));
	const add = (clientId: number, mismatch: TaMismatch) => {
		const client = clients.get(clientId);
		if (client && !client.status && !input.includeInactive) return;
		const entry = result.get(clientId) ?? {
			clientId,
			hash: client?.hash ?? null,
			fullName: client?.fullName ?? `Client ${clientId}`,
			mismatches: [],
		};
		entry.mismatches.push(mismatch);
		result.set(clientId, entry);
	};

	const appointmentsByClient = groupBy(input.appointments, (a) => a.clientId);
	// Without any client records, the import has not stored the client list yet.
	for (const client of taClients.size > 0 ? input.clients : []) {
		const record = taClients.get(String(client.id));
		if (record && !record.removedAt) continue;
		// Whose client this is: TherapyAppointment's answer if it ever had them,
		// otherwise whoever they have appointments with.
		const npis =
			record?.data.therapists ??
			(appointmentsByClient[client.id] ?? []).map((a) => a.evaluatorNpi);
		if (areAllHidden(npis)) continue;
		const isExported =
			npis.length === 0 || npis.some((npi) => exportedEvaluators.has(npi));
		add(client.id, {
			key: "client",
			category: isExported ? "client" : "noExport",
			title: "Client is not in TherapyAppointment",
			fields: [],
			change: removedFromTa(record),
		});
	}
	for (const record of taClients.values()) {
		if (record.removedAt || clients.has(record.clientId)) continue;
		if (areAllHidden(record.data.therapists)) continue;
		add(record.clientId, {
			key: "client",
			category: "taOnly",
			title: "Client is not in the EMR",
			fields: [],
			change: null,
		});
	}

	const emrAppointments = new Map(input.appointments.map((a) => [a.id, a]));
	const ignored = new Set(input.ignoredAppointmentIds);

	const isFilteredOut = (id: string, startTime: Date | null) =>
		ignored.has(id) ||
		(startTime !== null &&
			formatInBusinessTime(startTime, "yyyy-MM-dd") < FIRST_IMPORTED_DAY);

	for (const appointment of taAppointments.size > 0 ? input.appointments : []) {
		if (
			appointment.billingOnly ||
			isFilteredOut(appointment.id, appointment.startTime)
		) {
			continue;
		}
		const record = taAppointments.get(appointment.id);
		const title = appointmentTitle(appointment.startTime, appointment.daEval);
		const describe = (npi: number, cpt: unknown) =>
			[evaluatorName(npi), cpt]
				.filter((part) => part && part !== "N/A")
				.join(", ");

		if (!record || record.removedAt) {
			const npi = appointment.evaluatorNpi;
			if (appointment.cancelled || isHidden(npi)) continue;
			add(appointment.clientId, {
				key: appointment.id,
				category: exportedEvaluators.has(npi) ? "emrOnly" : "noExport",
				title,
				description: describe(npi, appointment.cpt),
				fields: [],
				change: removedFromTa(record),
			});
			continue;
		}

		const ta = readTaAppointment(record);
		// TherapyAppointment's evaluator decides, so an appointment it moved from an
		// archived evaluator to a current one is still listed.
		if (isHidden(ta.evaluatorNpi)) continue;
		if (appointment.cancelled && ta.cancelled) continue;
		const fields = differences(appointment, ta, evaluatorName);
		if (record.clientId !== appointment.clientId) {
			fields.push({
				name: "clientId",
				label: "Client",
				emr: clients.get(appointment.clientId)?.fullName ?? "Unknown",
				ta: clients.get(record.clientId)?.fullName ?? `ID ${record.clientId}`,
			});
		}
		if (fields.length === 0) continue;
		add(appointment.clientId, {
			key: appointment.id,
			category: "different",
			title,
			fields,
			change: null,
		});
	}

	for (const record of taAppointments.values()) {
		if (record.removedAt || emrAppointments.has(record.id)) continue;
		const ta = readTaAppointment(record);
		if (ta.cancelled || isBillingEntry(ta)) continue;
		if (isHidden(ta.evaluatorNpi)) continue;
		if (isFilteredOut(record.id, ta.startTime)) continue;
		add(record.clientId, {
			key: record.id,
			category: "taOnly",
			title: appointmentTitle(ta.startTime, null),
			description: [
				ta.evaluatorNpi !== null && evaluatorName(ta.evaluatorNpi),
				ta.cpt !== "N/A" && ta.cpt,
			]
				.filter(Boolean)
				.join(", "),
			fields: [],
			change: null,
		});
	}

	return [...result.values()].sort((a, b) =>
		a.fullName.localeCompare(b.fullName),
	);
}

function removedFromTa(record: TaRecord | undefined): TaMismatch["change"] {
	if (!record?.removedAt) return null;
	return { label: "Removed from TA", at: record.removedAt };
}

type TaAppointment = ReturnType<typeof readTaAppointment>;

function readTaAppointment({ data: { fields } }: TaRecord) {
	return {
		startTime: parseUtc(fields.startTime),
		endTime: parseUtc(fields.endTime),
		evaluatorNpi:
			typeof fields.evaluatorNpi === "number" ? fields.evaluatorNpi : null,
		cpt: typeof fields.cpt === "string" ? fields.cpt : "N/A",
		cancelled: fields.cancelled === true,
	};
}

/** Whether the import would store this as billing-only, going by the row alone. */
function isBillingEntry({ startTime, endTime, cpt }: TaAppointment): boolean {
	const isShort =
		startTime !== null &&
		endTime !== null &&
		endTime.getTime() - startTime.getTime() < MIN_VISIT_MS;
	return isShort || cpt.includes(REPORT_CPT);
}

/** Fields that differ. One TherapyAppointment left blank is not compared. */
function differences(
	emr: EmrAppointment,
	ta: TaAppointment,
	evaluatorName: (npi: number) => string,
): TaMismatch["fields"] {
	const fields: TaMismatch["fields"] = [];
	const compare = <T>(
		name: string,
		label: string,
		emrValue: T,
		taValue: T | null,
		format: (value: T) => string,
	) => {
		if (taValue === null) return;
		const [emrText, taText] = [format(emrValue), format(taValue)];
		if (emrText !== taText)
			fields.push({ name, label, emr: emrText, ta: taText });
	};
	const time = (value: Date) => formatInBusinessTime(value, TIME_FORMAT);
	compare("cancelled", "Status", emr.cancelled, ta.cancelled, (off) =>
		off ? "Cancelled" : "Scheduled",
	);
	compare("startTime", "Start", emr.startTime, ta.startTime, time);
	compare("endTime", "End", emr.endTime, ta.endTime, time);
	compare(
		"evaluatorNpi",
		"Evaluator",
		emr.evaluatorNpi,
		ta.evaluatorNpi,
		evaluatorName,
	);
	compare("cpt", "CPT code", emr.cpt ?? "N/A", ta.cpt, (cpt) =>
		cpt === "N/A" ? "None" : cpt,
	);
	return fields;
}
