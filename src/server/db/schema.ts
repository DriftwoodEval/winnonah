import { relations, sql } from "drizzle-orm";
import {
	foreignKey,
	index,
	mysqlTableCreator,
	primaryKey,
	uniqueIndex,
} from "drizzle-orm/mysql-core";
import type { AdapterAccount } from "next-auth/adapters";
import type z from "zod";
import { CLIENT_COLOR_KEYS } from "~/lib/colors";
import {
	IN_PERSON_ASSESSMENT_STATUSES,
	QUESTIONNAIRE_STATUSES,
} from "~/lib/constants";
import type { PinnedList } from "~/lib/pinned-list";
import type { UserPreferences } from "~/lib/preferences";
import type { RunSummary } from "~/lib/run-summary";
import type { PermissionsObject } from "~/lib/types";
import type {
	AdditionalInsuranceAppointments,
	appointmentSyncConfigSchema,
	issueReportRecipientsSchema,
	postVisitMessageConfigSchema,
	pythonConfigSchema,
	referralDataSchema,
} from "~/lib/validations/config";
import { ISSUE_REPORT_PRIORITIES } from "~/lib/validations/config";

/**
 * @see https://orm.drizzle.team/docs/goodies#multi-project-schema
 */
export const createTable = mysqlTableCreator((name) => `emr_${name}`);

export const evaluators = createTable("evaluator", (d) => ({
	npi: d.int().notNull().primaryKey(),
	providerName: d.varchar({ length: 255 }).notNull(),
	email: d.varchar({ length: 255 }).notNull().unique(),
	outOfOfficePriority: d.boolean().notNull().default(false),
	archived: d.boolean().notNull().default(false),
	appointmentDurations: d
		.json("appointmentDurations")
		.$type<Record<string, number>>()
		.notNull()
		.default({}),
	allowedAppointmentTypes: d
		.json("allowedAppointmentTypes")
		.$type<string[]>()
		.notNull()
		.default(["DA", "EVAL", "DAEVAL"]),
	writesOwnReports: d.boolean().notNull().default(false),
	evaluatorDashboard: d.boolean().notNull().default(false),
	driveFolderId: d.varchar({ length: 255 }),
	evalDriveFolderId: d.varchar({ length: 255 }),
	// Index into USER_COLORS; unique so no two evaluators share a color.
	color: d.tinyint().unique(),
}));

export const insurances = createTable("insurance", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	shortName: d.varchar({ length: 255 }).notNull().unique(),
	preAuthNeeded: d.boolean().notNull().default(false),
	preAuthLockin: d.boolean().notNull().default(false),
	// Billing CSV rows with this insurance are not counted as an outstanding
	// balance.
	ignoreBalance: d.boolean().notNull().default(false),
	appointmentsRequired: d.int().notNull().default(1),
	additionalAppts: d
		.json("additionalAppts")
		.$type<AdditionalInsuranceAppointments>()
		.notNull()
		.default({ maxUnitsPerDay: 6 }),
}));

export const insuranceAliases = createTable("insurance_alias", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	name: d.varchar({ length: 255 }).notNull().unique(),
	insuranceId: d
		.int()
		.notNull()
		.references(() => insurances.id, { onDelete: "cascade" }),
}));

export const evaluatorsToInsurances = createTable(
	"evaluators_to_insurances",
	(d) => ({
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
		insuranceId: d
			.int()
			.notNull()
			.references(() => insurances.id, { onDelete: "cascade" }),
	}),
	(t) => [primaryKey({ columns: [t.evaluatorNpi, t.insuranceId] })],
);

export const schoolDistricts = createTable("school_district", (d) => ({
	id: d.int().notNull().primaryKey(),
	shortName: d.varchar({ length: 255 }),
	fullName: d.varchar({ length: 255 }).notNull(),
	// Charter schools are stored in the same table so they appear in the
	// QSuite records-contact picker and resolve through the same
	// config.records_emails map. records-request.py uses this flag to tell a
	// charter-school consent form from a public-district one.
	isCharter: d.boolean().notNull().default(false),
}));

export const zipCodes = createTable("zip_code", (d) => ({
	zip: d.varchar({ length: 5 }).notNull().primaryKey(),
}));

export const blockedSchoolDistricts = createTable(
	"blocked_school_district",
	(d) => ({
		evaluatorNpi: d.int().notNull(),
		schoolDistrictId: d.int().notNull(),
	}),
	(t) => [
		primaryKey({ columns: [t.evaluatorNpi, t.schoolDistrictId] }),
		foreignKey({
			columns: [t.evaluatorNpi],
			foreignColumns: [evaluators.npi],
			name: "blocked_districts_evaluator_fk",
		}).onDelete("cascade"),
		foreignKey({
			columns: [t.schoolDistrictId],
			foreignColumns: [schoolDistricts.id],
			name: "blocked_districts_district_fk",
		}).onDelete("cascade"),
	],
);

export const blockedZipCodes = createTable(
	"blocked_zip_code",
	(d) => ({
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
		zipCode: d
			.varchar({ length: 5 })
			.notNull()
			.references(() => zipCodes.zip, { onDelete: "cascade" }),
	}),
	(t) => [primaryKey({ columns: [t.evaluatorNpi, t.zipCode] })],
);

export const evaluatorRelations = relations(evaluators, ({ many }) => ({
	offices: many(evaluatorOffices),
	blockedSchoolDistricts: many(blockedSchoolDistricts),
	blockedZipCodes: many(blockedZipCodes),
	insurances: many(evaluatorsToInsurances),
	users: many(users),
}));

export const insurancesRelations = relations(insurances, ({ many }) => ({
	evaluators: many(evaluatorsToInsurances),
	aliases: many(insuranceAliases),
}));

export const insuranceAliasesRelations = relations(
	insuranceAliases,
	({ one }) => ({
		insurance: one(insurances, {
			fields: [insuranceAliases.insuranceId],
			references: [insurances.id],
		}),
	}),
);

export const evaluatorsToInsurancesRelations = relations(
	evaluatorsToInsurances,
	({ one }) => ({
		evaluator: one(evaluators, {
			fields: [evaluatorsToInsurances.evaluatorNpi],
			references: [evaluators.npi],
		}),
		insurance: one(insurances, {
			fields: [evaluatorsToInsurances.insuranceId],
			references: [insurances.id],
		}),
	}),
);

export const schoolDistrictRelations = relations(
	schoolDistricts,
	({ many }) => ({
		blockedEvaluators: many(blockedSchoolDistricts),
	}),
);

export const zipCodeRelations = relations(zipCodes, ({ many }) => ({
	blockedEvaluators: many(blockedZipCodes),
}));

export const blockedSchoolDistrictsRelations = relations(
	blockedSchoolDistricts,
	({ one }) => ({
		evaluator: one(evaluators, {
			fields: [blockedSchoolDistricts.evaluatorNpi],
			references: [evaluators.npi],
		}),
		schoolDistrict: one(schoolDistricts, {
			fields: [blockedSchoolDistricts.schoolDistrictId],
			references: [schoolDistricts.id],
		}),
	}),
);

export const blockedZipCodesRelations = relations(
	blockedZipCodes,
	({ one }) => ({
		evaluator: one(evaluators, {
			fields: [blockedZipCodes.evaluatorNpi],
			references: [evaluators.npi],
		}),
		zipCode: one(zipCodes, {
			fields: [blockedZipCodes.zipCode],
			references: [zipCodes.zip],
		}),
	}),
);

export const offices = createTable("office", (d) => ({
	key: d.varchar({ length: 255 }).notNull().primaryKey(),
	prettyName: d.varchar({ length: 255 }).notNull(),
	locationPhrase: d.varchar({ length: 500 }),
	// The confirmed street address the coordinates were looked up from.
	address: d.varchar({ length: 500 }),
	latitude: d.decimal({ precision: 10, scale: 8 }).notNull(),
	longitude: d.decimal({ precision: 11, scale: 8 }).notNull(),
	// Archived offices stay on past appointments and availability but are
	// hidden from pickers and excluded from closest-office ranking.
	archived: d.boolean().notNull().default(false),
}));

export const officesRelations = relations(offices, ({ many }) => ({
	evaluators: many(evaluatorOffices),
}));

export const evaluatorOffices = createTable(
	"evaluator_office",
	(d) => ({
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
		officeKey: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => offices.key, { onDelete: "cascade" }),
	}),
	(t) => [primaryKey({ columns: [t.evaluatorNpi, t.officeKey] })],
);

export const evaluatorOfficesRelations = relations(
	evaluatorOffices,
	({ one }) => ({
		evaluator: one(evaluators, {
			fields: [evaluatorOffices.evaluatorNpi],
			references: [evaluators.npi],
		}),
		office: one(offices, {
			fields: [evaluatorOffices.officeKey],
			references: [offices.key],
		}),
	}),
);

export const clients = createTable(
	"client",
	(d) => ({
		id: d.int().notNull().primaryKey(),
		hash: d.varchar({ length: 255 }).notNull(),
		status: d.boolean().notNull().default(true),
		asanaId: d.varchar({ length: 255 }),
		archivedInAsana: d.boolean().notNull().default(false),
		driveId: d.varchar({ length: 255 }),
		driveFolderEvaluatorNpi: d
			.int()
			.references(() => evaluators.npi, { onDelete: "set null" }),
		driveFolderIsEval: d.boolean().notNull().default(false),
		// The appointment the Drive folder is currently filed and named for.
		driveFolderAppointmentId: d.varchar({ length: 255 }),
		// The Drive folder ID it was in before being filed for that appointment, so
		// a cancellation can put it back. Null when that isn't known.
		driveFolderOriginId: d.varchar({ length: 255 }),
		// The Drive folder ID it was filed into. If it is no longer there, staff
		// moved it by hand and a cancellation leaves it where it is.
		driveFolderPlacedId: d.varchar({ length: 255 }),
		addedDate: d.date({ mode: "string" }),
		dob: d.date({ mode: "string" }).notNull(),
		firstName: d.varchar({ length: 255 }).notNull(),
		lastName: d.varchar({ length: 255 }).notNull(),
		preferredName: d.varchar({ length: 255 }),
		fullName: d.varchar({ length: 255 }).notNull(),
		address: d.varchar({ length: 255 }),
		schoolDistrict: d.varchar({ length: 255 }),
		latitude: d.decimal({ precision: 10, scale: 8 }),
		longitude: d.decimal({ precision: 11, scale: 8 }),
		primaryInsurance: d.varchar({ length: 255 }),
		secondaryInsurance: d.json("secondaryInsurance").$type<string[]>(),
		// Set by the billing CSV sync: the client's open balance in dollars, from
		// billing rows whose insurance is not marked ignoreBalance. 0 when none.
		outstandingBalance: d
			.decimal({ precision: 10, scale: 2, mode: "number" })
			.notNull()
			.default(0),
		qualCategory: d.varchar({ length: 255 }),
		paymentCategory: d.varchar({ length: 255 }),
		medicaidOrganization: d.varchar({ length: 255 }),
		// Portal "Provider ID" (e.g. "HM4200"); matched against insurance aliases
		// before the Organization name.
		medicaidProviderId: d.varchar({ length: 255 }),
		medicaidCarrier1: d.varchar({ length: 255 }),
		medicaidCarrier2: d.varchar({ length: 255 }),
		limitedBenefit: d.varchar({ length: 255 }),
		medicaidSpecialProgram: d.varchar({ length: 255 }),
		medicaidSpecialProgramMessage: d.varchar({ length: 500 }),
		// Raw "Beneficiary is:" value from the portal, e.g. "ELIGIBLE" or "INELIGIBLE".
		medicaidBeneficiaryStatus: d.varchar({ length: 50 }),
		// The policy whose insurance number the last successful portal lookup used.
		medicaidPolicyId: d.varchar({ length: 36 }),
		medicaidCheckedAt: d.timestamp(),
		// True when the last portal lookup could not find the client.
		medicaidNotFound: d.boolean().notNull().default(false),
		// True when staff asked for a fresh portal lookup. The next Medicaid run
		// checks the client regardless of medicaidCheckedAt and clears the flag.
		medicaidRecheck: d.boolean().notNull().default(false),
		precertExpires: d.date({ mode: "string" }),
		privatePay: d.boolean().notNull().default(false),
		sessionStartedAt: d.timestamp(),
		deactivatedAt: d.timestamp(),
		asdAdhd: d.mysqlEnum([
			"ASD",
			"ADHD",
			"ASD+ADHD",
			"ASD+LD",
			"ADHD+LD",
			"LD",
		]),
		language: d.varchar({ length: 255 }).default("English"),
		paAssignedTo: d.varchar({ length: 255 }),
		phoneNumber: d.varchar({ length: 255 }),
		email: d.varchar({ length: 255 }),
		gender: d.mysqlEnum(["Male", "Female", "Other"]),
		color: d.mysqlEnum("color", CLIENT_COLOR_KEYS).notNull().default("gray"),
		highPriority: d.boolean().notNull().default(false),
		babyNet: d.boolean().notNull().default(false),
		autismStop: d.boolean().notNull().default(false),
		alreadyDx: d.boolean().notNull().default(false),
		pause: d.boolean().notNull().default(false),
		eiContactId: d
			.int()
			.references(() => eiContacts.id, { onDelete: "set null" }),
		eiRemindersEnabled: d.boolean().notNull().default(false),
		interpreterId: d
			.int()
			.references(() => interpreters.id, { onDelete: "set null" }),
		interpreterRemindersEnabled: d.boolean().notNull().default(false),
		flag: d.varchar({ length: 255 }),
		taHash: d.varchar({ length: 255 }),
		taUser: d.varchar({ length: 255 }),
		recordsNeeded: d.mysqlEnum("recordsNeeded", ["Needed", "Not Needed"]),
		babyNetERNeeded: d.boolean().notNull().default(false),
		babyNetERDownloaded: d.boolean().notNull().default(false),
		evaluationInProcess: d.boolean().notNull().default(false),
		evaluationInProcessAt: d.timestamp(),
		referralSource: d.varchar({ length: 255 }),
		referralData: d
			.json("referralData")
			.$type<z.infer<typeof referralDataSchema>>(),
		assessmentData: d
			.json()
			.$type<import("~/lib/billing").AssessmentSnapshot>(),
	}),
	(t) => [
		index("hash_idx").on(t.hash),
		index("district_idx").on(t.schoolDistrict),
		index("dob_idx").on(t.dob),
		index("added_date_idx").on(t.addedDate),
		index("insurance_idx").on(t.primaryInsurance),
		index("coords_idx").on(t.latitude, t.longitude),
		index("status_idx").on(t.status),
	],
);

// Directory of Early Intervention coordinators, shared across clients so the
// same EI's number only needs to be entered once.
export const eiContacts = createTable(
	"ei_contact",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		name: d.varchar({ length: 255 }).notNull(),
		phoneNumber: d.varchar({ length: 255 }).notNull(),
	}),
	(t) => [index("ei_contact_phone_idx").on(t.phoneNumber)],
);

export const eiContactsRelations = relations(eiContacts, ({ many }) => ({
	clients: many(clients),
}));

// Directory of interpreters, shared across clients so the same interpreter's
// number only needs to be entered once. An interpreter can cover several
// languages.
export const interpreters = createTable(
	"interpreter",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		name: d.varchar({ length: 255 }).notNull(),
		phoneNumber: d.varchar({ length: 255 }).notNull(),
		languages: d.json().$type<string[]>().notNull(),
	}),
	(t) => [index("interpreter_phone_idx").on(t.phoneNumber)],
);

export const interpretersRelations = relations(interpreters, ({ many }) => ({
	clients: many(clients),
}));

export const officeDriveTimes = createTable(
	"office_drive_time",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		officeKey: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => offices.key, { onDelete: "cascade" }),
		// By-car duration and distance from the client to this office, from
		// Waze. Null means the last lookup failed (bad coords, Waze error),
		// not that the office is unreachable.
		durationMinutes: d.decimal({ precision: 6, scale: 1 }),
		distanceMiles: d.decimal({ precision: 6, scale: 1 }),
		computedAt: d.timestamp().notNull(),
	}),
	(t) => [primaryKey({ columns: [t.clientId, t.officeKey] })],
);

export const officeDriveTimesRelations = relations(
	officeDriveTimes,
	({ one }) => ({
		client: one(clients, {
			fields: [officeDriveTimes.clientId],
			references: [clients.id],
		}),
		office: one(offices, {
			fields: [officeDriveTimes.officeKey],
			references: [offices.key],
		}),
	}),
);

export const clientRelated = createTable(
	"client_related",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		relatedClientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
	}),
	(t) => [primaryKey({ columns: [t.clientId, t.relatedClientId] })],
);

export const notes = createTable(
	"note",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		content: d.json("content"),
		title: d.text(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
		updatedBy: d.varchar({ length: 255 }),
	}),
	(t) => [index("note_client_idx").on(t.clientId)],
);

export const noteHistory = createTable(
	"note_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		noteId: d
			.int()
			.notNull()
			.references(() => notes.clientId, { onDelete: "cascade" }),
		content: d.json("content").notNull(),
		title: d.text(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("note_history_note_idx").on(t.noteId)],
);

export const noteRelations = relations(notes, ({ one, many }) => ({
	client: one(clients, {
		fields: [notes.clientId],
		references: [clients.id],
	}),
	history: many(noteHistory),
}));

export const noteHistoryRelations = relations(noteHistory, ({ one }) => ({
	note: one(notes, {
		fields: [noteHistory.noteId],
		references: [notes.clientId],
	}),
}));

export const externalRecords = createTable(
	"external_record",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		content: d.json("content"),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
		updatedBy: d.varchar({ length: 255 }),
	}),
	(t) => [index("note_client_idx").on(t.clientId)],
);

export const externalRecordHistory = createTable(
	"external_record_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		externalRecordId: d.int().notNull(),
		content: d.json("content").notNull(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("external_record_history_idx").on(t.externalRecordId),
		foreignKey({
			columns: [t.externalRecordId],
			foreignColumns: [externalRecords.clientId],
			name: "external_record_id_fk",
		}).onDelete("cascade"),
	],
);

export const externalRecordRequests = createTable(
	"external_record_request",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		requestedDate: d.date({ mode: "string" }),
		holdUntil: d.date({ mode: "string" }),
		customMessage: d.text(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		createdBy: d.varchar({ length: 255 }),
	}),
	(t) => [index("external_record_request_client_idx").on(t.clientId)],
);

export const externalRecordsRelations = relations(
	externalRecords,
	({ one, many }) => ({
		client: one(clients, {
			fields: [externalRecords.clientId],
			references: [clients.id],
		}),
		history: many(externalRecordHistory),
		requests: many(externalRecordRequests),
	}),
);

export const externalRecordRequestsRelations = relations(
	externalRecordRequests,
	({ one }) => ({
		externalRecord: one(externalRecords, {
			fields: [externalRecordRequests.clientId],
			references: [externalRecords.clientId],
		}),
	}),
);

export const externalRecordsHistoryRelations = relations(
	externalRecordHistory,
	({ one }) => ({
		externalRecord: one(externalRecords, {
			fields: [externalRecordHistory.externalRecordId],
			references: [externalRecords.clientId],
		}),
	}),
);

export const tasks = createTable(
	"task",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		type: d.varchar("type", { length: 64 }).notNull(),
		status: d
			.mysqlEnum("status", ["running", "completed", "failed"])
			.notNull()
			.default("running"),
		label: d.varchar("label", { length: 255 }).notNull(),
		detail: d.varchar("detail", { length: 255 }),
		progressCurrent: d.int(),
		progressTotal: d.int(),
		error: d.text("error"),
		summary: d.json("summary").$type<RunSummary>(),
		startedAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		completedAt: d.timestamp(),
	}),
	(t) => [
		index("task_status_idx").on(t.status),
		index("task_started_idx").on(t.startedAt),
	],
);

export const faxCategorizations = createTable(
	"fax_categorization",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		driveFileId: d.varchar({ length: 255 }).notNull().unique(),
		fileName: d.varchar({ length: 255 }).notNull(),
		discoveredAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		category: d.mysqlEnum("category", [
			"Referral",
			"Records Request",
			"Insurance",
			"Insurance Denial",
			"Insurance Approval",
			"Status Update Request",
			"Patient Documents",
			"Unsure",
		]),
		llmCategory: d.mysqlEnum([
			"Referral",
			"Records Request",
			"Insurance",
			"Insurance Denial",
			"Insurance Approval",
			"Status Update Request",
			"Patient Documents",
			"Unsure",
		]),
		confidence: d.decimal("confidence", { precision: 5, scale: 4 }),
		status: d
			.mysqlEnum("status", ["pending", "reviewed"])
			.notNull()
			.default("pending"),
		extractedText: d.text(),
		llmRawOutput: d.json(),
		reviewedAt: d.timestamp(),
		reviewedBy: d.varchar({ length: 255 }),
		reprocessRequestedAt: d.timestamp(),
		lastReprocessedAt: d.timestamp(),
	}),
	(t) => [
		index("fax_categorization_status_idx").on(t.status),
		index("fax_categorization_discovered_idx").on(t.discoveredAt),
	],
);

export const faxCategorizationClientLinks = createTable(
	"fax_categorization_client_link",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		faxCategorizationId: d.int().notNull(),
		clientId: d.int().notNull(),
		source: d.mysqlEnum("source", ["llm", "manual"]).notNull(),
		matchedName: d.varchar({ length: 255 }),
		confidence: d.decimal("confidence", { precision: 5, scale: 4 }),
		confirmed: d.boolean().notNull().default(false),
		rejected: d.boolean().notNull().default(false),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		reviewedBy: d.varchar({ length: 255 }),
	}),
	(t) => [
		uniqueIndex("fax_categorization_client_link_unique").on(
			t.faxCategorizationId,
			t.clientId,
		),
		index("fax_categorization_client_link_fax_idx").on(t.faxCategorizationId),
		index("fax_categorization_client_link_client_idx").on(t.clientId),
		foreignKey({
			columns: [t.faxCategorizationId],
			foreignColumns: [faxCategorizations.id],
			name: "fax_categorization_client_link_fax_fk",
		}).onDelete("cascade"),
		foreignKey({
			columns: [t.clientId],
			foreignColumns: [clients.id],
			name: "fax_categorization_client_link_client_fk",
		}).onDelete("cascade"),
	],
);

export const faxCategorizationsRelations = relations(
	faxCategorizations,
	({ many }) => ({
		links: many(faxCategorizationClientLinks),
	}),
);

export const faxCategorizationClientLinksRelations = relations(
	faxCategorizationClientLinks,
	({ one }) => ({
		fax: one(faxCategorizations, {
			fields: [faxCategorizationClientLinks.faxCategorizationId],
			references: [faxCategorizations.id],
		}),
		client: one(clients, {
			fields: [faxCategorizationClientLinks.clientId],
			references: [clients.id],
		}),
	}),
);

export const DDS_REQUEST_STATUSES = [
	"pending",
	"approved",
	"denied",
	"sent",
] as const;

// One row per client matched on a Disability Determination Services fax: the
// psychological evaluation PDF from the client's Drive folder that staff
// approve (or deny) sending. selectedFile* starts as the most recent matching
// PDF and staff can swap it for another file from the folder.
export const ddsFaxRequests = createTable(
	"dds_fax_request",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		faxCategorizationId: d.int().notNull(),
		clientId: d.int().notNull(),
		selectedFileId: d.varchar({ length: 255 }),
		selectedFileName: d.varchar({ length: 255 }),
		// Staff-written text for a request sent as the cover page alone (no PDF).
		coverNote: d.text(),
		status: d.mysqlEnum(DDS_REQUEST_STATUSES).notNull().default("pending"),
		decidedAt: d.timestamp(),
		decidedBy: d.varchar({ length: 255 }),
		sentAt: d.timestamp(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		uniqueIndex("dds_fax_request_unique").on(t.faxCategorizationId, t.clientId),
		index("dds_fax_request_status_idx").on(t.status),
		foreignKey({
			columns: [t.faxCategorizationId],
			foreignColumns: [faxCategorizations.id],
			name: "dds_fax_request_fax_fk",
		}).onDelete("cascade"),
		foreignKey({
			columns: [t.clientId],
			foreignColumns: [clients.id],
			name: "dds_fax_request_client_fk",
		}).onDelete("cascade"),
	],
);

export const ddsFaxRequestsRelations = relations(ddsFaxRequests, ({ one }) => ({
	fax: one(faxCategorizations, {
		fields: [ddsFaxRequests.faxCategorizationId],
		references: [faxCategorizations.id],
	}),
	client: one(clients, {
		fields: [ddsFaxRequests.clientId],
		references: [clients.id],
	}),
}));

export const adminReview = createTable("admin_review", (d) => ({
	clientId: d
		.int()
		.notNull()
		.primaryKey()
		.references(() => clients.id, { onDelete: "cascade" }),
	content: d.json("content"),
	enabled: d.boolean().notNull().default(false),
	waiting: d.boolean().notNull().default(false),
	// Calendar date when the nightly sync turns a disabled review back on.
	remindOn: d.date({ mode: "string" }),
	// Assignee the review goes to when the reminder fires. Null keeps the current one.
	remindUserEmail: d.varchar({ length: 255 }),
	// Who set the reminder, named in the email sent when it fires.
	remindSetBy: d.varchar({ length: 255 }),
	claimedUserEmail: d.varchar({ length: 255 }),
	createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	updatedBy: d.varchar({ length: 255 }),
	submittedToNotesAt: d.timestamp(),
}));

export const adminReviewHistory = createTable(
	"admin_review_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reviewId: d.int().notNull(),
		content: d.json("content").notNull(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("admin_review_history_idx").on(t.reviewId),
		foreignKey({
			columns: [t.reviewId],
			foreignColumns: [adminReview.clientId],
			name: "admin_review_id_fk",
		}).onDelete("cascade"),
	],
);

export const adminReviewClaimHistory = createTable(
	"admin_review_claim_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reviewId: d.int().notNull(),
		userEmail: d.varchar({ length: 255 }).notNull(),
		setBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("admin_review_claim_history_idx").on(t.reviewId),
		foreignKey({
			columns: [t.reviewId],
			foreignColumns: [adminReview.clientId],
			name: "admin_review_claim_history_id_fk",
		}).onDelete("cascade"),
	],
);

/**
 * A user's "mute" mark on a client in one dashboard list. The row
 * hides the client from that list for that user until the client leaves the
 * list, at which point it is deleted (see `listDismissals.prune`).
 */
export const listDismissals = createTable(
	"list_dismissal",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		userId: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		listKey: d.varchar({ length: 255 }).notNull(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		note: d.varchar({ length: 500 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		uniqueIndex("list_dismissal_unique").on(t.userId, t.listKey, t.clientId),
	],
);

export const adminReviewRelations = relations(adminReview, ({ one, many }) => ({
	client: one(clients, {
		fields: [adminReview.clientId],
		references: [clients.id],
	}),
	history: many(adminReviewHistory),
	claimHistory: many(adminReviewClaimHistory),
}));

export const adminReviewHistoryRelations = relations(
	adminReviewHistory,
	({ one }) => ({
		review: one(adminReview, {
			fields: [adminReviewHistory.reviewId],
			references: [adminReview.clientId],
		}),
	}),
);

export const adminReviewClaimHistoryRelations = relations(
	adminReviewClaimHistory,
	({ one }) => ({
		review: one(adminReview, {
			fields: [adminReviewClaimHistory.reviewId],
			references: [adminReview.clientId],
		}),
	}),
);

export const appointments = createTable(
	"appointment",
	(d) => ({
		id: d.varchar({ length: 255 }).notNull().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
		startTime: d.timestamp("startTime").notNull(),
		endTime: d.timestamp("endTime").notNull(),
		cpt: d.varchar({ length: 255 }),
		daEval: d.mysqlEnum(["EVAL", "DA", "DAEVAL"]),
		asdAdhd: d.mysqlEnum([
			"ASD",
			"ADHD",
			"ASD+ADHD",
			"ASD+LD",
			"ADHD+LD",
			"LD",
		]),
		cancelled: d.boolean().notNull().default(false),
		rescheduled: d.boolean().notNull().default(false),
		placeholder: d.boolean().notNull().default(false),
		billingOnly: d.boolean().notNull().default(false),
		locationKey: d.varchar({ length: 255 }),
		calendarEventId: d.varchar({ length: 255 }),
		calendarEventTitle: d.varchar({ length: 255 }),
		confirmedAt: d.timestamp(),
		remindersResetAt: d.timestamp(),
		doNotRemind: d.boolean().notNull().default(false),
		lastTaskCompletedDate: d.date({ mode: "string" }),
		dueDateOverride: d.date({ mode: "string" }),
		reportCompletedAt: d.timestamp(),
		reportCompletedByEmail: d.varchar({
			length: 255,
		}),
		evaluatorDashboardArchivedAt: d.timestamp(),
		// Admin froze the row: evaluators see it grayed out and read-only, same as
		// past due, without changing the due date.
		evaluatorDashboardLocked: d.boolean().notNull().default(false),
		// Staff clicked "Send" on the post-visit TherapyAppointment message; the
		// Python cron sends it and stamps postVisitMessageSentAt.
		postVisitMessageQueuedAt: d.timestamp(),
		postVisitMessageSentAt: d.timestamp(),
	}),
	(t) => [
		index("appointment_start_time_idx").on(t.startTime),
		index("appointment_client_idx").on(t.clientId),
		index("appointment_evaluator_idx").on(t.evaluatorNpi),
	],
);

export const assessmentTypes = createTable("assessment_type", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	name: d.varchar({ length: 255 }).notNull().unique(),
	site: d.varchar({ length: 255 }).notNull(),
	minAge: d.int().notNull(),
	maxAge: d.int().notNull(),
	minutes: d.int(),
	inPerson: d.boolean().notNull().default(false),
}));

export const questionnaireRules = createTable("questionnaire_rule", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	daeval: d.mysqlEnum("daeval", ["DA", "EVAL", "DAEVAL"]).notNull(),
	diagnosis: d.mysqlEnum("diagnosis", ["ASD", "ADHD", "LD"]),
	minAge: d.int().notNull(),
	maxAge: d.int().notNull(),
	questionnaires: d.json("questionnaires").$type<string[]>().notNull(),
	inPersonAssessments: d.json().$type<string[]>(),
}));

export const questionnaires = createTable(
	"questionnaire",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		questionnaireType: d.varchar({ length: 255 }).notNull(),
		link: d.varchar({ length: 255 }),
		sent: d.date({ mode: "string" }),
		status: d.mysqlEnum(QUESTIONNAIRE_STATUSES).default("PENDING"),
		reminded: d.int().default(0),
		lastReminded: d.date({ mode: "string" }),
		// Drive file id of the downloaded PDF, set by the daily PDF check once found.
		pdfFileId: d.varchar({ length: 255 }),
		// Last time the daily PDF check looked in the client's Drive folder.
		pdfCheckedAt: d.timestamp(),
		// What the client texted back, set when reminders stop because they replied.
		responseText: d.text(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	}),
	(t) => [index("questionnaire_client_idx").on(t.clientId)],
);

export const inPersonAssessments = createTable(
	"in_person_assessment",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		assessmentType: d.varchar({ length: 255 }).notNull(),
		status: d.mysqlEnum(IN_PERSON_ASSESSMENT_STATUSES),
		addedDate: d.date({ mode: "string" }),
		appointmentId: d.varchar({ length: 255 }),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	}),
	(t) => [
		index("in_person_assessment_client_idx").on(t.clientId),
		uniqueIndex("in_person_assessment_client_type_unique").on(
			t.clientId,
			t.assessmentType,
		),
	],
);

export const inPersonAssessmentHistory = createTable(
	"in_person_assessment_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		assessmentId: d.int().notNull(),
		content: d.json("content").notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("in_person_assessment_history_idx").on(t.assessmentId),
		foreignKey({
			columns: [t.assessmentId],
			foreignColumns: [inPersonAssessments.id],
			name: "in_person_assessment_history_id_fk",
		}).onDelete("cascade"),
	],
);

export const inPersonAssessmentsRelations = relations(
	inPersonAssessments,
	({ one, many }) => ({
		client: one(clients, {
			fields: [inPersonAssessments.clientId],
			references: [clients.id],
		}),
		history: many(inPersonAssessmentHistory),
	}),
);

export const inPersonAssessmentHistoryRelations = relations(
	inPersonAssessmentHistory,
	({ one }) => ({
		assessment: one(inPersonAssessments, {
			fields: [inPersonAssessmentHistory.assessmentId],
			references: [inPersonAssessments.id],
		}),
	}),
);

// One row per non-English BabyNet client with Medicaid with a newly scheduled
// appointment. The row starts "pending" and shows on the Issues page, where
// staff approve (queues the SCDHHS Special Accommodations email) or deny it.
// The appointment sync sends "approved" rows and marks them "sent". Any row,
// whatever its status, stops the client from being queued again.
export const specialAccommodationsNotices = createTable(
	"special_accommodations_notice",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		status: d
			.mysqlEnum(["pending", "approved", "denied", "sent"])
			.default("pending")
			.notNull(),
		language: d.varchar({ length: 255 }).notNull(),
		medicaidNumber: d.varchar({ length: 255 }).notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		sentAt: d.timestamp(),
	}),
);

export const failures = createTable(
	"failure",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		reason: d.varchar({ length: 767 }).notNull(), // Max length for primary key
		daEval: d.mysqlEnum(["DA", "EVAL", "DAEVAL", "Records"]),
		failedDate: d.date({ mode: "string" }).notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
		reminded: d.int().default(0),
		lastReminded: d.date({ mode: "string" }),
	}),
	(t) => [primaryKey({ columns: [t.clientId, t.reason] })],
);

export const clientRelations = relations(clients, ({ many, one }) => ({
	contacts: many(clientContacts),
	relatedConnections: many(clientRelated, {
		relationName: "client_to_related",
	}),
	questionnaires: many(questionnaires),
	failures: many(failures),
	clientsEvaluators: many(clientsEvaluators),
	primaryInsuranceDetails: one(insuranceAliases, {
		fields: [clients.primaryInsurance],
		references: [insuranceAliases.name],
	}),
	eiContact: one(eiContacts, {
		fields: [clients.eiContactId],
		references: [eiContacts.id],
	}),
	interpreter: one(interpreters, {
		fields: [clients.interpreterId],
		references: [interpreters.id],
	}),
}));

export const clientRelatedRelations = relations(clientRelated, ({ one }) => ({
	client: one(clients, {
		fields: [clientRelated.clientId],
		references: [clients.id],
		relationName: "client_to_related",
	}),
	relatedClientData: one(clients, {
		fields: [clientRelated.relatedClientId],
		references: [clients.id],
		relationName: "related_to_client",
	}),
}));

export const questionnaireRelations = relations(questionnaires, ({ one }) => ({
	client: one(clients, {
		fields: [questionnaires.clientId],
		references: [clients.id],
	}),
}));

export const questionnaireReminderSettings = createTable(
	"questionnaire_reminder_settings",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		stage2OffsetDays: d.int().notNull().default(14),
		stage3OffsetDays: d.int().notNull().default(7),
		escalationSilenceDays: d.int().notNull().default(3),
	}),
);

export const questionnaireReminderTemplates = createTable(
	"questionnaire_reminder_template",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reminderIndex: d.int().notNull(),
		variant: d
			.mysqlEnum("variant", ["DEFAULT", "POSTDA", "POSTEVAL"])
			.notNull(),
		message: d.text().notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
		updatedBy: d.varchar({ length: 255 }),
	}),
	(t) => [
		uniqueIndex("q_reminder_template_stage_variant_idx").on(
			t.reminderIndex,
			t.variant,
		),
	],
);

export const questionnaireReminderOverrides = createTable(
	"questionnaire_reminder_override",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		sent: d.date({ mode: "string" }).notNull(),
		reminderIndex: d.int().notNull(),
		message: d.text().notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
		updatedBy: d.varchar({ length: 255 }),
	}),
	(t) => [
		primaryKey({
			columns: [t.clientId, t.sent, t.reminderIndex],
			name: "q_reminder_override_pk",
		}),
		index("q_reminder_override_client_idx").on(t.clientId),
	],
);

export const questionnaireReminderOverrideHistory = createTable(
	"questionnaire_reminder_override_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d.int().notNull(),
		sent: d.date({ mode: "string" }).notNull(),
		reminderIndex: d.int().notNull(),
		message: d.text().notNull(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("q_reminder_override_history_idx").on(t.clientId, t.sent),
		foreignKey({
			columns: [t.clientId],
			foreignColumns: [clients.id],
			name: "q_reminder_override_history_client_fk",
		}).onDelete("cascade"),
	],
);

export const questionnaireReminderOverrideRelations = relations(
	questionnaireReminderOverrides,
	({ one }) => ({
		client: one(clients, {
			fields: [questionnaireReminderOverrides.clientId],
			references: [clients.id],
		}),
	}),
);

export const questionnaireReminderOverrideHistoryRelations = relations(
	questionnaireReminderOverrideHistory,
	({ one }) => ({
		client: one(clients, {
			fields: [questionnaireReminderOverrideHistory.clientId],
			references: [clients.id],
		}),
	}),
);

export const inPersonAssessmentRelations = relations(
	inPersonAssessments,
	({ one }) => ({
		client: one(clients, {
			fields: [inPersonAssessments.clientId],
			references: [clients.id],
		}),
	}),
);

export const failureRelations = relations(failures, ({ one }) => ({
	client: one(clients, {
		fields: [failures.clientId],
		references: [clients.id],
	}),
}));

export const clientsEvaluators = createTable(
	"client_eval",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
	}),
	(t) => [primaryKey({ columns: [t.clientId, t.evaluatorNpi] })],
);

export const clientsEvaluatorsRelations = relations(
	clientsEvaluators,
	({ one }) => ({
		client: one(clients, {
			fields: [clientsEvaluators.clientId],
			references: [clients.id],
		}),
		evaluator: one(evaluators, {
			fields: [clientsEvaluators.evaluatorNpi],
			references: [evaluators.npi],
		}),
	}),
);

export const roles = createTable("role", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	name: d.varchar({ length: 255 }).notNull().unique(),
	permissions: d.json("permissions").$type<PermissionsObject>().notNull(),
	isDefault: d.boolean().notNull().default(false),
	createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: d.timestamp().defaultNow().onUpdateNow(),
}));

export const rolesRelations = relations(roles, ({ many }) => ({
	users: many(users),
	invitations: many(invitations),
}));

export const users = createTable("user", (d) => ({
	id: d
		.varchar({ length: 255 })
		.notNull()
		.primaryKey()
		.$defaultFn(() => crypto.randomUUID()),
	name: d.varchar({ length: 255 }),
	email: d.varchar({ length: 255 }).notNull(),
	emailVerified: d
		.timestamp({
			mode: "date",
			fsp: 3,
		})
		.default(sql`CURRENT_TIMESTAMP(3)`),
	image: d.varchar({ length: 255 }),
	savedPlaces: d.json(),
	permissions: d.json("permissions").$type<PermissionsObject>(),
	roleId: d.int().references(() => roles.id),
	archived: d.boolean("archived").notNull().default(false),
	claimedReportFolder: d.json().$type<{ name: string; id: string }[]>(),
	maxClaimedReports: d.tinyint(),
	phoneNumber: d.varchar({ length: 20 }),
	recentClients: d.text(),
	// Per-user display preferences (see ~/lib/preferences).
	preferences: d.json().$type<UserPreferences>(),
	lastSeenChangelogMarker: d.text(),
	blockedEvaluatorNpis: d.json().$type<number[]>(),
	listFilters: d.json().$type<Record<string, string[]>>(),
	pinnedList: d.json().$type<PinnedList>(),
}));

export const usersRelations = relations(users, ({ many, one }) => ({
	accounts: many(accounts),
	sessions: many(sessions),

	evaluator: one(evaluators, {
		fields: [users.email],
		references: [evaluators.email],
	}),
	role: one(roles, {
		fields: [users.roleId],
		references: [roles.id],
	}),
}));

export const accounts = createTable(
	"account",
	(d) => ({
		userId: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => users.id),
		type: d.varchar({ length: 255 }).$type<AdapterAccount["type"]>().notNull(),
		provider: d.varchar({ length: 255 }).notNull(),
		providerAccountId: d.varchar({ length: 255 }).notNull(),
		refresh_token: d.text(),
		access_token: d.text(),
		expires_at: d.int(),
		token_type: d.varchar({ length: 255 }),
		scope: d.text(),
		id_token: d.text(),
		session_state: d.varchar({ length: 255 }),
	}),
	(t) => [
		primaryKey({
			columns: [t.provider, t.providerAccountId],
		}),
		index("account_user_id_idx").on(t.userId),
	],
);

export const accountsRelations = relations(accounts, ({ one }) => ({
	user: one(users, { fields: [accounts.userId], references: [users.id] }),
}));

export const invitations = createTable("invitation", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	email: d.varchar({ length: 255 }).notNull().unique(),
	savedPlaces: d.json(),
	permissions: d.json("permissions").$type<PermissionsObject>(),
	roleId: d.int().references(() => roles.id),
	status: d
		.mysqlEnum("status", ["pending", "accepted"])
		.notNull()
		.default("pending"),
	usedAt: d.timestamp(),
	createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
}));

export const invitationsRelations = relations(invitations, ({ one }) => ({
	role: one(roles, {
		fields: [invitations.roleId],
		references: [roles.id],
	}),
}));

export const sessions = createTable(
	"session",
	(d) => ({
		sessionToken: d.varchar({ length: 255 }).notNull().primaryKey(),
		userId: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => users.id),
		expires: d.timestamp({ mode: "date" }).notNull(),
		clientFilters: d.text(),
		schedulingFilters: d.text(),
		directoryFilters: d.text(),
		reportsFilters: d.text(),
	}),
	(t) => [index("session_user_id_idx").on(t.userId)],
);

export const sessionsRelations = relations(sessions, ({ one }) => ({
	user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const verificationTokens = createTable(
	"verification_token",
	(d) => ({
		identifier: d.varchar({ length: 255 }).notNull(),
		token: d.varchar({ length: 255 }).notNull(),
		expires: d.timestamp({ mode: "date" }).notNull(),
	}),
	(t) => [primaryKey({ columns: [t.identifier, t.token] })],
);

export const schedulingClients = createTable(
	"scheduling_client",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		evaluator: d.int().references(() => evaluators.npi),
		archived: d.boolean().notNull().default(false),
		date: d.text(),
		time: d.text(),
		office: d.varchar({ length: 255 }),
		notes: d.text(),
		code: d.text(),
		color: d.varchar({ length: 50 }),
		sort: d.int().notNull().default(0),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("scheduling_client_id_idx").on(t.clientId)],
);

export const schedulingClientsRelations = relations(
	schedulingClients,
	({ one }) => ({
		client: one(clients, {
			fields: [schedulingClients.clientId],
			references: [clients.id],
		}),
	}),
);

type ConfigData =
	| z.infer<typeof pythonConfigSchema>
	| z.infer<typeof appointmentSyncConfigSchema>
	| z.infer<typeof postVisitMessageConfigSchema>
	| z.infer<typeof issueReportRecipientsSchema>;

export const pythonConfig = createTable("python_config", (d) => ({
	id: d.int().notNull().primaryKey(),
	data: d.json("data").$type<ConfigData>().notNull(),
	updatedAt: d.timestamp().defaultNow().onUpdateNow(),
}));

// Shared logins to third-party services. Built-in rows (builtInKey set) are
// metadata only: their credentials stay in the Python config's services block,
// which the Python scripts read. Custom rows hold their own credentials.
export const logins = createTable("login", (d) => ({
	id: d.int().notNull().autoincrement().primaryKey(),
	builtInKey: d.varchar({ length: 64 }).unique(),
	name: d.varchar({ length: 255 }).notNull(),
	url: d.varchar({ length: 500 }),
	username: d.text(),
	password: d.text(),
	notes: d.text(),
	createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: d.timestamp().defaultNow().onUpdateNow(),
}));

// Append-only record of changes to logins. Credential values are never stored,
// only which ones changed. Rows outlive the login so deletions stay on record.
export const loginHistory = createTable(
	"login_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		loginId: d.int().notNull(),
		loginName: d.varchar({ length: 255 }).notNull(),
		action: d
			.varchar({ length: 32 })
			.$type<"created" | "updated" | "access" | "deleted">()
			.notNull(),
		detail: d.json().$type<Record<string, unknown>>(),
		changedBy: d.varchar({ length: 255 }).notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("login_history_login_idx").on(t.loginId)],
);

export const seenReportFolders = createTable("seen_report_folders", (d) => ({
	folderId: d.varchar({ length: 255 }).notNull().primaryKey(),
	notifiedAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
}));

export const appointmentReminderSettings = createTable(
	"appointment_reminder_settings",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		quietWindowStart: d.time().notNull().default("18:00:00"),
		quietWindowEnd: d.time().notNull().default("08:00:00"),
	}),
);

export const reminderTemplates = createTable("reminder_templates", (d) => ({
	id: d.int().primaryKey().autoincrement().notNull(),
	name: d.text().notNull(),
	triggerKeyword: d.text(),
	triggerDaEval: d.mysqlEnum(["EVAL", "DA", "DAEVAL"]),
	triggerLocationKey: d.json().$type<string[]>(),
	minAgeYears: d.int(),
	maxAgeYears: d.int(),
	messageTemplate: d.text().notNull(),
	confirmationReply: d.text(),
	sendOffsetHours: d.int().notNull(),
	isActive: d.boolean().notNull().default(false),
	isNoReplyFollowUp: d.boolean().notNull().default(false),
	isConfirmedFollowUp: d.boolean().notNull().default(false),
	// When true, this template is sent to a client's EI contact's number
	// instead of their normal phoneNumber, for clients with eiRemindersEnabled.
	isEiReminder: d.boolean().notNull().default(false),
	// Same as isEiReminder, but to the client's interpreter's number, for
	// clients with interpreterRemindersEnabled.
	isInterpreterReminder: d.boolean().notNull().default(false),
}));

export const reminderLogs = createTable(
	"reminder_logs",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		appointmentId: d
			.varchar({ length: 255 })
			.notNull()
			.references(() => appointments.id, { onDelete: "cascade" }),
		reminderTemplateId: d.int().notNull(),
		openphoneMessageId: d.varchar({ length: 255 }),
		sentAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		foreignKey({
			columns: [t.reminderTemplateId],
			foreignColumns: [reminderTemplates.id],
			name: "rem_log_tmpl_fk",
		}).onDelete("cascade"),
	],
);

export const referralStatusFaxLogs = createTable(
	"referral_status_fax_logs",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		sentAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("referral_status_fax_logs_client_idx").on(t.clientId)],
);

export const reminderReplies = createTable("reminder_replies", (d) => ({
	id: d.int().primaryKey().autoincrement().notNull(),
	clientId: d
		.int()
		.notNull()
		.references(() => clients.id, { onDelete: "cascade" }),
	appointmentId: d
		.varchar({ length: 255 })
		.notNull()
		.references(() => appointments.id, { onDelete: "cascade" }),
	incomingText: d.text().notNull(),
	isConfirmation: d.boolean().notNull(),
	confirmationReplyText: d.text(),
	openphoneMessageId: d.varchar({ length: 255 }),
	receivedAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
}));

export const clientInsurancePolicies = createTable(
	"client_insurance_policy",
	(d) => ({
		policyId: d.varchar({ length: 36 }).notNull().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		policyType: d.varchar({ length: 50 }),
		policyStartDate: d.date({ mode: "string" }),
		policyEndDate: d.date({ mode: "string" }),
		policyAddedDate: d.date({ mode: "string" }),
		policyAddedByName: d.varchar({ length: 255 }),
		policyModifiedDate: d.date({ mode: "string" }),
		policyModifiedByName: d.varchar({ length: 255 }),
		privatePay: d.boolean(),
		planName: d.varchar({ length: 255 }),
		insuranceNumber: d.varchar({ length: 255 }),
		groupNumber: d.varchar({ length: 255 }),
		employer: d.varchar({ length: 255 }),
		policyCompanyName: d.varchar({ length: 255 }),
		policyCompanyPhone: d.varchar({ length: 255 }),
		memo: d.varchar({ length: 1000 }),
		clientMemo: d.varchar({ length: 1000 }),
		insuranceType: d.varchar({ length: 255 }),
		insuranceCompanyName: d.varchar({ length: 255 }),
		insurancePayerId: d.varchar({ length: 255 }),
		insurancePhone: d.varchar({ length: 255 }),
		insurancePrecertPhone: d.varchar({ length: 255 }),
		insuranceWebsite: d.varchar({ length: 255 }),
		insuranceAddress1: d.varchar({ length: 255 }),
		insuranceAddress2: d.varchar({ length: 255 }),
		insuranceAddress3: d.varchar({ length: 255 }),
		insuranceCity: d.varchar({ length: 255 }),
		insuranceState: d.varchar({ length: 50 }),
		insuranceZip: d.varchar({ length: 20 }),
		insuranceCountry: d.varchar({ length: 100 }),
		insuredFirstName: d.varchar({ length: 255 }),
		insuredMiddleName: d.varchar({ length: 255 }),
		insuredLastName: d.varchar({ length: 255 }),
		insuredPhone: d.varchar({ length: 50 }),
		insuredDob: d.date({ mode: "string" }),
		insuredGender: d.varchar({ length: 50 }),
		insuredAddress1: d.varchar({ length: 255 }),
		insuredAddress2: d.varchar({ length: 255 }),
		insuredAddress3: d.varchar({ length: 255 }),
		insuredCity: d.varchar({ length: 255 }),
		insuredState: d.varchar({ length: 50 }),
		insuredZip: d.varchar({ length: 20 }),
		insuredCountry: d.varchar({ length: 100 }),
		insuredRelation: d.varchar({ length: 100 }),
		insuredRelationOther: d.varchar({ length: 255 }),
		referRole: d.varchar({ length: 255 }),
		referName: d.varchar({ length: 255 }),
		referNpi: d.varchar({ length: 50 }),
		benefitsCpt: d.varchar({ length: 255 }),
		deductible: d.varchar({ length: 100 }),
		deductibleMet: d.varchar({ length: 100 }),
		paysAt: d.varchar({ length: 100 }),
		isCopay: d.boolean(),
		precertRequired: d.boolean(),
		treatFrequency: d.varchar({ length: 255 }),
		copayAmount: d.varchar({ length: 100 }),
		copayPercent: d.varchar({ length: 100 }),
		benefitsAuthDate: d.date({ mode: "string" }),
		benefitsAuthNumber: d.varchar({ length: 255 }),
		benefitsSpokeTO: d.varchar({ length: 255 }),
		precertCpt: d.varchar({ length: 255 }),
		precertStartDate: d.date({ mode: "string" }),
		precertExpireDate: d.date({ mode: "string" }),
		precertVisitAllowed: d.varchar({ length: 100 }),
		precertVisitUsed: d.varchar({ length: 100 }),
		precertAuthDate: d.date({ mode: "string" }),
		precertAuthNumber: d.varchar({ length: 255 }),
		precertSpokeTO: d.varchar({ length: 255 }),
		precertMemo: d.varchar({ length: 1000 }),
	}),
	(t) => [index("cip_client_idx").on(t.clientId)],
);

export const clientInsurancePoliciesRelations = relations(
	clientInsurancePolicies,
	({ one }) => ({
		client: one(clients, {
			fields: [clientInsurancePolicies.clientId],
			references: [clients.id],
		}),
	}),
);

export const clientContacts = createTable(
	"client_contact",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		isResponsibleParty: d.boolean().notNull().default(false),
		isEmergencyContact: d.boolean().notNull().default(false),
		relationship: d.varchar({ length: 255 }),
		addedDate: d.date({ mode: "string" }),
		lastName: d.varchar({ length: 255 }),
		firstName: d.varchar({ length: 255 }),
		middleName: d.varchar({ length: 255 }),
		address1: d.varchar({ length: 255 }),
		address2: d.varchar({ length: 255 }),
		city: d.varchar({ length: 255 }),
		state: d.varchar({ length: 50 }),
		zip: d.varchar({ length: 20 }),
		phone: d.varchar({ length: 50 }),
		email: d.varchar({ length: 255 }),
	}),
	(t) => [index("cc_client_idx").on(t.clientId)],
);

export const clientContactsRelations = relations(clientContacts, ({ one }) => ({
	client: one(clients, {
		fields: [clientContacts.clientId],
		references: [clients.id],
	}),
}));

export const questionnaireMsgLogs = createTable(
	"questionnaire_msg_logs",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		openphoneMessageId: d.varchar({ length: 255 }).notNull(),
		isFailureReminder: d.boolean().notNull().default(false),
		failureReason: d.varchar({ length: 255 }),
		sentAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [uniqueIndex("q_msg_log_op_msg_id_idx").on(t.openphoneMessageId)],
);

export const referralMsgLog = createTable("referral_msg_log", (d) => ({
	clientId: d
		.int()
		.notNull()
		.primaryKey()
		.references(() => clients.id, { onDelete: "cascade" }),
	openphoneMessageId: d.varchar({ length: 255 }),
	isPrivatePayOutreach: d.boolean().notNull().default(false),
	sentAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
}));

export const babynetReports = createTable(
	"babynet_report",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		weekOf: d.date({ mode: "string" }).notNull(),
		clientCount: d.int().notNull(),
		amount: d.decimal({ precision: 10, scale: 2 }).notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [uniqueIndex("babynet_report_week_of_idx").on(t.weekOf)],
);

export const duplicateNameIgnore = createTable(
	"duplicate_name_ignore",
	(d) => ({
		id: d.int().primaryKey().autoincrement().notNull(),
		clientIdA: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		clientIdB: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
	}),
	(t) => [uniqueIndex("dup_name_pair_idx").on(t.clientIdA, t.clientIdB)],
);

// A client's insurance mismatch that staff chose to ignore. The signature is
// the Medicaid organization plus primary and secondary insurance at the time
// of ignoring, so the ignore stops applying as soon as any of them changes.
export const insuranceMismatchIgnore = createTable(
	"insurance_mismatch_ignore",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		signature: d.text().notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
);

export const pieceworkReportTracking = createTable(
	"piecework_report_tracking",
	(d) => ({
		clientId: d
			.int()
			.notNull()
			.primaryKey()
			.references(() => clients.id, { onDelete: "cascade" }),
		writerEmail: d.varchar({ length: 255 }),
		trackedDate: d.date({ mode: "string" }).notNull(),
	}),
);

export const REPORT_STATUSES = [
	// Pool report whose row exists (an eval appointment happened) but whose client
	// folder has not yet reached the report-writing queue. Visible to approvers
	// only, not claimable. Promoted to "queued" by the Drive-queue reconcile.
	"pending",
	"queued",
	"claimed",
	"submitted",
	"approved",
] as const;

export const reports = createTable(
	"report",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		// Evaluator of the eval appointment that spawned this report. Used for the
		// blocked-evaluator claim gate and for display.
		evaluatorNpi: d
			.int()
			.references(() => evaluators.npi, { onDelete: "set null" }),
		asdAdhd: d.mysqlEnum([
			"ASD",
			"ADHD",
			"ASD+ADHD",
			"ASD+LD",
			"ADHD+LD",
			"LD",
		]),
		// Snapshot of the spawning evaluator's writesOwnReports at creation.
		// false: pool report claimed on /claim-reports. true: written by the
		// evaluator who did the testing, pre-assigned, never in the claim queue.
		selfWritten: d.boolean().notNull().default(false),
		// Snapshot computed at creation: false when this is an ADHD-only report and
		// the evaluator is not the configured ADHD-piecework evaluator. Mirrors
		// piecework's "For != ADHD OR Evaluator == ap" filter.
		billablePiecework: d.boolean().notNull().default(true),
		status: d.mysqlEnum(REPORT_STATUSES).notNull().default("queued"),
		writerUserId: d
			.varchar({ length: 255 })
			.references(() => users.id, { onDelete: "set null" }),
		writerEmail: d.varchar({ length: 255 }),
		folderId: d.varchar({ length: 255 }),
		folderName: d.varchar({ length: 255 }),
		claimedAt: d.timestamp(),
		// When the client folder was observed in the report-writing queue and the
		// row moved from "pending" to "queued".
		queueReadyAt: d.timestamp(),
		writerCompletedAt: d.timestamp(),
		writerCompletedByEmail: d.varchar({ length: 255 }),
		approvedAt: d.timestamp(),
		approvedByEmail: d.varchar({ length: 255 }),
		billed: d.boolean().notNull().default(false),
		billedAt: d.timestamp(),
		billedByEmail: d.varchar({ length: 255 }),
		firstReviewDone: d.boolean().notNull().default(false),
		firstReviewAt: d.timestamp(),
		firstReviewByEmail: d.varchar({ length: 255 }),
		// The second review has two independent flags: it has been requested
		// ("needed"), and it has been carried out ("done").
		secondReviewNeeded: d.boolean().notNull().default(false),
		secondReviewNeededAt: d.timestamp(),
		secondReviewByEmail: d.varchar({ length: 255 }),
		secondReviewDone: d.boolean().notNull().default(false),
		secondReviewDoneAt: d.timestamp(),
		secondReviewDoneByEmail: d.varchar({ length: 255 }),
		source: d
			.mysqlEnum(["auto", "manual", "backfill"])
			.notNull()
			.default("auto"),
		createdByEmail: d.varchar({ length: 255 }),
		notes: d.text(),
		archivedAt: d.timestamp(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	}),
	(t) => [
		index("report_client_idx").on(t.clientId),
		index("report_status_idx").on(t.status),
		index("report_writer_idx").on(t.writerUserId),
	],
);

export const reportsRelations = relations(reports, ({ one }) => ({
	client: one(clients, {
		fields: [reports.clientId],
		references: [clients.id],
	}),
	evaluator: one(evaluators, {
		fields: [reports.evaluatorNpi],
		references: [evaluators.npi],
	}),
	writer: one(users, {
		fields: [reports.writerUserId],
		references: [users.id],
	}),
}));

// One row per edit of a report's short note (`reports.notes`), holding the text
// it was changed to (null when cleared).
export const reportNoteHistory = createTable(
	"report_note_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reportId: d
			.int()
			.notNull()
			.references(() => reports.id, { onDelete: "cascade" }),
		note: d.text(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("report_note_history_report_idx").on(t.reportId)],
);

export const workSummaryConfig = createTable("work_summary_config", (d) => ({
	id: d.int().notNull().primaryKey().default(1),
	appointmentDurationDefaults: d
		.json("appointmentDurationDefaults")
		.$type<Record<string, number>>()
		.notNull()
		.default({}),
	evaluatorDashboardDueDateWeeks: d.int().default(4),
	evaluatorDashboardShowMarkComplete: d.boolean().notNull().default(true),
}));

export const reportQueueConfig = createTable("report_queue_config", (d) => ({
	id: d.int().notNull().primaryKey().default(1),
	defaultMaxClaimedReports: d.int().notNull().default(1),
	// Labels for the two named report-review stages. Configurable so the
	// reviewer's initials are not baked into the UI.
	firstReviewLabel: d
		.varchar({ length: 255 })
		.notNull()
		.default("First review"),
	secondReviewLabel: d
		.varchar({ length: 255 })
		.notNull()
		.default("Second review"),
}));

export const appointmentNotes = createTable("appointment_note", (d) => ({
	appointmentId: d
		.varchar({ length: 255 })
		.notNull()
		.primaryKey()
		.references(() => appointments.id, { onDelete: "cascade" }),
	content: d.json("content"),
	createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	updatedBy: d.varchar({ length: 255 }),
}));

export const appointmentNoteHistory = createTable(
	"appointment_note_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		noteId: d.varchar({ length: 255 }).notNull(),
		content: d.json("content").notNull(),
		updatedBy: d.varchar({ length: 255 }),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("appt_note_history_note_idx").on(t.noteId),
		foreignKey({
			columns: [t.noteId],
			foreignColumns: [appointmentNotes.appointmentId],
			name: "appt_note_history_note_fk",
		}).onDelete("cascade"),
	],
);

export const appointmentNotesRelations = relations(
	appointmentNotes,
	({ one, many }) => ({
		appointment: one(appointments, {
			fields: [appointmentNotes.appointmentId],
			references: [appointments.id],
		}),
		history: many(appointmentNoteHistory),
	}),
);

export const appointmentCheckins = createTable("appointment_checkin", (d) => ({
	appointmentId: d
		.varchar({ length: 255 })
		.notNull()
		.primaryKey()
		.references(() => appointments.id, { onDelete: "cascade" }),
	arrivedAt: d.timestamp(),
	arrivedBy: d.varchar({ length: 255 }),
	startedAt: d.timestamp(),
	startedBy: d.varchar({ length: 255 }),
	leftAt: d.timestamp(),
	leftBy: d.varchar({ length: 255 }),
	// The business day staff last confirmed this appointment's insurance, set from the Database page.
	insuranceVerifiedDate: d.date({ mode: "string" }),
	updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
}));

export const appointmentCheckinsRelations = relations(
	appointmentCheckins,
	({ one }) => ({
		appointment: one(appointments, {
			fields: [appointmentCheckins.appointmentId],
			references: [appointments.id],
		}),
	}),
);

export const evaluatorCheckins = createTable(
	"evaluator_checkin",
	(d) => ({
		evaluatorNpi: d
			.int()
			.notNull()
			.references(() => evaluators.npi, { onDelete: "cascade" }),
		date: d.date({ mode: "string" }).notNull(),
		arrivedAt: d.timestamp(),
		arrivedBy: d.varchar({ length: 255 }),
		leftAt: d.timestamp(),
		leftBy: d.varchar({ length: 255 }),
		updatedAt: d.timestamp().onUpdateNow().default(sql`CURRENT_TIMESTAMP`),
	}),
	(t) => [primaryKey({ columns: [t.evaluatorNpi, t.date] })],
);

export const evaluatorCheckinsRelations = relations(
	evaluatorCheckins,
	({ one }) => ({
		evaluator: one(evaluators, {
			fields: [evaluatorCheckins.evaluatorNpi],
			references: [evaluators.npi],
		}),
	}),
);

export const clientDashboardSectionHistory = createTable(
	"client_dashboard_section_history",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		clientId: d
			.int()
			.notNull()
			.references(() => clients.id, { onDelete: "cascade" }),
		sections: d.json("sections").$type<string[]>().notNull(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [index("client_dash_section_history_client_idx").on(t.clientId)],
);

export const appointmentNoteHistoryRelations = relations(
	appointmentNoteHistory,
	({ one }) => ({
		note: one(appointmentNotes, {
			fields: [appointmentNoteHistory.noteId],
			references: [appointmentNotes.appointmentId],
		}),
	}),
);

/**
 * Records every mutation an authenticated user makes: who, what tRPC action,
 * which client (if any), and the changed field names (never their values,
 * since mutation inputs routinely carry PHI). Deliberately not a foreign key
 * on userId/clientId, cascaded or otherwise: an audit trail must survive
 * deletion of the user or client it describes.
 */
export const auditLogs = createTable(
	"audit_log",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		userId: d.varchar({ length: 255 }).notNull(),
		userEmail: d.varchar({ length: 255 }).notNull(),
		impersonatedBy: d.varchar({ length: 255 }),
		action: d.varchar({ length: 255 }).notNull(),
		clientId: d.int(),
		detail: d.json("detail"),
		success: d.boolean().notNull().default(true),
		errorMessage: d.text(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		index("audit_log_user_idx").on(t.userId),
		index("audit_log_client_idx").on(t.clientId),
		index("audit_log_action_idx").on(t.action),
		index("audit_log_created_idx").on(t.createdAt),
	],
);

/**
 * What TherapyAppointment last exported for each client and appointment, kept
 * by the Python import so the next export can be compared with it. Separate from
 * the EMR's own tables because the import does not apply everything in TA, and
 * never removes a client or appointment that TA drops.
 */
export const taRecords = createTable(
	"ta_record",
	(d) => ({
		kind: d.mysqlEnum(["client", "appointment"]).notNull(),
		id: d.varchar({ length: 255 }).notNull(),
		clientId: d.int().notNull(),
		data: d
			.json("data")
			.$type<{ therapists: number[]; fields: Record<string, unknown> }>()
			.notNull(),
		// Set while the record is missing from TherapyAppointment.
		removedAt: d.timestamp(),
	}),
	(t) => [primaryKey({ columns: [t.kind, t.id] })],
);

export const auditLogRelations = relations(auditLogs, ({ one }) => ({
	user: one(users, {
		fields: [auditLogs.userId],
		references: [users.id],
	}),
	client: one(clients, {
		fields: [auditLogs.clientId],
		references: [clients.id],
	}),
}));

/**
 * One invocation of a questionnaires script (qsend, qreceive, records-request,
 * piecework). The script generates the id and creates the row implicitly by
 * posting its first log batch. Not a foreign key target for the log lines'
 * client ids: history must outlive the client.
 */
export const scriptRuns = createTable(
	"script_run",
	(d) => ({
		id: d.varchar({ length: 36 }).primaryKey(),
		app: d.varchar({ length: 32 }).notNull(),
		startedAt: d.timestamp({ fsp: 3 }).notNull(),
		lastLogAt: d.timestamp({ fsp: 3 }).notNull(),
	}),
	(t) => [
		index("script_run_app_started_idx").on(t.app, t.startedAt),
		index("script_run_started_idx").on(t.startedAt),
	],
);

/** A single log line from a script run, tagged with the client being worked on when it was emitted (if any). */
export const scriptRunLogs = createTable(
	"script_run_log",
	(d) => ({
		id: d.bigint({ mode: "number" }).notNull().autoincrement().primaryKey(),
		runId: d.varchar({ length: 36 }).notNull(),
		clientId: d.int(),
		time: d.timestamp({ fsp: 3 }).notNull(),
		level: d.varchar({ length: 16 }).notNull(),
		source: d.varchar({ length: 255 }).notNull(),
		message: d.text().notNull(),
		exception: d.text(),
	}),
	(t) => [
		index("script_run_log_run_idx").on(t.runId, t.id),
		index("script_run_log_client_idx").on(t.clientId, t.time),
		index("script_run_log_time_idx").on(t.time),
	],
);

/**
 * A bug report or feature request. The Jira ticket and the tech@ email are
 * created in the background after submit, so `jiraKey` and `emailSentAt` stay
 * null until the worker has handled the report.
 */
export const issueReports = createTable(
	"issue_report",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reporterUserId: d.varchar({ length: 255 }).notNull(),
		type: d.mysqlEnum("type", ["bug", "feature"]).notNull(),
		subject: d.varchar({ length: 200 }).notNull(),
		body: d.text().notNull(),
		priority: d
			.mysqlEnum("priority", ISSUE_REPORT_PRIORITIES)
			.notNull()
			.default("Medium"),
		pageUrl: d.varchar({ length: 2000 }),
		userAgent: d.varchar({ length: 500 }),
		recentErrors: d.text(),
		ccEmails: d.json().$type<string[]>().notNull(),
		jiraKey: d.varchar({ length: 32 }),
		jiraStatus: d.varchar({ length: 100 }),
		jiraAttempts: d.int().notNull().default(0),
		emailSentAt: d.timestamp(),
		createdAt: d.timestamp().default(sql`CURRENT_TIMESTAMP`).notNull(),
	}),
	(t) => [
		foreignKey({
			columns: [t.reporterUserId],
			foreignColumns: [users.id],
			name: "issue_report_reporter_fk",
		}).onDelete("cascade"),
		index("issue_report_reporter_idx").on(t.reporterUserId, t.createdAt),
	],
);

/** A JPEG screenshot (base64) attached to an issue report. */
export const issueReportScreenshots = createTable(
	"issue_report_screenshot",
	(d) => ({
		id: d.int().notNull().autoincrement().primaryKey(),
		reportId: d.int().notNull(),
		pageUrl: d.varchar({ length: 2000 }).notNull(),
		base64: d.longtext().notNull(),
	}),
	(t) => [
		foreignKey({
			columns: [t.reportId],
			foreignColumns: [issueReports.id],
			name: "issue_report_screenshot_report_fk",
		}).onDelete("cascade"),
		index("issue_report_screenshot_report_idx").on(t.reportId),
	],
);
