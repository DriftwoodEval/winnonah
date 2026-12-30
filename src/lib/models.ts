import type {
	assessmentTypes,
	clients,
	evaluators,
	failures,
	insurances,
	invitations,
	offices,
	questionnaires,
	roles,
	schoolDistricts,
	users,
	zipCodes,
} from "~/server/db/schema";
import type { PUNCH_SCHEMA } from "./constants";

export type Client = typeof clients.$inferSelect;
export type Failure = typeof failures.$inferSelect;
export type Questionnaire = typeof questionnaires.$inferSelect;
export interface ClientWithIssueInfo extends Client {
	additionalInfo?: string;
	ddsRequestId?: number;
	ddsFileId?: string | null;
	ddsCoverNote?: string | null;
	/** Set on a DDS request whose fax matched no client; the row has no real client yet. */
	ddsUnmatched?: boolean;
	/** Drive id of the incoming DDS fax, so staff can open it to find the client. */
	ddsFaxDriveFileId?: string;
	/** Date-only "YYYY-MM-DD". */
	initialFailureDate?: string;
	referralMessageSentAt?: Date | null;
}
export type FullClientInfo = PUNCH_SCHEMA &
	Client & {
		hasExternalRecordsNote?: boolean;
		externalRecordsRequestedDate?: string | null;
		hasRecordRequest?: boolean;
		hasCurrentSessionRecordRequest?: boolean;
		recordsHoldUntil?: string | null;
		recordsRequestQueuedDate?: string | null;
		failures?: Failure[];
		questionnaires?: Questionnaire[];
		hasPast96130Appt?: boolean;
	};

export type InsertingQuestionnaire = Pick<
	typeof questionnaires.$inferSelect,
	Exclude<
		keyof typeof questionnaires.$inferSelect,
		"id" | "updatedAt" | "pdfFileId" | "pdfCheckedAt" | "responseText"
	>
>;

type UserSchema = typeof users.$inferSelect;
export interface User extends UserSchema {
	evaluator?: typeof evaluators.$inferSelect | null;
}
export type Invitation = typeof invitations.$inferSelect;
export type Role = typeof roles.$inferSelect;

export type Office = typeof offices.$inferSelect;
export type SchoolDistrict = typeof schoolDistricts.$inferSelect;
export type ZipCode = typeof zipCodes.$inferSelect;
export type Insurance = typeof insurances.$inferSelect;
export interface InsuranceWithAliases extends Insurance {
	aliases: { name: string }[];
}

type EvaluatorSchema = typeof evaluators.$inferSelect;
export interface Evaluator extends EvaluatorSchema {
	offices: Office[];
	blockedDistricts: SchoolDistrict[];
	blockedZips: ZipCode[];
	insurances: Insurance[];
	users?: Pick<User, "id" | "name" | "email">[];
}

export type AssessmentType = typeof assessmentTypes.$inferSelect;
