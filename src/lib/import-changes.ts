import { omit } from "es-toolkit/object";
import { z } from "zod";
import {
	formatCurrency,
	formatDateOnlyMedium,
	formatInBusinessTime,
} from "~/lib/utils";

export const IMPORT_CHANGE_CATEGORIES = [
	{ id: "client", label: "Client info" },
	{ id: "appointment", label: "Appointments" },
	{ id: "insurance", label: "Insurance" },
	{ id: "contact", label: "Contacts" },
] as const;

export type ImportChangeCategory =
	(typeof IMPORT_CHANGE_CATEGORIES)[number]["id"];

export type ImportChangeKind =
	"added" | "removed" | "updated" | "moved" | "cancelled" | "restored";

export type ImportFieldChange = {
	label: string;
	from: string | null;
	to: string | null;
};

export type ImportChange = {
	/** Unique within one client and run. */
	key: string;
	category: ImportChangeCategory;
	kind: ImportChangeKind;
	title: string;
	fields: ImportFieldChange[];
};

export type ImportAuditRow = { id: number; action: string; detail: unknown };

/** Current data that turns the ids stored in the audit log into names. */
export type ImportChangeLookups = {
	appointments: Map<string, { startTime: Date; daEval: string | null }>;
	/** Company name by policy id. */
	policies: Map<string, string | null>;
	evaluators: Map<number, string>;
	offices: Map<string, string>;
};

/** Audit log actions that describe data the TherapyAppointment import changed. */
export const IMPORT_CHANGE_ACTIONS = [
	"python.client.create",
	"python.client.update",
	"python.client.balanceUpdate",
	"python.insurance.addPolicy",
	"python.insurance.updatePolicy",
	"python.insurance.removeStalePolicy",
	"python.contacts.update",
	"python.appointments.create",
	"python.appointments.reschedule",
	"python.appointments.cancel",
	"python.appointments.uncancel",
	"python.appointments.update",
	"python.appointments.placeholder_replaced",
];

/** Ids of placeholders staff book in the app. They share the import's audit log actions. */
const PLACEHOLDER_ID_PREFIX = "plchldr-";

const changesSchema = z.record(
	z.string(),
	z.object({ old: z.unknown(), new: z.unknown() }),
);
type Changes = z.infer<typeof changesSchema>;

const recordSchema = z.record(z.string(), z.unknown());

const policyUpdateSchema = z.object({
	policyId: z.string(),
	changes: changesSchema,
});

const contactsSchema = z.object({
	added: z.array(recordSchema),
	removed: z.array(recordSchema),
	updated: z.array(z.object({ name: z.string(), changes: changesSchema })),
});

const CLIENT_FIELDS: Record<string, string> = {
	firstName: "First name",
	lastName: "Last name",
	preferredName: "Preferred name",
	dob: "Date of birth",
	gender: "Gender",
	phoneNumber: "Phone",
	email: "Email",
	address: "Address",
	schoolDistrict: "School district",
	language: "Language",
	asdAdhd: "Diagnosis",
	paAssignedTo: "PA assigned to",
	addedDate: "Date added",
	taUser: "TA username",
	referralSource: "Referral source",
	outstandingBalance: "Outstanding balance",
};

// Contact details of the insurance company itself are left out: an edit to one
// company in TherapyAppointment would repeat on every client who has it.
const POLICY_FIELDS: Record<string, string> = {
	insuranceCompanyName: "Insurance company",
	policyCompanyName: "Policy company",
	policyType: "Policy type",
	planName: "Plan",
	insuranceType: "Insurance type",
	insuranceNumber: "Member ID",
	groupNumber: "Group number",
	employer: "Employer",
	policyStartDate: "Start date",
	policyEndDate: "End date",
	privatePay: "Private pay",
	memo: "Memo",
	clientMemo: "Client memo",
	insuredFirstName: "Insured first name",
	insuredMiddleName: "Insured middle name",
	insuredLastName: "Insured last name",
	insuredPhone: "Insured phone",
	insuredDob: "Insured date of birth",
	insuredGender: "Insured gender",
	insuredAddress1: "Insured address",
	insuredAddress2: "Insured address line 2",
	insuredAddress3: "Insured address line 3",
	insuredCity: "Insured city",
	insuredState: "Insured state",
	insuredZip: "Insured ZIP",
	insuredCountry: "Insured country",
	insuredRelation: "Relation to insured",
	insuredRelationOther: "Relation to insured (other)",
	referRole: "Referrer role",
	referName: "Referrer",
	referNpi: "Referrer NPI",
	benefitsCpt: "Benefits CPT",
	deductible: "Deductible",
	deductibleMet: "Deductible met",
	paysAt: "Pays at",
	isCopay: "Has copay",
	copayAmount: "Copay amount",
	copayPercent: "Copay percent",
	treatFrequency: "Treatment frequency",
	benefitsAuthDate: "Benefits auth date",
	benefitsAuthNumber: "Benefits auth number",
	benefitsSpokeTO: "Benefits spoke to",
	precertRequired: "Prior auth required",
	precertCpt: "Prior auth CPT",
	precertStartDate: "Prior auth start",
	precertExpireDate: "Prior auth expires",
	precertVisitAllowed: "Prior auth visits allowed",
	precertVisitUsed: "Prior auth visits used",
	precertAuthDate: "Prior auth date",
	precertAuthNumber: "Prior auth number",
	precertSpokeTO: "Prior auth spoke to",
	precertMemo: "Prior auth memo",
};

const CONTACT_FIELDS: Record<string, string> = {
	firstName: "First name",
	middleName: "Middle name",
	lastName: "Last name",
	relationship: "Relationship",
	isResponsibleParty: "Responsible party",
	isEmergencyContact: "Emergency contact",
	phone: "Phone",
	email: "Email",
	address1: "Address",
	address2: "Address line 2",
	city: "City",
	state: "State",
	zip: "ZIP",
};

// The calendar event's id and title, and the diagnosis copied from the client,
// are left out because they do not come from TherapyAppointment's appointment.
const APPOINTMENT_FIELDS: Record<string, string> = {
	startTime: "Start",
	endTime: "End",
	evaluatorNpi: "Evaluator",
	daEval: "Type",
	locationKey: "Location",
	cpt: "CPT code",
	billingOnly: "Billing only",
};

/** Fields stored as 0 or 1 on the old side of a diff and true or false on the new side. */
const BOOLEAN_FIELDS = new Set([
	"privatePay",
	"isCopay",
	"precertRequired",
	"isResponsibleParty",
	"isEmergencyContact",
	"billingOnly",
]);

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;
const APPOINTMENT_TIME = "MMM d, yyyy h:mm a";

/** Python logs appointment times as UTC with no offset, e.g. "2027-01-05 15:00:00". */
function parseUtc(value: unknown): Date | null {
	if (typeof value !== "string" || !UTC_TIMESTAMP.test(value)) return null;
	return new Date(`${value.slice(0, 19).replace(" ", "T")}Z`);
}

function formatValue(
	field: string,
	value: unknown,
	lookups: ImportChangeLookups,
): string | null {
	if (value === null || value === undefined || value === "") return null;
	if (BOOLEAN_FIELDS.has(field)) return value ? "Yes" : "No";
	if (field === "evaluatorNpi") {
		return lookups.evaluators.get(Number(value)) ?? `NPI ${value}`;
	}
	if (field === "outstandingBalance") return formatCurrency(Number(value));

	if (field === "daEval" && value === "DAEVAL") return "DA+Eval";

	const text = String(value);
	if (field === "locationKey") return lookups.offices.get(text) ?? text;
	const instant = parseUtc(text);
	if (instant) return formatInBusinessTime(instant, APPOINTMENT_TIME);
	if (DATE_ONLY.test(text)) return formatDateOnlyMedium(text);
	return text;
}

/** The changes with a label in `labels`, in label order. Others are left out. */
function changedFields(
	changes: Changes,
	labels: Record<string, string>,
	lookups: ImportChangeLookups,
): ImportFieldChange[] {
	return Object.entries(labels).flatMap(([field, label]) => {
		const change = changes[field];
		if (!change) return [];
		const from = formatValue(field, change.old, lookups);
		const to = formatValue(field, change.new, lookups);
		return from === to ? [] : [{ label, from, to }];
	});
}

/** The filled-in fields of something added or removed, as one-sided changes. */
function recordFields(
	record: Record<string, unknown>,
	labels: Record<string, string>,
	side: "from" | "to",
	lookups: ImportChangeLookups,
): ImportFieldChange[] {
	return Object.entries(labels).flatMap(([field, label]) => {
		if (BOOLEAN_FIELDS.has(field) && !record[field]) return [];
		const value = formatValue(field, record[field], lookups);
		if (value === null) return [];
		return [{ label, from: null, to: null, [side]: value }];
	});
}

function describeClientUpdate(
	row: ImportAuditRow,
	lookups: ImportChangeLookups,
): ImportChange[] {
	const parsed = changesSchema.safeParse(row.detail);
	if (!parsed.success) return [];

	const result: ImportChange[] = [];
	const status = parsed.data.status;
	if (status) {
		result.push({
			key: `${row.id}-status`,
			category: "client",
			kind: status.new ? "restored" : "removed",
			title: status.new ? "Reactivated" : "Deactivated",
			fields: [],
		});
	}
	const fields = changedFields(parsed.data, CLIENT_FIELDS, lookups);
	if (fields.length > 0) {
		result.push({
			key: `${row.id}`,
			category: "client",
			kind: "updated",
			title: "Client info",
			fields,
		});
	}
	return result;
}

function describePolicyUpdate(
	row: ImportAuditRow,
	lookups: ImportChangeLookups,
): ImportChange[] {
	const parsed = policyUpdateSchema.safeParse(row.detail);
	if (!parsed.success) return [];
	const fields = changedFields(parsed.data.changes, POLICY_FIELDS, lookups);
	if (fields.length === 0) return [];
	return [
		{
			key: `${row.id}`,
			category: "insurance",
			kind: "updated",
			title: lookups.policies.get(parsed.data.policyId) ?? "Insurance policy",
			fields,
		},
	];
}

function describePolicyRow(
	row: ImportAuditRow,
	kind: "added" | "removed",
	lookups: ImportChangeLookups,
): ImportChange[] {
	const parsed = recordSchema.safeParse(row.detail);
	if (!parsed.success) return [];
	const policy = parsed.data;
	const company = policy.insuranceCompanyName ?? policy.policyCompanyName;
	const labels = omit(POLICY_FIELDS, [
		"insuranceCompanyName",
		"policyCompanyName",
	]);
	return [
		{
			key: `${row.id}`,
			category: "insurance",
			kind,
			title: company ? String(company) : "Insurance policy",
			fields: recordFields(
				policy,
				labels,
				kind === "added" ? "to" : "from",
				lookups,
			),
		},
	];
}

function describeContacts(
	row: ImportAuditRow,
	lookups: ImportChangeLookups,
): ImportChange[] {
	const parsed = contactsSchema.safeParse(row.detail);
	if (!parsed.success) return [];

	const contactName = (contact: Record<string, unknown>) =>
		[contact.firstName, contact.lastName].filter(Boolean).join(" ");
	const labels = omit(CONTACT_FIELDS, ["firstName", "lastName"]);

	const wholeContacts = (["added", "removed"] as const).flatMap((kind) =>
		parsed.data[kind].map((contact, i) => ({
			key: `${row.id}-${kind}-${i}`,
			category: "contact" as const,
			kind,
			title: contactName(contact),
			fields: recordFields(
				contact,
				labels,
				kind === "added" ? "to" : "from",
				lookups,
			),
		})),
	);
	const updated = parsed.data.updated.flatMap(({ name, changes }, i) => {
		const fields = changedFields(changes, CONTACT_FIELDS, lookups);
		if (fields.length === 0) return [];
		return [
			{
				key: `${row.id}-updated-${i}`,
				category: "contact" as const,
				kind: "updated" as const,
				title: name,
				fields,
			},
		];
	});
	return [...wholeContacts, ...updated];
}

function appointmentTitle(startTime: Date | null, daEval: unknown): string {
	const when = startTime && formatInBusinessTime(startTime, APPOINTMENT_TIME);
	const type = daEval === "DAEVAL" ? "DA+Eval" : daEval;
	return [type ? String(type) : "Appointment", when].filter(Boolean).join(", ");
}

/**
 * All of one appointment's audit rows from one run as a single change. A move
 * is logged as separate rows for the new start time and the other fields.
 */
function describeAppointment(
	appointmentId: string,
	rows: { action: string; detail: Record<string, unknown> }[],
	lookups: ImportChangeLookups,
): ImportChange[] {
	const key = `appointment-${appointmentId}`;
	const current = lookups.appointments.get(appointmentId);

	const created = rows.find((r) => r.action === "python.appointments.create");
	if (created) {
		const { detail } = created;
		const labels = omit(APPOINTMENT_FIELDS, ["startTime", "endTime", "daEval"]);
		return [
			{
				key,
				category: "appointment",
				kind: detail.cancelled ? "cancelled" : "added",
				title: appointmentTitle(parseUtc(detail.startTime), detail.daEval),
				fields: recordFields(detail, labels, "to", lookups),
			},
		];
	}

	let kind: ImportChangeKind = "updated";
	let startTime = current?.startTime ?? null;
	const changes: Changes = {};
	for (const { action, detail } of rows) {
		if (action === "python.appointments.reschedule") {
			kind = "moved";
			startTime = parseUtc(detail.newStartTime);
			changes.startTime = {
				old: detail.oldStartTime,
				new: detail.newStartTime,
			};
		} else if (action === "python.appointments.cancel") {
			kind = "cancelled";
		} else if (action === "python.appointments.uncancel") {
			// A move also clears the cancelled flag; the move is the news then.
			if (kind !== "moved") kind = "restored";
		} else {
			const parsed = changesSchema.safeParse(detail.changes);
			if (parsed.success) Object.assign(changes, parsed.data);
		}
	}

	// A moved appointment always gets a new end time. It is only worth showing
	// when the length changed too.
	if (changes.startTime && changes.endTime) {
		const duration = (side: "old" | "new") =>
			(parseUtc(changes.endTime?.[side])?.getTime() ?? 0) -
			(parseUtc(changes.startTime?.[side])?.getTime() ?? 0);
		if (duration("old") === duration("new")) delete changes.endTime;
	}

	const fields = changedFields(changes, APPOINTMENT_FIELDS, lookups);
	if (kind === "updated" && fields.length === 0) return [];
	return [
		{
			key,
			category: "appointment",
			kind,
			title: appointmentTitle(startTime, current?.daEval),
			fields,
		},
	];
}

/** The appointment an audit row is about, or null for other rows and app-made placeholders. */
export function importedAppointmentId(row: ImportAuditRow): string | null {
	if (!row.action.startsWith("python.appointments.")) return null;
	const parsed = z.object({ appointmentId: z.string() }).safeParse(row.detail);
	if (!parsed.success) return null;
	const { appointmentId } = parsed.data;
	return appointmentId.startsWith(PLACEHOLDER_ID_PREFIX) ? null : appointmentId;
}

function describeRow(
	row: ImportAuditRow,
	lookups: ImportChangeLookups,
): ImportChange[] {
	switch (row.action) {
		case "python.client.create":
			return [
				{
					key: `${row.id}`,
					category: "client",
					kind: "added",
					title: "New client",
					fields: [],
				},
			];
		case "python.client.update":
		case "python.client.balanceUpdate":
			return describeClientUpdate(row, lookups);
		case "python.insurance.addPolicy":
			return describePolicyRow(row, "added", lookups);
		case "python.insurance.removeStalePolicy":
			return describePolicyRow(row, "removed", lookups);
		case "python.insurance.updatePolicy":
			return describePolicyUpdate(row, lookups);
		case "python.contacts.update":
			return describeContacts(row, lookups);
		case "python.appointments.placeholder_replaced": {
			const parsed = recordSchema.safeParse(row.detail);
			if (!parsed.success) return [];
			const { placeholderStartTime, placeholderDaEval } = parsed.data;
			return [
				{
					key: `${row.id}`,
					category: "appointment",
					kind: "removed",
					title: `Placeholder: ${appointmentTitle(parseUtc(placeholderStartTime), placeholderDaEval)}`,
					fields: [],
				},
			];
		}
		default:
			return [];
	}
}

/**
 * Plain-language changes from one client's audit rows in one import run.
 * Rows that only touched fields staff do not see are dropped.
 */
export function describeImportChanges(
	rows: ImportAuditRow[],
	lookups: ImportChangeLookups,
): ImportChange[] {
	const appointmentRows = new Map<
		string,
		{ action: string; detail: Record<string, unknown> }[]
	>();
	const result: ImportChange[] = [];
	for (const row of rows) {
		const appointmentId = importedAppointmentId(row);
		if (appointmentId) {
			const group = appointmentRows.get(appointmentId) ?? [];
			group.push({
				action: row.action,
				detail: recordSchema.parse(row.detail),
			});
			appointmentRows.set(appointmentId, group);
		} else {
			result.push(...describeRow(row, lookups));
		}
	}
	for (const [appointmentId, group] of appointmentRows) {
		result.push(...describeAppointment(appointmentId, group, lookups));
	}
	return result;
}
