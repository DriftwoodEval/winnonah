import { formatInBusinessTime } from "~/lib/utils";

/**
 * Holidays on which the practice sends no texts at all. Mirrored for Python in
 * python/common/src/driftwood_common/holidays.py. Keep the two in step.
 */

/** Western Easter as "YYYY-MM-DD", by the anonymous Gregorian algorithm. */
function easterSunday(year: number): string {
	const a = year % 19;
	const b = Math.floor(year / 100);
	const c = year % 100;
	const d = Math.floor(b / 4);
	const e = b % 4;
	const g = Math.floor((8 * b + 13) / 25);
	const h = (19 * a + b - d - g + 15) % 30;
	const i = Math.floor(c / 4);
	const k = c % 4;
	const weekdayOffset = (32 + 2 * e + 2 * i - h - k) % 7;
	const m = Math.floor((a + 11 * h + 22 * weekdayOffset) / 451);
	const n = h + weekdayOffset - 7 * m + 114;
	const month = Math.floor(n / 31);
	const day = (n % 31) + 1;
	return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The fourth Thursday of November as "YYYY-MM-DD". */
function thanksgiving(year: number): string {
	const novemberFirstWeekday = new Date(Date.UTC(year, 10, 1)).getUTCDay();
	const thursday = 4;
	const day = 1 + ((thursday - novemberFirstWeekday + 7) % 7) + 21;
	return `${year}-11-${day}`;
}

/** The no-text holiday at this instant in business time, or null. */
export function getNoTextHoliday(instant: Date = new Date()): string | null {
	const today = formatInBusinessTime(instant, "yyyy-MM-dd");
	const year = Number(today.slice(0, 4));
	if (today === `${year}-12-25`) return "Christmas Day";
	if (today === easterSunday(year)) return "Easter";
	if (today === thanksgiving(year)) return "Thanksgiving";
	return null;
}
