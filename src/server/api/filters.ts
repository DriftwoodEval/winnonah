import { eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { AnyMySqlColumn } from "drizzle-orm/mysql-core";
import type { ALLOWED_ASD_ADHD_VALUES } from "~/lib/constants";
import { getClosestOfficeKey } from "~/lib/utils";
import type { Context } from "~/server/api/trpc";
import {
	clients,
	insuranceAliases,
	insurances,
	officeDriveTimes,
	offices,
} from "~/server/db/schema";

// Sentinel value meaning "the underlying field is null/unset", used across all
// multi-select filters so a user can filter for e.g. "no language on file."
export const NONE_FILTER_VALUE = "__none__";

// Splits a multi-select filter value list into the concrete values to match
// and whether the "None" sentinel was selected too.
export function splitNoneValue(values: string[]) {
	return {
		values: values.filter((v) => v !== NONE_FILTER_VALUE),
		includeNone: values.includes(NONE_FILTER_VALUE),
	};
}

// The WHERE condition for one multi-select facet: rows that `match` the picked
// values, or rows that are `none` when the None sentinel is picked. FALSE when
// nothing can match, so a stale value filters everything out, not nothing.
export function facetCondition(
	selected: string[],
	match: (values: string[]) => SQL | undefined,
	none: SQL | undefined,
): SQL {
	const { values, includeNone } = splitNoneValue(selected);
	return (
		or(
			values.length ? match(values) : undefined,
			includeNone ? none : undefined,
		) ?? sql`FALSE`
	);
}

// text/varchar columns store "unset" as either NULL or an empty string; the
// facet counts fold both into the None sentinel, so the filter must too.
export function isUnsetText(col: AnyMySqlColumn) {
	return or(isNull(col), eq(col, ""));
}

// Facet count rows from a GROUP BY, keyed by value. NULL and empty string both
// count toward the None sentinel.
export function toCountMap(rows: { value: string | null; count: number }[]) {
	const counts: Record<string, number> = {};
	for (const row of rows) {
		const key =
			row.value === null || row.value === "" ? NONE_FILTER_VALUE : row.value;
		counts[key] = (counts[key] ?? 0) + row.count;
	}
	return counts;
}

// Resolves the raw insurance values (shortName + all its aliases) that should
// match a given insurance shortName, mirroring the alias-resolution used in `search`.
// `cache` lets callers that resolve the same shortName repeatedly within one
// request (e.g. directoryFacetCounts, which rebuilds filter conditions once
// per facet) share the lookup instead of re-querying it every time. Storing
// the in-flight promise (not just the resolved value) also collapses
// concurrent lookups for the same shortName into a single query.
export async function resolveInsuranceAliasNames(
	db: Context["db"],
	shortName: string,
	cache?: Map<string, Promise<string[]>>,
) {
	const cached = cache?.get(shortName);
	if (cached) return cached;

	const promise = (async () => {
		const aliasRows = await db
			.select({ name: insuranceAliases.name })
			.from(insuranceAliases)
			.innerJoin(insurances, eq(insuranceAliases.insuranceId, insurances.id))
			.where(eq(insurances.shortName, shortName));

		return [shortName, ...aliasRows.map((row) => row.name)];
	})();

	cache?.set(shortName, promise);
	return promise;
}

export function asdAdhdFacetCondition(selected: string[]) {
	return facetCondition(
		selected,
		(values) =>
			inArray(
				clients.asdAdhd,
				values as (typeof ALLOWED_ASD_ADHD_VALUES)[number][],
			),
		isNull(clients.asdAdhd),
	);
}

// Clients whose secondary insurance JSON list holds any of `names`.
export function secondaryInsuranceIncludes(names: string[]) {
	return or(
		...names.map(
			(name) =>
				sql`JSON_SEARCH(${clients.secondaryInsurance}, 'one', ${name}) IS NOT NULL`,
		),
	);
}

// Picks a single known client's closest office (real Waze distance when cached,
// straight-line fallback otherwise). Used when auto-assigning an office on the
// scheduling sheet or the appointment preview.
export async function getClosestOfficeKeyByDriveTime(
	db: Context["db"],
	clientId: number,
	clientLat: string,
	clientLon: string,
): Promise<string | undefined> {
	const [allOffices, driveTimeRows] = await Promise.all([
		db
			.select({
				key: offices.key,
				latitude: offices.latitude,
				longitude: offices.longitude,
			})
			.from(offices)
			.where(eq(offices.archived, false)),
		db
			.select({
				officeKey: officeDriveTimes.officeKey,
				distanceMiles: officeDriveTimes.distanceMiles,
			})
			.from(officeDriveTimes)
			.where(eq(officeDriveTimes.clientId, clientId)),
	]);

	const driveMilesByOfficeKey = new Map<string, number>();
	for (const row of driveTimeRows) {
		if (row.distanceMiles !== null) {
			driveMilesByOfficeKey.set(row.officeKey, parseFloat(row.distanceMiles));
		}
	}

	return getClosestOfficeKey(
		parseFloat(clientLat),
		parseFloat(clientLon),
		allOffices,
		driveMilesByOfficeKey,
	);
}
