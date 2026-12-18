// Single source of truth for the practice's timezone. Used to convert stored
// UTC instants to/from the business's wall-clock time for display and for
// business-hour logic (quiet windows, daily send gates, etc).
export const BUSINESS_TIMEZONE = "America/New_York";

export const IN_PERSON_ASSESSMENT_STATUSES = ["EXTERNAL"] as const;

// Google Drive folder that report-writing client folders are moved into when a
// pool report is ready to be claimed ("001"), and the parent folder holding one
// personal folder per report writer.
export const REPORT_QUEUE_FOLDER_ID = "1fGZavJU8bAqROKd8iTgoEtRT8orp4a4s";
export const REPORT_WRITERS_FOLDER_ID = "1f9lcLMr9UKUEUVGRG5j0yEJkdue4FFnV";

export const QUESTIONNAIRE_STATUSES = [
	"PENDING",
	"COMPLETED",
	"POSTDA_PENDING",
	"POSTEVAL_PENDING",
	"IGNORING",
	"RESPONDED",
	"SPANISH",
	"LANGUAGE",
	"TEACHER",
	"EXTERNAL",
	"ARCHIVED",
	"JUST_ADDED",
] as const;

export const QUESTIONNAIRE_REMINDER_STAGES = [
	{ index: 0, label: "1st reminder (sent ASAP)" },
	{ index: 1, label: "2nd reminder" },
	{ index: 2, label: "3rd reminder (final, before escalation)" },
] as const;

export const TEST_NAMES = [
	"Testman Testson",
	"Testman Testson Jr.",
	"Johnny Smonny",
	"Johnny Smonathan",
	"Test Mctest",
	"Test Test",
	"Testing Test",
	"Johnny Test",
	"Barbara Steele",
	"Karen Aston",
	"Test Testerson",
] as const;

export const PERMISSIONS = {
	clients: {
		title: "Clients",
		subgroups: {
			details: {
				title: "Details",
				permissions: [
					{ id: "clients:notes", title: "Edit Client Note Title & Content" },
					{ id: "clients:priority", title: "Edit High Priority" },
					{ id: "clients:color", title: "Edit Client Color" },
					{ id: "clients:drive", title: "Edit Drive Links" },
					{ id: "clients:schooldistrict", title: "Edit School District" },
					{ id: "clients:asdadhd", title: "Edit ASD/ADHD" },
					{ id: "clients:language", title: "Edit Language" },
					{ id: "clients:related", title: "Edit Related Clients" },
					{ id: "clients:babynet", title: "Edit BabyNet Status" },
					{
						id: "clients:ei-reminders",
						title: "Edit EI & Interpreter Reminder Number & Toggle",
					},
				],
			},
			status: {
				title: "Status",
				permissions: [
					{ id: "clients:pause", title: "Pause Clients" },
					{ id: "clients:autismstop:disable", title: "Disable Autism Stop" },
					{ id: "clients:alreadydx", title: "Edit Already Diagnosed Label" },
					{ id: "clients:protocolsscanned", title: "Edit Protocols Scanned" },
					{ id: "clients:resolvefailure", title: "Mark Failures Resolved" },
				],
			},
			appointments: {
				title: "Appointments",
				permissions: [
					{
						id: "clients:appointments:checkin",
						title: "Check In/Out Appointments",
					},
					{
						id: "clients:appointments:postvisitmessage",
						title: "Send Post-Visit Messages",
					},
					{
						id: "clients:appointments:copyinfo",
						title: "Copy Appointment Info",
					},
				],
			},
			questionnaires: {
				title: "Questionnaires",
				permissions: [
					{
						id: "clients:questionnaires:create",
						title: "Create Questionnaires",
					},
					{
						id: "clients:questionnaires:createexternal",
						title: "Create External Questionnaires",
					},
					{
						id: "clients:questionnaires:createbulk",
						title: "Create Bulk Questionnaires",
					},
					{
						id: "clients:questionnaires:in-person",
						title: "Add, Remove, and Update In-Person Assessments",
					},
					{
						id: "clients:questionnaires:overridereminder",
						title: "Customize Reminder Messages for a Client",
					},
				],
			},
			records: {
				title: "Records",
				permissions: [
					{
						id: "clients:records:needed",
						title: "Set School Records/BabyNet Evaluation Report Needed",
					},
					{
						id: "clients:records:requested",
						title: "Set School Records Requested",
					},
					{
						id: "clients:records:reviewed",
						title: "Set School Records Reviewed",
					},
					{
						id: "clients:records:babynet",
						title: "Set BabyNet Evaluation Report Downloaded",
					},
					{
						id: "clients:records:evaluation",
						title: "Set Evaluation In Process",
					},
				],
			},
			referrals: {
				title: "Referrals",
				permissions: [
					{ id: "clients:referral:tab", title: "Access Referral Tab" },
					{
						id: "clients:referral:infobox",
						title: "Fill in Referral Info (Top Box) & Mark for Reach Out",
					},
					{
						id: "clients:referral:fillout",
						title: "Fill in Referral Form & Mark for Review",
					},
					{ id: "clients:referral:claim", title: "Claim Clients for Outreach" },
					{ id: "clients:referral:pushtopunch", title: "Push to Punchlist" },
					{
						id: "clients:referral:confirmcharterschool",
						title: "Confirm Charter School",
					},
					{
						id: "clients:referral:babynet-limited",
						title:
							"BabyNet Clients Only: This Is For, Needs Outreach, Mark for Review, Log Outreach Attempts, Push to Punchlist, Records Request",
					},
				],
			},
			insurance: {
				title: "Insurance",
				permissions: [
					{
						id: "clients:additional-insurance-appointments",
						title: "View Insurance Codes by Appointment",
					},
					{
						id: "clients:admin:review",
						title: "Edit Admin Review Notes & Claim",
					},
					{ id: "clients:pa-forms", title: "Download PA Forms" },
					{
						id: "clients:pa-assigned-to",
						title: "Edit PA Assigned To and Status",
					},
					{
						id: "clients:medicaid-recheck",
						title: "Request Medicaid Eligibility Recheck",
					},
				],
			},
			admin: {
				title: "Data admin",
				permissions: [
					{ id: "clients:notes-only", title: "Create Notes Only Clients" },
					{ id: "clients:merge", title: "Merge with Real Client Record" },
					{ id: "clients:download", title: "Download CSVs" },
				],
			},
		},
	},
	reports: {
		title: "Reports & Fax",
		subgroups: {
			reports: {
				title: "Reports",
				permissions: [
					{ id: "reports:approve", title: "Approve Reports" },
					{ id: "reports:view-all", title: "View All Reports" },
					{
						id: "reports:edit-any",
						title: "Edit Any Report's Writer Status & Notes",
					},
					{ id: "reports:billed", title: "Check Reports as Billed" },
					{
						id: "reports:first-review",
						title: "Check Reports as First Review Done",
					},
					{
						id: "reports:second-review-needed",
						title: "Check Reports as Second Review Needed",
					},
					{
						id: "reports:second-review-done",
						title: "Check Reports as Second Review Done",
					},
				],
			},
			fax: {
				title: "Fax",
				permissions: [
					{
						id: "fax:categorization:review",
						title: "Review Fax Categorization Guesses",
					},
				],
			},
		},
	},
	system: {
		title: "System",
		subgroups: {
			people: {
				title: "People",
				permissions: [
					{ id: "settings:users:edit", title: "Edit Users" },
					{ id: "settings:users:invite", title: "Invite Users" },
					{ id: "settings:roles:edit", title: "Manage Roles" },
				],
			},
			practice: {
				title: "Practice",
				permissions: [
					{ id: "settings:evaluators", title: "Manage Evaluators" },
					{
						id: "evaluator-dashboard:admin",
						title: "Evaluator Dashboard Admin",
					},
					{
						id: "settings:appointments-sync",
						title: "Manage Appointments Sync",
					},
					{ id: "settings:insurances", title: "Manage Insurances" },
					{
						id: "settings:questionnaireRules",
						title: "Manage Questionnaire Rules",
					},
				],
			},
			messages: {
				title: "Messages",
				permissions: [
					{
						id: "settings:post-visit-attachment:edit",
						title: "Change Post-Visit Message Attachment",
					},
					{
						id: "settings:issue-report:edit",
						title: "Issue Report Admin",
					},
				],
			},
			logs: {
				title: "Logs & audit",
				permissions: [
					{
						id: "settings:run-logs:view",
						title: "View Script Run Logs",
					},
					{
						id: "settings:babynet-report:view",
						title: "View BabyNet Report",
					},
					{
						id: "settings:audit-log:view",
						title: "View Audit Log",
					},
				],
			},
			tools: {
				title: "Admin tools",
				permissions: [
					{
						id: "settings:impersonate",
						title: "Impersonate Users",
					},
					{
						id: "settings:pii-redaction",
						title: "Toggle PII Redaction",
					},
				],
			},
			notifications: {
				title: "Notifications",
				permissions: [
					{
						id: "reports:notifications",
						title: "Receive Report Queue Notifications",
					},
					{
						id: "clients:admin:review:email-notifications",
						title: "Receive Admin Review Claim Email Notifications",
					},
					{
						id: "settings:exclusion-check:notifications",
						title: "Receive Monthly Exclusion List Check Results",
					},
				],
			},
			qsuite: {
				title: "QSuite",
				permissions: [
					{
						id: "settings:qsuite:general",
						title: "Edit QSuite General Config",
					},
					{
						id: "settings:qsuite:services",
						title: "Edit QSuite Services Config",
					},
					{
						id: "settings:qsuite:services:view",
						title: "View All Logins",
					},
					{
						id: "settings:qsuite:logins:create",
						title: "Create Logins",
					},
					{
						id: "settings:qsuite:logins:delete",
						title: "Delete Any Login",
					},
					{
						id: "settings:qsuite:records",
						title: "Edit QSuite Records Config",
					},
					{
						id: "settings:qsuite:piecework",
						title: "Edit QSuite Piecework Config",
					},
				],
			},
			issues: {
				title: "Issues",
				permissions: [
					{ id: "issues:dd4", title: "Clients in DD4" },
					{ id: "issues:just-added", title: "Just Added Questionnaires" },
					{ id: "issues:paused-clients", title: "Paused Clients" },
					{ id: "issues:autism-stops", title: "Autism Stops" },
					{
						id: "issues:clients-not-in-db",
						title: "Punchlist Clients Not in DB",
					},
					{
						id: "issues:punchlist-inactive",
						title: "Punchlist Clients Inactive",
					},
					{
						id: "issues:punchlist-duplicates",
						title: "Punchlist Duplicate IDs",
					},
					{ id: "issues:no-referral-source", title: "No Referral Source" },
					{ id: "issues:district-issues", title: "District Issues" },
					{ id: "issues:babynet-ageout", title: "Too Old for BabyNet" },
					{ id: "issues:adult-clients", title: "Clients 22 and Over" },
					{
						id: "issues:expiring-pa-no-eval",
						title: "PA Expiring, No Evaluation Scheduled",
					},
					{ id: "issues:not-in-ta", title: "Not in TA" },
					{ id: "issues:droplist", title: "Drop List" },
					{ id: "issues:no-drive-ids", title: "No Drive IDs" },
					{ id: "issues:private-pay", title: "Potential Private Pay" },
					{
						id: "issues:unreviewed-records",
						title: "Unreviewed/Unreceived Records",
					},
					{
						id: "issues:charter-school-confirm",
						title: "Charter School Awaiting Confirmation",
					},
					{
						id: "issues:special-accommodations",
						title: "Interpreter Notices to Approve",
					},
					{
						id: "issues:dds-requests",
						title: "DDS Records to Send",
					},
					{ id: "issues:duplicate-drive", title: "Duplicate Drive Folders" },
					{
						id: "issues:duplicate-questionnaires",
						title: "Duplicate Questionnaires",
					},
					{
						id: "issues:evaluation-in-process",
						title: "Evaluation In Process",
					},
					{
						id: "issues:missing-appointments",
						title: "Appointments to be Created",
					},
					{
						id: "issues:duplicate-names",
						title: "Duplicate Client Names",
					},
					{
						id: "issues:partial-battery",
						title: "Partial Questionnaire Battery",
					},
					{
						id: "issues:insurance-mismatch",
						title: "Insurance Doesn't Match",
					},
				],
			},
		},
	},
	pages: {
		title: "Pages",
		subgroups: {
			access: {
				title: "Access",
				permissions: [
					{ id: "pages:availability", title: "Availability" },
					{ id: "pages:dashboard", title: "Dashboard" },
					{ id: "pages:calculator", title: "Calculator" },
					{ id: "pages:database", title: "Database" },
					{ id: "pages:scheduling", title: "Scheduling" },
					{
						id: "pages:scheduling-helper",
						title: "Scheduling Helper (Beta)",
					},
					{ id: "pages:work-summary", title: "Work Summary" },
					{
						id: "pages:docs-development",
						title: "Show Development Docs in Sidebar",
					},
					{ id: "reports:beta", title: "Access New Reports Page (Beta)" },
				],
			},
		},
	},
} as const;
/**
 * Heading flags from before the permission groups were reorganized. A role or user
 * that holds one still gets every permission that used to sit under it, so the
 * regroup needed no data migration. The permission itself or its current heading
 * flag, when set, wins over these.
 */
export const LEGACY_HEADING_FLAGS: Record<string, string> = {
	"clients:admin:review:email-notifications": "clients:insurance:all",
	"clients:alreadydx": "clients:general:all",
	"clients:appointments:checkin": "clients:general:all",
	"clients:appointments:copyinfo": "clients:general:all",
	"clients:appointments:postvisitmessage": "clients:general:all",
	"clients:asdadhd": "clients:general:all",
	"clients:autismstop:disable": "clients:general:all",
	"clients:babynet": "clients:general:all",
	"clients:color": "clients:general:all",
	"clients:drive": "clients:general:all",
	"clients:ei-reminders": "clients:general:all",
	"clients:language": "clients:general:all",
	"clients:medicaid-recheck": "clients:general:all",
	"clients:notes": "clients:general:all",
	"clients:pa-assigned-to": "clients:general:all",
	"clients:pause": "clients:general:all",
	"clients:priority": "clients:general:all",
	"clients:protocolsscanned": "clients:general:all",
	"clients:related": "clients:general:all",
	"clients:resolvefailure": "clients:general:all",
	"clients:schooldistrict": "clients:general:all",
	"evaluator-dashboard:admin": "system:settings:all",
	"fax:categorization:review": "clients:admin:all",
	"reports:approve": "clients:admin:all",
	"reports:beta": "clients:admin:all",
	"reports:billed": "clients:admin:all",
	"reports:edit-any": "clients:admin:all",
	"reports:first-review": "clients:admin:all",
	"reports:notifications": "clients:admin:all",
	"reports:second-review-done": "clients:admin:all",
	"reports:second-review-needed": "clients:admin:all",
	"reports:view-all": "clients:admin:all",
	"settings:appointments-sync": "system:settings:all",
	"settings:audit-log:view": "system:settings:all",
	"settings:babynet-report:view": "system:settings:all",
	"settings:evaluators": "system:settings:all",
	"settings:exclusion-check:notifications": "system:settings:all",
	"settings:impersonate": "system:settings:all",
	"settings:insurances": "system:settings:all",
	"settings:issue-report:edit": "system:settings:all",
	"settings:pii-redaction": "system:settings:all",
	"settings:post-visit-attachment:edit": "system:settings:all",
	"settings:questionnaireRules": "system:settings:all",
	"settings:roles:edit": "system:settings:all",
	"settings:run-logs:view": "system:settings:all",
	"settings:users:edit": "system:settings:all",
	"settings:users:invite": "system:settings:all",
};

export type PUNCH_SCHEMA = {
	"Client Name": string | undefined;
	"Client ID": string | undefined;
	For: string | undefined;
	Language: string | undefined;
	"DA Qs Needed": string | undefined;
	"DA Qs Sent": string | undefined;
	"DA Qs Done": string | undefined;
	"DA Scheduled": string | undefined;
	"EVAL Qs Needed": string | undefined;
	"EVAL Qs Sent": string | undefined;
	"EVAL Qs Done": string | undefined;
	"PA Assigned to": string | undefined;
	"PA Expiration": string | undefined;
	"Primary Payer": string | undefined;
	"Secondary Payer": string | undefined;
	"EVAL date": string | undefined;
	Location: string | undefined;
	Comments: string | undefined;
	"DA IN FOLDER/ NEEDS REPT WRITTEN": string | undefined;
	"Protocols scanned?": string | undefined;
	"Ready to assign?": string | undefined;
	Evaluator: string | undefined;
	"Assigned to OR added to report writing folder": string | undefined;
	"MCS Review Needed": string | undefined;
	"AJP Review Done/Hold for payroll": string | undefined;
	"Billed?": string | undefined;
	hash: string;
};

export const NOTE_TEMPLATES = [
	{
		value: "district-autism",
		label: "District - Autism",
		text: "Testing has been done by the school district and autism is listed in the records.",
	},
	{
		value: "district-no-autism",
		label: "District - No Autism",
		text: "Testing has been done by the school district and autism was not found in the records.",
	},
	{
		value: "outside-autism",
		label: "Outside - Autism",
		text: "Testing has been done by an outside medical provider and autism is listed in the records.",
	},
	{
		value: "outside-no-autism",
		label: "Outside - No Autism",
		text: "Testing has been done by an outside medical provider and autism was not listed in the records.",
	},
	{
		value: "no-response",
		label: "No Response",
		text: "We reached out twice and got no response.",
	},
	{
		value: "no-records",
		label: "No Records",
		text: "No records.",
	},
] as const;

// Statuses staff pick in the Punchlist's "PA Expiration" cell until the real
// expiration date arrives, at which point the cell holds the date instead.
export const PA_STATUSES = [
	"Ready",
	"Review needed",
	"Submitted",
	"Not moving forward",
	"Denied",
	"N/A",
] as const;

// getPunchData returns date cells as "YYYY-MM-DD".
export const isPunchDate = (value: string | undefined): value is string =>
	/^\d{4}-\d{2}-\d{2}$/.test(value ?? "");

export const ALLOWED_ASD_ADHD_VALUES = [
	"ASD",
	"ADHD",
	"ASD+ADHD",
	"ASD+LD",
	"ADHD+LD",
	"LD",
] as const;

export const PERMISSION_MAP = Object.values(PERMISSIONS).reduce(
	(acc, category) => {
		for (const subgroup of Object.values(category.subgroups)) {
			for (const permission of subgroup.permissions) {
				acc[permission.id] = permission.title;
			}
		}
		return acc;
	},
	{} as Record<string, string>,
);

// Largest PDF accepted for the post-visit message attachment (also enforced
// by the Python sidecar).
export const MAX_POST_VISIT_ATTACHMENT_BYTES = 5 * 1024 * 1024;

// Post-visit TA message text used until staff change it in Settings. The
// Python sender falls back to the same text (POST_VISIT_MESSAGE_* in
// python/utils/constants.py).
export const DEFAULT_POST_VISIT_MESSAGE = {
	subject: "Thank you for visiting us",
	body: "It was nice to meet you, here is an attachment with info like we discussed.",
};

// Issue reports are emailed to this address from the reporting user's account.
export const ISSUE_REPORT_EMAIL = "tech@driftwoodeval.com";

// How often live-updating queries (issue counts, message threads, lists that
// other users change) refetch while the tab is open.
export const POLL_INTERVAL_MS = 60_000;
