import { sql } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import { facetCondition, NONE_FILTER_VALUE, toCountMap } from "./filters";

const dialect = new MySqlDialect();
const render = (condition: Parameters<typeof dialect.sqlToQuery>[0]) =>
	dialect.sqlToQuery(condition).sql;

describe("facetCondition", () => {
	const match = (values: string[]) => sql`v IN (${values.join(",")})`;
	const none = sql`v IS NULL`;

	it("ORs the picked values with None", () => {
		expect(render(facetCondition(["a", NONE_FILTER_VALUE], match, none))).toBe(
			"(v IN (?) or v IS NULL)",
		);
	});

	it("skips match when only None is picked", () => {
		expect(render(facetCondition([NONE_FILTER_VALUE], match, none))).toBe(
			"v IS NULL",
		);
	});

	it("filters everything out when nothing can match", () => {
		expect(render(facetCondition(["stale"], () => undefined, none))).toBe(
			"FALSE",
		);
	});
});

describe("toCountMap", () => {
	it("folds NULL and empty string into None", () => {
		expect(
			toCountMap([
				{ value: "a", count: 2 },
				{ value: null, count: 1 },
				{ value: "", count: 3 },
			]),
		).toEqual({ a: 2, [NONE_FILTER_VALUE]: 4 });
	});
});
