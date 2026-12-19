import { and, like, or, sql } from "drizzle-orm";
import { nameSearchWords } from "~/lib/clients/name-search";
import { clients } from "~/server/db/schema";

// SQL conditions for matching client names and IDs against a search string,
// shared by the directory filters and the search procedure.
export function buildClientIdPrefixCondition(trimmedSearch: string) {
	const numericId = parseInt(trimmedSearch, 10);
	if (Number.isNaN(numericId) || !/^\d+$/.test(trimmedSearch)) return undefined;

	return like(clients.id, `${numericId}%`);
}

// fullName with punctuation stripped, matching how search words are cleaned.
// The doubled escaping is deliberate: the backslash has to survive both JS and
// SQL string parsing.
const cleanedFullNameExpr = sql`REGEXP_REPLACE(${clients.fullName}, '[^\\\\w ]', '')`;

export function buildClientNameWordsCondition(trimmedSearch: string) {
	if (trimmedSearch.length < 3 || !/[a-zA-Z]/.test(trimmedSearch)) {
		return undefined;
	}

	const searchWords = nameSearchWords(trimmedSearch);
	if (searchWords.length === 0) return undefined;

	const nameConditions = searchWords.map(
		(word) => sql`${cleanedFullNameExpr} like ${`%${word}%`}`,
	);

	return and(...nameConditions);
}

// Superset SQL prefilter for name words that are within one Levenshtein edit of
// a name in the record. If a single character is substituted, inserted, or
// deleted, at least one half of the word survives intact, so an exact substring
// match on either half is guaranteed to include every true edit-distance-1 hit.
// It also lets through false positives, which fuzzyNameRowMatches removes in
// JS.
export function buildFuzzyNameWordsCondition(searchWords: string[]) {
	const perWord = searchWords.map((word) => {
		if (word.length < 4) {
			return sql`${cleanedFullNameExpr} like ${`%${word}%`}`;
		}
		const mid = Math.ceil(word.length / 2);
		const head = word.slice(0, mid);
		const tail = word.slice(word.length - mid);
		return or(
			sql`${cleanedFullNameExpr} like ${`%${word}%`}`,
			sql`${cleanedFullNameExpr} like ${`%${head}%`}`,
			sql`${cleanedFullNameExpr} like ${`%${tail}%`}`,
		);
	});
	return and(...perWord);
}
