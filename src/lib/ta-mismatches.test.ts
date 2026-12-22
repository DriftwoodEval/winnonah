import { describe, expect, it } from "vitest";
import {
	type EmrAppointment,
	findTaMismatches,
	type TaMismatchInput,
	type TaRecord,
} from "./ta-mismatches";

const ACTIVE = 1;
const ARCHIVED = 2;
const NOT_EXPORTED = 3;
const OTHER = 4;

const emr = (overrides: Partial<EmrAppointment> = {}): EmrAppointment => ({
	id: "a1",
	clientId: 10,
	evaluatorNpi: ACTIVE,
	startTime: new Date("2027-01-05T15:00:00Z"),
	endTime: new Date("2027-01-05T17:00:00Z"),
	cpt: "90791",
	daEval: "DA",
	cancelled: false,
	billingOnly: false,
	...overrides,
});

const ta = (
	fields: Record<string, unknown> = {},
	overrides: Partial<TaRecord> = {},
): TaRecord => {
	const npi = (fields.evaluatorNpi as number | undefined) ?? ACTIVE;
	return {
		kind: "appointment",
		id: "a1",
		clientId: 10,
		removedAt: null,
		data: {
			therapists: [npi],
			fields: {
				startTime: "2027-01-05T15:00:00",
				endTime: "2027-01-05T17:00:00",
				evaluatorNpi: npi,
				cpt: "90791",
				cancelled: false,
				...fields,
			},
		},
		...overrides,
	};
};

const taClient = (
	id: number,
	therapists = [ACTIVE],
	removedAt: Date | null = null,
): TaRecord => ({
	kind: "client",
	id: String(id),
	clientId: id,
	removedAt,
	data: { therapists, fields: {} },
});

/** Always in the export, so that the active evaluators count as downloaded. */
const BASELINE = [
	taClient(99, [ACTIVE, OTHER]),
	ta({ cancelled: true }, { id: "baseline", clientId: 99 }),
];

const run = (input: Partial<TaMismatchInput>) =>
	findTaMismatches({
		clients: [
			{ id: 10, hash: "h10", fullName: "Ann Lee", status: true },
			{ id: 99, hash: "h99", fullName: "Zed Ok", status: true },
		],
		appointments: [],
		evaluators: [
			{ npi: ACTIVE, name: "Dr. Active", archived: false },
			{ npi: ARCHIVED, name: "Dr. Archived", archived: true },
			{ npi: NOT_EXPORTED, name: "Dr. Missing", archived: false },
			{ npi: OTHER, name: "Dr. Other", archived: false },
		],
		ignoredAppointmentIds: [],
		includeInactive: false,
		includeArchivedEvaluators: false,
		...input,
		taRecords: [...BASELINE, ...(input.taRecords ?? [])],
	});
const categories = (input: Partial<TaMismatchInput>) =>
	run(input).flatMap((c) => c.mismatches.map((m) => m.category));

describe("appointments", () => {
	const inTa = [taClient(10)];
	it.each<[string, EmrAppointment[], TaRecord[], string[]]>([
		["the same on both sides", [emr()], [ta()], []],
		["missing from TA", [emr()], [], ["emrOnly"]],
		[
			"removed from TA",
			[emr()],
			[ta({}, { removedAt: new Date() })],
			["emrOnly"],
		],
		["missing from the EMR", [], [ta()], ["taOnly"]],
		["cancelled in the EMR and not in TA", [emr({ cancelled: true })], [], []],
		["cancelled in TA and not in the EMR", [], [ta({ cancelled: true })], []],
		[
			"cancelled on both sides with different times",
			[emr({ cancelled: true })],
			[ta({ cancelled: true, startTime: "2027-01-06T15:00:00" })],
			[],
		],
		[
			"in the past and missing from TA",
			[emr({ startTime: new Date("2025-07-01T15:00:00Z") })],
			[],
			["emrOnly"],
		],
		[
			"missing from TA, evaluator not downloaded",
			[emr({ evaluatorNpi: NOT_EXPORTED })],
			[],
			["noExport"],
		],
	])("%s", (_, appointments, records, expected) => {
		expect(
			categories({ appointments, taRecords: [...inTa, ...records] }),
		).toEqual(expected);
	});

	it("shows each differing field from both sides in business time", () => {
		const [client] = run({
			appointments: [emr({ cpt: null })],
			taRecords: [
				...inTa,
				ta({
					startTime: "2027-01-05T16:00:00",
					endTime: null,
					evaluatorNpi: OTHER,
					cancelled: true,
				}),
			],
		});
		expect(client?.mismatches[0]?.fields).toEqual([
			{ name: "cancelled", label: "Status", emr: "Scheduled", ta: "Cancelled" },
			{
				name: "startTime",
				label: "Start",
				emr: "Jan 5, 2027 10:00 AM",
				ta: "Jan 5, 2027 11:00 AM",
			},
			{
				name: "evaluatorNpi",
				label: "Evaluator",
				emr: "Dr. Active",
				ta: "Dr. Other",
			},
			{ name: "cpt", label: "CPT code", emr: "None", ta: "90791" },
		]);
	});

	it.each<[string, Partial<EmrAppointment>, Record<string, unknown>]>([
		[
			"before July 2025",
			{ startTime: new Date("2025-06-30T15:00:00Z") },
			{ startTime: "2025-06-30T15:00:00" },
		],
		["billing-only", { billingOnly: true }, { endTime: "2027-01-05T15:15:00" }],
		["a report CPT code", { billingOnly: true }, { cpt: "96130" }],
		["on the ignore list", { id: "ignored" }, {}],
	])(
		"skips an appointment on either side that is %s",
		(_, emrFields, taFields) => {
			const id = emrFields.id ?? "a1";
			const ignoredAppointmentIds = ["ignored"];
			expect(
				categories({
					appointments: [emr(emrFields)],
					taRecords: inTa,
					ignoredAppointmentIds,
				}),
			).toEqual([]);
			expect(
				categories({
					taRecords: [...inTa, ta(taFields, { id })],
					ignoredAppointmentIds,
				}),
			).toEqual([]);
		},
	);
});

it("dates an appointment and client removed from TA", () => {
	const removedAt = new Date("2027-01-02T12:00:00Z");
	const [client] = run({
		appointments: [emr()],
		taRecords: [taClient(10, [ACTIVE], removedAt), ta({}, { removedAt })],
	});
	const change = { label: "Removed from TA", at: removedAt };
	expect(client?.mismatches.map((m) => m.change)).toEqual([change, change]);
});

describe("clients", () => {
	const removed = (therapists: number[]) => [
		taClient(10, therapists, new Date()),
	];
	it.each<[string, Partial<TaMismatchInput>, string[]]>([
		["never in TA", {}, ["client"]],
		["removed from TA", { taRecords: removed([ACTIVE]) }, ["client"]],
		[
			"only ever seen by an evaluator who was not downloaded",
			{ appointments: [emr({ evaluatorNpi: NOT_EXPORTED })] },
			["noExport", "noExport"],
		],
		[
			"with an evaluator who was not downloaded",
			{ taRecords: removed([NOT_EXPORTED]) },
			["noExport"],
		],
		["in TA only", { clients: [], taRecords: [] }, ["taOnly"]],
	])("%s", (_, input, expected) => {
		expect(categories(input)).toEqual(expected);
	});

	it("lists inactive clients only when asked", () => {
		const clients = [
			{ id: 10, hash: "h10", fullName: "Ann Lee", status: false },
			{ id: 99, hash: "h99", fullName: "Zed Ok", status: true },
		];
		expect(run({ clients })).toEqual([]);
		expect(run({ clients, includeInactive: true })).toHaveLength(1);
	});
});

describe("archived evaluators", () => {
	const inTa = [taClient(10)];
	it.each<[string, Partial<TaMismatchInput>, string[]]>([
		[
			"appointment missing from TA",
			{ appointments: [emr({ evaluatorNpi: ARCHIVED })], taRecords: inTa },
			["noExport"],
		],
		[
			"appointment missing from the EMR",
			{ taRecords: [...inTa, ta({ evaluatorNpi: ARCHIVED })] },
			["taOnly"],
		],
		[
			"appointment that differs",
			{
				appointments: [emr({ cpt: "96136" })],
				taRecords: [...inTa, ta({ evaluatorNpi: ARCHIVED })],
			},
			["different"],
		],
		[
			"client removed from TA",
			{ taRecords: [taClient(10, [ARCHIVED], new Date())] },
			["noExport"],
		],
	])("hides a %s unless asked", (_, input, expected) => {
		expect(categories(input)).toEqual([]);
		expect(categories({ ...input, includeArchivedEvaluators: true })).toEqual(
			expected,
		);
	});

	it("always shows an appointment TA moved to a current evaluator", () => {
		expect(
			categories({
				appointments: [emr({ evaluatorNpi: ARCHIVED })],
				taRecords: [...inTa, ta()],
			}),
		).toEqual(["different"]);
	});
});
