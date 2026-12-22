import { fromZonedTime } from "date-fns-tz";
import { BUSINESS_TIMEZONE } from "~/lib/constants";

const TIMESTAMP_WITHOUT_OFFSET =
	/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/**
 * Rewrites every timestamp in an audit log detail that has no UTC offset as an
 * explicit UTC instant, so it displays the same in any browser timezone.
 *
 * What such a timestamp means depends on who logged it. The Python appointment
 * actions log database values, which are UTC. Placeholder bookings and Google
 * Calendar events log the practice's wall-clock time.
 */
export function withExplicitOffsets(action: string, detail: unknown): unknown {
	const timezone = action.startsWith("python.appointments.")
		? "UTC"
		: BUSINESS_TIMEZONE;

	const convert = (value: unknown): unknown => {
		if (typeof value === "string") {
			const match = TIMESTAMP_WITHOUT_OFFSET.exec(value);
			if (!match) return value;
			const instant = fromZonedTime(`${match[1]}T${match[2]}`, timezone);
			return Number.isNaN(instant.getTime()) ? value : instant.toISOString();
		}
		if (Array.isArray(value)) return value.map(convert);
		if (typeof value === "object" && value !== null) {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, convert(item)]),
			);
		}
		return value;
	};
	return convert(detail);
}
