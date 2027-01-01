import { formatInTimeZone, fromZonedTime, toZonedTime } from "date-fns-tz";
import type { InsuranceWithAliases } from "~/lib/models";
import {
	PERMISSION_GROUP_IDS,
	type PermissionId,
	type PermissionsObject,
} from "~/lib/types";
import {
	BUSINESS_TIMEZONE,
	LEGACY_HEADING_FLAGS,
	PERMISSION_MAP,
	type QUESTIONNAIRE_STATUSES,
} from "./constants";

export const IS_DEV = process.env.NODE_ENV === "development";

const currencyFormatter = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
});

export function formatCurrency(amount: number) {
	return currencyFormatter.format(amount);
}

export { cn } from "cn";

export function toTitleCase(str: string): string {
	return str.replace(
		/\w\S*/g,
		(text) => text.charAt(0).toUpperCase() + text.substring(1).toLowerCase(),
	);
}

/**
 * Whether a permissions object grants a permission. An explicit value for the
 * permission wins; otherwise its heading's "all" flag (see PermissionGroupId) decides,
 * then the heading flag it used to sit under (see LEGACY_HEADING_FLAGS).
 */
export function hasPermission(
	userPerms: PermissionsObject,
	permission: PermissionId,
): boolean {
	const legacyFlag = LEGACY_HEADING_FLAGS[permission];
	return !!(
		userPerms[permission] ??
		userPerms[PERMISSION_GROUP_IDS[permission]] ??
		(legacyFlag
			? (userPerms as Record<string, boolean>)[legacyFlag]
			: undefined)
	);
}

/**
 * Whether a client is on BabyNet: the manually-set flag, or "BabyNet" appearing
 * in either insurance on file. Case-insensitive since insurance names on intake
 * aren't consistently cased.
 */
export function isBabyNetInsurance(client: {
	babyNet?: boolean | null;
	primaryInsurance?: string | null;
	secondaryInsurance?: string[] | null;
}): boolean {
	return !!(
		client.babyNet ||
		client.primaryInsurance?.toLowerCase().includes("babynet") ||
		client.secondaryInsurance?.some((s) => s.toLowerCase().includes("babynet"))
	);
}

/**
 * Like hasPermission, but also passes for clients:referral:babynet-limited
 * holders when the client is BabyNet (isBabyNetInsurance) - a narrow role
 * scoped to a few referral/records/push-to-punch actions on BabyNet clients only.
 */
export function hasPermissionOrBabyNetLimited(
	userPerms: PermissionsObject,
	permission: PermissionId,
	client: Parameters<typeof isBabyNetInsurance>[0],
): boolean {
	return (
		hasPermission(userPerms, permission) ||
		(isBabyNetInsurance(client) &&
			hasPermission(userPerms, "clients:referral:babynet-limited"))
	);
}

/**
 * The checkbox columns on the Reports page, each guarded by its own permission.
 */
export const REPORT_FIELD_PERMISSIONS = {
	billed: "reports:billed",
	firstReviewDone: "reports:first-review",
	secondReviewNeeded: "reports:second-review-needed",
	secondReviewDone: "reports:second-review-done",
} as const satisfies Record<string, PermissionId>;

export type ReportField = keyof typeof REPORT_FIELD_PERMISSIONS;

/**
 * Whether a user can see the Reports page: report writers (maxClaimedReports not
 * explicitly zeroed) plus anyone who approves reports or can see everyone's.
 * Writers only see their own reports; "reports:view-all" lifts that.
 */
export function canAccessReports(user: {
	permissions: PermissionsObject;
	maxClaimedReports?: number | null;
}): boolean {
	return (
		user.maxClaimedReports !== 0 ||
		hasPermission(user.permissions, "reports:approve") ||
		hasPermission(user.permissions, "reports:view-all")
	);
}

/**
 * Whether a user can see the new unified /reports page, currently in closed beta.
 * Same audience as canAccessReports, gated further on the reports:beta permission.
 * Remove this gate (and the reports:beta permission) at GA, once /claim-reports
 * and ClaimedReports.tsx are retired in favor of this page.
 */
export function canAccessReportsBeta(user: {
	permissions: PermissionsObject;
	maxClaimedReports?: number | null;
}): boolean {
	return (
		canAccessReports(user) && hasPermission(user.permissions, "reports:beta")
	);
}

/**
 * The piecework date that paid this report, or null. Piecework tracking is
 * recorded per client, so a payment only counts for a report the writer had
 * finished by that date; a later report for the same client is not paid by it.
 */
export function reportPaidDate(
	trackedDate: string | null,
	writerCompletedAt: Date | null,
): string | null {
	if (!trackedDate || !writerCompletedAt) return null;
	const completedOn = formatInBusinessTime(writerCompletedAt, "yyyy-MM-dd");
	return compareDateOnly(completedOn, trackedDate) <= 0 ? trackedDate : null;
}

/**
 * Reformat an error message to be friendlier by replacing permission IDs with their titles.
 */
export function formatError(message: string): string {
	if (message === "UNAUTHORIZED") {
		return "You do not have permission to perform this action.";
	}

	let formattedMessage = message;

	for (const [id, title] of Object.entries(PERMISSION_MAP)) {
		if (formattedMessage.includes(id)) {
			formattedMessage = formattedMessage.replaceAll(id, `"${title}"`);
		}
	}

	return formattedMessage;
}

// Selenium renders every WebDriverException as "Message: <msg>\nStacktrace:\n...",
// which lands in the DB verbatim on some failures, sometimes after a prefix
// such as "Could not assign charter-school consent forms: ". Detect that shape
// rather than stripping it there, so the raw text is preserved in the database
// and only the display is cleaned up.
const SELENIUM_TRACE = /message:[\s\S]*stacktrace:/i;

// The records request script's current short reason for a charter-school
// client with no release forms, and the long wording older rows still hold.
const CHARTER_FORMS_REASON =
	"Charter school release forms not assigned in TherapyAppointment";
const LEGACY_CHARTER_FORMS_REASON =
	/^client is marked charter school but has no charter school release/i;

/**
 * Failure reasons are normally short, human-written strings ("docs not
 * signed", "too young"), but a raw Selenium stack trace can also land in the
 * reason column. Replace the trace with a generic, user-facing message instead
 * of rendering it, keeping any readable prefix. The trace's addresses differ
 * per run, so dropping it also lets identical failures dedupe.
 */
export function sanitizeFailureReason(reason: string): string {
	if (LEGACY_CHARTER_FORMS_REASON.test(reason.trim())) {
		return CHARTER_FORMS_REASON;
	}
	const match = SELENIUM_TRACE.exec(reason);
	if (!match) return reason;
	const prefix = reason.slice(0, match.index).trim().replace(/:$/, "");
	return prefix
		? `${prefix} (automation error)`
		: "automation error, remaining questionnaires must be sent manually";
}

/**
 * Display strings for a client's failures: each reason sanitized, with repeats
 * removed. Identical failures recorded on different runs, or traces that
 * differ only by address, collapse to one entry.
 */
export function uniqueFailureReasons(
	failures: { reason: string }[] | undefined,
): string[] {
	return [
		...new Set((failures ?? []).map((f) => sanitizeFailureReason(f.reason))),
	];
}

export const getInsuranceShortName = (
	officialName: string | null,
	insurances: InsuranceWithAliases[],
) => {
	if (!officialName) return null;
	const insurance = insurances.find(
		(i) =>
			i.shortName === officialName ||
			i.aliases.some((a) => a.name === officialName),
	);
	return insurance?.shortName || officialName;
};

/**
 * How many appointments the client's insurance needs to cover the DA and the
 * eval: 1 means one combined DAEVAL visit, 2 or more means separate visits.
 * Uses the highest value across primary and secondary insurance. Insurances no
 * active evaluator accepts are ignored, since the client can't be scheduled
 * under them. Undefined when no insurance matches.
 */
export function getAppointmentsRequired(
	client: {
		primaryInsurance: string | null;
		secondaryInsurance: string[] | null;
	},
	insurances: (InsuranceWithAliases & {
		appointmentsRequired: number;
		evaluators: { evaluator: { archived: boolean } }[];
	})[],
): number | undefined {
	const findRecord = (name: string | null) =>
		name
			? insurances.find(
					(i) =>
						i.shortName === getInsuranceShortName(name, insurances) ||
						i.aliases.some((a) => a.name === name),
				)
			: undefined;

	return [
		findRecord(client.primaryInsurance),
		...(client.secondaryInsurance ?? []).map(findRecord),
	].reduce<number | undefined>((max, record) => {
		if (!record) return max;
		if (!record.evaluators.some((e) => !e.evaluator.archived)) return max;
		return max === undefined
			? record.appointmentsRequired
			: Math.max(max, record.appointmentsRequired);
	}, undefined);
}

/**
 * Same resolution as getInsuranceShortName, but also reports whether the name
 * actually matched an insurance/alias row, since a miss passes through
 * unchanged and is otherwise indistinguishable from an exact shortName match.
 */
export const resolveInsuranceShortName = (
	officialName: string | null,
	insurances: InsuranceWithAliases[],
): { raw: string | null; shortName: string | null; resolved: boolean } => {
	if (!officialName) return { raw: null, shortName: null, resolved: false };
	const insurance = insurances.find(
		(i) =>
			i.shortName === officialName ||
			i.aliases.some((a) => a.name === officialName),
	);
	return {
		raw: officialName,
		shortName: insurance?.shortName || officialName,
		resolved: !!insurance,
	};
};

export const mapInsuranceToShortNames = (
	primary: string | null,
	secondary: string[] | null,
	insurances: InsuranceWithAliases[],
) => {
	const shortNames = [getInsuranceShortName(primary, insurances)];

	if (secondary) {
		for (const s of secondary) {
			shortNames.push(getInsuranceShortName(s, insurances));
		}
	}

	return shortNames.filter(Boolean).join(" | ");
};

export const getInsuranceShortNamesList = (
	primary: string | null,
	secondary: string[] | null,
	insurances: InsuranceWithAliases[],
): string[] => {
	const names: string[] = [];

	const addInsurance = (insuranceName: string | null) => {
		if (!insuranceName) return;
		const shortName = getInsuranceShortName(insuranceName, insurances);
		if (shortName && !names.includes(shortName)) {
			names.push(shortName);
		}
	};

	addInsurance(primary);
	if (secondary) {
		for (const s of secondary) {
			addInsurance(s);
		}
	}
	return names;
};

/**
 * Resolves the insurance a Medicaid portal lookup points at. The portal's
 * Provider ID (stored as an insurance alias) is tried first; when it matches
 * no insurance, the Organization name is resolved instead.
 */
export const getMedicaidInsuranceShortName = (
	client: {
		medicaidProviderId: string | null;
		medicaidOrganization: string | null;
	},
	insurances: InsuranceWithAliases[],
) => {
	const byProviderId = resolveInsuranceShortName(
		client.medicaidProviderId,
		insurances,
	);
	if (byProviderId.resolved) return byProviderId.shortName;
	return getInsuranceShortName(client.medicaidOrganization, insurances);
};

/**
 * Snapshot of the fields that decide an insurance mismatch. An ignored
 * mismatch only stays ignored while the client's current signature equals the
 * one saved when it was ignored. Secondary insurances are sorted because the
 * nightly summary sync writes them in no guaranteed order.
 */
export const getInsuranceMismatchSignature = (client: {
	medicaidProviderId: string | null;
	medicaidOrganization: string | null;
	primaryInsurance: string | null;
	secondaryInsurance: string[] | null;
}) =>
	JSON.stringify([
		client.medicaidProviderId,
		client.medicaidOrganization,
		client.primaryInsurance,
		[...(client.secondaryInsurance ?? [])].sort(),
	]);

/**
 * Calculate a client's age in whole years and months given their date of
 * birth, as of business-local "today". Returns undefined if dob is missing
 * or unparseable.
 */
export function calculateAgeYearsMonths(
	dob: string | undefined | null,
): { years: number; months: number } | undefined {
	const parsed = parseDateOnly(dob);
	if (!parsed) return undefined;

	// Use business-local "today", not the reading process's own timezone:
	// local Date getters would make this non-deterministic (e.g. shift a day
	// depending on whether the server/CI runner is behind or ahead of UTC).
	const today = parseDateOnly(formatInBusinessTime(new Date(), "yyyy-MM-dd"));
	if (!today) return undefined;

	let years = today.year - parsed.year;
	let months = today.month - parsed.month;
	if (today.day < parsed.day) {
		months -= 1;
	}
	if (months < 0) {
		years -= 1;
		months += 12;
	}
	return { years, months };
}

/**
 * Whether school records are needed for a client of this age: needed from
 * 2 years 9 months through 18, not needed from 20 up, and left unset at 19
 * or for a missing date of birth.
 */
export function recordsNeededForDob(
	dob: string | undefined | null,
): "Needed" | "Not Needed" | null {
	const age = calculateAgeYearsMonths(dob);
	if (!age) return null;
	const totalMonths = age.years * 12 + age.months;
	if (totalMonths >= 33 && age.years < 19) return "Needed";
	if (age.years >= 20) return "Not Needed";
	return null;
}

/**
 * Format a client's age given their date of birth.
 * @param dob The client's date of birth, as a "YYYY-MM-DD" date-only string.
 * @param format The format of the returned age. Can be "short", "years", or "long".
 *   - "short": "X:Y" where X is the number of years and Y is the number of months.
 *   - "years": The number of years as a string.
 *   - "long": A human-readable string like "X years" or "X years, Y months".
 * @returns The formatted age.
 */
export function formatClientAge(dob: string, format = "long") {
	const age = calculateAgeYearsMonths(dob);
	if (!age) {
		return format === "years" ? "0" : "0 years";
	}
	const { years, months } = age;

	if (format === "short") {
		return years >= 3 ? `${years}` : `${years}:${months}`;
	}
	if (format === "years") {
		return `${years}`;
	}
	return years >= 3 ? `${years} years` : `${years} years, ${months} months`;
}

const STATUS_COLOR_MAP: Record<string, string> = {
	COMPLETED: "text-success",
	PENDING: "text-warning",
	SPANISH: "text-warning",
	IGNORING: "text-error",
	RESPONDED: "text-error",
};

export function getStatusColorClass(
	status: (typeof QUESTIONNAIRE_STATUSES)[number] | null,
): string {
	if (!status) return "text-muted-foreground"; // Default color for unknown/null status
	return STATUS_COLOR_MAP[status] ?? "text-muted-foreground";
}

export function getReminderColorClass(
	count: number | null | undefined,
): string {
	if (!count || count === 0) {
		return "";
	}
	if (count >= 3) {
		return "text-error";
	}
	if (count >= 2) {
		return "text-warning";
	}
	if (count >= 1) {
		return "text-success";
	}
	return "";
}

export function formatReminderOffset(hours: number): string {
	if (hours >= 24) {
		const days = hours / 24;
		const formatted = Number.isInteger(days) ? days : days.toFixed(1);
		return `${formatted} ${days === 1 ? "day" : "days"} before`;
	}
	return `${hours}h before`;
}

export function formatPhoneNumber(phoneNumber: string) {
	const digits = phoneNumber.replace(/\D/g, "");
	return digits.replace(
		/^(1)?(\d{3})(\d{3})(\d{4})$/,
		(_, country, a, b, c) => {
			const prefix = country ? "+1 " : "";
			return `${prefix}(${a}) ${b}-${c}`;
		},
	);
}

export function normalizePhoneNumber(phoneNumber: string) {
	const digits = phoneNumber.replace(/\D/g, "");
	if (digits.length === 10) {
		return `+1${digits}`;
	}
	if (digits.length === 11 && digits.startsWith("1")) {
		return `+${digits}`;
	}
	return `+${digits}`;
}

/**
 * Validates a US phone number and returns it as 10 bare digits, matching how
 * clients.phoneNumber is stored. Returns null if it's not a valid 10-digit
 * (optionally 11-digit with a leading 1) US number.
 */
export function parseUsPhoneDigits(phoneNumber: string): string | null {
	const digits = phoneNumber.replace(/\D/g, "");
	if (digits.length === 10) return digits;
	if (digits.length === 11 && digits.startsWith("1")) return digits.slice(-10);
	return null;
}

/**
 * Parse a date-only "YYYY-MM-DD" value into its year/month/day parts, for
 * calendar arithmetic (sorting, age calculation, comparisons) without ever
 * constructing a Date object from it. Date-only columns have no time
 * component or timezone, so there's nothing for a Date object to represent.
 */
export function parseDateOnly(
	date: string | undefined | null,
): { year: number; month: number; day: number } | undefined {
	if (!date) return undefined;
	const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
	if (!match?.[1] || !match[2] || !match[3]) return undefined;
	return {
		year: Number(match[1]),
		month: Number(match[2]),
		day: Number(match[3]),
	};
}

/**
 * Round minutes-from-midnight to the nearest 30-minute slot and render it as
 * a zero-padded "HH:mm" string, for use as a URL query param or similar
 * internal value (not a display string).
 */
export function minutesToTimeString(minutesFromMidnight: number): string {
	const snapped = Math.round(minutesFromMidnight / 30) * 30;
	const total = ((snapped % (24 * 60)) + 24 * 60) % (24 * 60);
	const hours = Math.floor(total / 60);
	const minutes = total % 60;
	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Compare two date-only "YYYY-MM-DD" values chronologically. Nullish values
 * sort first. Usable directly as an Array.prototype.sort comparator.
 */
export function compareDateOnly(
	a: string | undefined | null,
	b: string | undefined | null,
): number {
	if (!a && !b) return 0;
	if (!a) return -1;
	if (!b) return 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Convert a date-only "YYYY-MM-DD" value into a Date at local midnight, for
 * UI components (date pickers, date-fns comparisons) that require a Date
 * object to represent a calendar day. Builds the Date from the string's own
 * year/month/day digits rather than parsing it as an instant, so the result
 * always matches the stored calendar date regardless of local timezone.
 */
export function dateOnlyToLocalDate(
	date: string | undefined | null,
): Date | undefined {
	const parsed = parseDateOnly(date);
	if (!parsed) return undefined;
	return new Date(parsed.year, parsed.month - 1, parsed.day);
}

/**
 * Convert a Date (e.g. from a date picker) into a "YYYY-MM-DD" date-only
 * string, using its local calendar date. Inverse of dateOnlyToLocalDate.
 */
export function localDateToDateOnly(
	date: Date | undefined | null,
): string | undefined {
	if (!date) return undefined;
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/**
 * Whether a date-only policy start/end range covers today. A missing start
 * date means not yet active; a missing end date means no expiration.
 */
export function isPolicyActive(
	startDate: string | undefined | null,
	endDate: string | undefined | null,
): boolean {
	const today = new Date();
	const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
	if (!startDate || compareDateOnly(startDate, todayStr) > 0) return false;
	return !endDate || compareDateOnly(endDate, todayStr) >= 0;
}

export function formatTaMessage(
	questionnaires: { questionnaireType: string; link: string | null }[],
): string {
	return questionnaires
		.map(({ questionnaireType, link }, index) => {
			const notes = questionnaireType.includes("Self")
				? " - For client being tested"
				: "";
			return `${index + 1}) ${link}${notes}`;
		})
		.join("\n");
}

/**
 * Format a date-only "YYYY-MM-DD" column value as M/D/YY. Formats the parts
 * directly rather than going through a Date object, so there's no local
 * timezone to shift the day by.
 */
export const formatShortDate = (
	date: string | undefined | null,
	fallback = "N/A",
): string => {
	const parsed = parseDateOnly(date);
	if (!parsed) return fallback;
	return `${parsed.month}/${parsed.day}/${String(parsed.year).slice(2)}`;
};

/**
 * Format a date-only "YYYY-MM-DD" column value as M/D/YYYY.
 */
export const formatDateOnlyLong = (
	date: string | undefined | null,
	fallback = "",
): string => {
	const parsed = parseDateOnly(date);
	if (!parsed) return fallback;
	return `${parsed.month}/${parsed.day}/${parsed.year}`;
};

const SHORT_MONTH_NAMES = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

/**
 * Format a date-only "YYYY-MM-DD" column value as "Mon D, YYYY".
 */
export const formatDateOnlyMedium = (
	date: string | undefined | null,
	fallback = "",
): string => {
	const parsed = parseDateOnly(date);
	if (!parsed) return fallback;
	return `${SHORT_MONTH_NAMES[parsed.month - 1]} ${parsed.day}, ${parsed.year}`;
};

/**
 * Convert a true-instant (timestamp) column value, e.g. `startTime` or
 * `updatedAt`, into a Date whose local getters (getHours, getDate, etc.)
 * reflect the practice's business timezone rather than the browser/server's
 * own timezone. For grid math and other calendar arithmetic that needs
 * numeric hour/minute/day values; for display use formatInBusinessTime.
 */
export function toBusinessZonedTime(
	date: Date | string | undefined | null,
): Date | undefined {
	if (!date) return undefined;
	const d = toZonedTime(date, BUSINESS_TIMEZONE);
	if (Number.isNaN(d.getTime())) return undefined;
	return d;
}

/**
 * Format a true-instant (timestamp) column value in the practice's business
 * timezone, regardless of the browser/server's own timezone. `pattern` is a
 * date-fns format string (see date-fns `format` docs).
 */
export function formatInBusinessTime(
	date: Date | string | undefined | null,
	pattern: string,
	fallback = "N/A",
): string {
	if (!date) return fallback;
	const d = new Date(date);
	if (Number.isNaN(d.getTime())) return fallback;
	return formatInTimeZone(d, BUSINESS_TIMEZONE, pattern);
}

/**
 * Format the calendar day of a true-instant (timestamp) column value as
 * M/D/YY, e.g. `startTime` or `createdAt`, in business-local time.
 */
export const formatShortInstantDate = (
	date: Date | string | undefined | null,
	fallback = "N/A",
): string => formatInBusinessTime(date, "M/d/yy", fallback);

/**
 * Whether a true-instant value falls on a business-local calendar day before
 * today, so something that happened earlier today does not count as past.
 */
export const isBeforeBusinessToday = (
	date: Date,
	now: Date = new Date(),
): boolean =>
	formatInBusinessTime(date, "yyyy-MM-dd") <
	formatInBusinessTime(now, "yyyy-MM-dd");

/**
 * Convert a Date whose local getters (getHours, getDate, etc.) represent
 * business-local wall-clock time, e.g. one produced by a date/time picker or
 * by `toBusinessZonedTime`, into the true UTC instant it refers to. Inverse
 * of `toBusinessZonedTime`, for writing timestamp columns from UI input.
 */
export function businessZonedTimeToUtcInstant(localDate: Date): Date {
	const year = localDate.getFullYear();
	const month = String(localDate.getMonth() + 1).padStart(2, "0");
	const day = String(localDate.getDate()).padStart(2, "0");
	const hours = String(localDate.getHours()).padStart(2, "0");
	const minutes = String(localDate.getMinutes()).padStart(2, "0");
	const seconds = String(localDate.getSeconds()).padStart(2, "0");
	return fromZonedTime(
		`${year}-${month}-${day}T${hours}:${minutes}:${seconds}`,
		BUSINESS_TIMEZONE,
	);
}

/**
 * Straight-line (great-circle) distance in miles between two lat/lon points.
 */
export function haversineMiles(
	lat1: number,
	lon1: number,
	lat2: number,
	lon2: number,
): number {
	const toRad = (v: number) => (v * Math.PI) / 180;
	const cosAngle = Math.min(
		1,
		Math.cos(toRad(lat1)) *
			Math.cos(toRad(lat2)) *
			Math.cos(toRad(lon2) - toRad(lon1)) +
			Math.sin(toRad(lat1)) * Math.sin(toRad(lat2)),
	);
	return 3959 * Math.acos(cosAngle);
}

/**
 * Distance in miles from a client to one office: the real by-car distance
 * cached in emr_office_drive_time (backfilled by office_drive_times.py,
 * refreshed live when staff open a client's Drive Times popup) when we have
 * one, else the straight-line fallback for a client not yet backfilled or whose
 * last Waze lookup failed. Every closest-office ranking (filter, sort,
 * single-client lookup) uses this so they all agree.
 */
export function getOfficeDistanceMiles(
	clientLat: number,
	clientLon: number,
	office: { latitude: string; longitude: string },
	driveMiles?: number,
): number {
	return (
		driveMiles ??
		haversineMiles(
			clientLat,
			clientLon,
			parseFloat(office.latitude),
			parseFloat(office.longitude),
		)
	);
}

/**
 * Picks the key of the office closest to a client, preferring a cached real
 * drive distance (miles, keyed by office key) over the straight-line fallback.
 * Ties break toward the earlier office in `allOffices`.
 */
export function getClosestOfficeKey(
	clientLat: number,
	clientLon: number,
	allOffices: Array<{ key: string; latitude: string; longitude: string }>,
	driveMilesByOfficeKey?: Map<string, number>,
): string | undefined {
	if (!allOffices.length) return undefined;
	let closestKey: string | undefined;
	let minDist = Infinity;
	for (const office of allOffices) {
		const dist = getOfficeDistanceMiles(
			clientLat,
			clientLon,
			office,
			driveMilesByOfficeKey?.get(office.key),
		);
		if (dist < minDist) {
			minDist = dist;
			closestKey = office.key;
		}
	}
	return closestKey;
}

/**
 * Check if a client ID is a notes only client ID (5 characters long).
 */
export function isNotesOnlyClientId(
	id: string | number | undefined | null,
): boolean {
	if (id === undefined || id === null) return false;
	return id.toString().length === 5;
}

/**
 * True when an error is a transient connectivity failure rather than a real
 * application error: the request never reached the API, or the reverse proxy
 * returned its HTML maintenance/error page instead of JSON (which surfaces as a
 * "Unexpected token '<'" JSON parse error in the tRPC client).
 */
export function isServerUnavailableError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return (
		message.includes("<!DOCTYPE") ||
		message.includes("Unexpected token '<'") ||
		message.includes("is not valid JSON") ||
		message.includes("Failed to fetch") ||
		message.includes("NetworkError") ||
		message.includes("Load failed")
	);
}

/**
 * Create a deterministic color for a user based on their name
 */
export function userBadgeStyle(name: string): React.CSSProperties {
	let hash = 0;
	for (let i = 0; i < name.length; i++) {
		hash = (hash * 31 + name.charCodeAt(i)) | 0;
	}
	const hue = Math.abs(hash) % 360;
	return { backgroundColor: `hsl(${hue} 55% 40%)`, color: "white" };
}

/**
 * Evaluator names are stored as "First (Preferred) Last". Everywhere except
 * settings we show the preferred name in place of the first name:
 * "Alexander (Alex) Smith" becomes "Alex Smith". Names without parentheses
 * are returned unchanged.
 */
export function evaluatorDisplayName(providerName: string): string {
	const match = /^.*?\(([^)]+)\)\s*(.*)$/.exec(providerName);
	if (!match) return providerName;
	return `${match[1]} ${match[2]}`.trim();
}

/** The first word of an evaluator's display name, e.g. "Alex" for "Alexander (Alex) Smith". */
export function evaluatorFirstName(providerName: string): string {
	return evaluatorDisplayName(providerName).split(" ")[0] ?? "";
}

/**
 * Earliest allowed admin review reminder date as a "YYYY-MM-DD" string:
 * tomorrow in business time. Today and earlier are rejected.
 */
export function earliestReminderDate(): string {
	const [y, m, d] = formatInBusinessTime(new Date(), "yyyy-MM-dd")
		.split("-")
		.map(Number) as [number, number, number];
	// Date.UTC rolls the day over month/year ends.
	return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
