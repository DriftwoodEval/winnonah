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
			"old and missing from TA",
			[emr({ startTime: new Date("2024-01-05T15:00:00Z") })],
			[],
			["emrOnly"],
		],
		[
			"missing from TA, evaluator not downloaded",
			[emr({ evaluatorNpi: NOT_EXPORTED })],
			[],
			["noExport"],
		],
		[
			"missing from TA, archived evaluator",
			[emr({ evaluatorNpi: ARCHIVED })],
			[],
			[],
		],
		[
			"missing from the EMR, archived evaluator",
			[],
			[ta({ evaluatorNpi: ARCHIVED })],
			[],
		],
		[
			"moved off an archived evaluator in TA only",
			[emr({ evaluatorNpi: ARCHIVED })],
			[ta()],
			["different"],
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
			{ label: "Status", emr: "Scheduled", ta: "Cancelled" },
			{
				label: "Start",
				emr: "Jan 5, 2027 10:00 AM",
				ta: "Jan 5, 2027 11:00 AM",
			},
			{ label: "Evaluator", emr: "Dr. Active", ta: "Dr. Other" },
			{ label: "CPT code", emr: "None", ta: "90791" },
		]);
	});

	it("says why the import skipped an appointment", () => {
		const [client] = run({
			taRecords: [
				...inTa,
				ta({}, { id: "ignored" }),
				ta({ startTime: "2025-06-30T15:00:00" }, { id: "old" }),
			],
			ignoredAppointmentIds: ["ignored"],
		});
		expect(client?.mismatches.map((m) => m.description)).toEqual([
			"Dr. Active, 90791, On the sync's ignore list",
			"Dr. Active, 90791, Too old to be imported",
		]);
	});
});

describe("clients", () => {
	const removed = (therapists: number[]) => [
		taClient(10, therapists, new Date()),
	];
	it.each<[string, Partial<TaMismatchInput>, string[]]>([
		["never in TA", {}, ["client"]],
		["removed from TA", { taRecords: removed([ACTIVE]) }, ["client"]],
		["last with an archived evaluator", { taRecords: removed([ARCHIVED]) }, []],
		[
			"only ever seen by an archived evaluator",
			{ appointments: [emr({ evaluatorNpi: ARCHIVED })] },
			[],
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
