import { subMonths, subYears } from "date-fns";
import { and, eq, gt, inArray, like, lt, or, sql } from "drizzle-orm";
import { distance as levDistance } from "fastest-levenshtein";
import type { AssessmentSnapshot } from "~/lib/billing";
import { localDateToDateOnly } from "~/lib/utils";
import type { Context } from "~/server/api/trpc";
import {
	assessmentTypes,
	clients,
	inPersonAssessments,
	questionnaires,
} from "~/server/db/schema";
import { getQuestionnaireEligibilityAge } from "~/server/services/questionnaire-age";

export const isNotesOnly = eq(sql`LENGTH(${clients.id})`, 5);

export type ClientRow = typeof clients.$inferSelect;

export function matchNotesOnlyToReal(notesOnlyName: string, real: ClientRow) {
	const legalName = `${real.firstName.toLowerCase()} ${real.lastName.toLowerCase()}`;
	const fullName = real.preferredName
		? `${real.preferredName} ${real.lastName}`.toLowerCase()
		: real.fullName.toLowerCase();
	const distance = Math.min(
		levDistance(notesOnlyName, legalName),
		levDistance(notesOnlyName, fullName),
	);
	const isMatch =
		distance <= 3 ||
		notesOnlyName.includes(legalName) ||
		legalName.includes(notesOnlyName) ||
		(real.preferredName &&
			(notesOnlyName.includes(fullName) || fullName.includes(notesOnlyName)));
	return { distance, isMatch: !!isMatch };
}

// When any candidate is an exact name match (distance 0), the fuzzier ones are
// almost always noise, so keep only the exact matches. Multiple exact matches
// are all kept.
export function preferExactMatches<T extends { distance: number }>(
	matches: T[],
): T[] {
	return matches.some((m) => m.distance === 0)
		? matches.filter((m) => m.distance === 0)
		: matches;
}

async function computeRuleBasedSnapshot(
	db: Context["db"],
	clientId: number,
	ageInYears: number,
	asdAdhd: string | null | undefined,
	sessionStartedAt: Date | null,
): Promise<AssessmentSnapshot> {
	const allRules = await db.query.questionnaireRules.findMany();

	const ageFiltered = allRules.filter(
		(r) => r.minAge <= ageInYears && r.maxAge >= ageInYears,
	);

	const wantedDiagnoses = new Set<string | null>();
	if (!asdAdhd) {
		wantedDiagnoses.add("ASD");
		wantedDiagnoses.add("ADHD");
	} else {
		if (asdAdhd.includes("ASD")) wantedDiagnoses.add("ASD");
		if (asdAdhd.includes("ADHD")) wantedDiagnoses.add("ADHD");
	}

	const applicableRules = ageFiltered.filter((r) => {
		if (r.daeval === "DAEVAL") return r.diagnosis === null;
		return wantedDiagnoses.has(r.diagnosis);
	});

	const neededTypes = new Set<string>();
	for (const rule of applicableRules) {
		for (const q of rule.questionnaires ?? []) neededTypes.add(q);
		for (const ipa of rule.inPersonAssessments ?? []) neededTypes.add(ipa);
	}

	if (neededTypes.size === 0) {
		return {
			minutes: 0,
			computedAt: new Date().toISOString(),
			ageInYears,
			asdAdhd: asdAdhd ?? null,
			includedTypes: [],
			excludedExternal: [],
		};
	}

	const [externalQs, externalIPAs] = await Promise.all([
		db
			.select({ type: questionnaires.questionnaireType })
			.from(questionnaires)
			.where(
				and(
					eq(questionnaires.clientId, clientId),
					eq(questionnaires.status, "EXTERNAL"),
					sessionStartedAt
						? sql`COALESCE(${questionnaires.sent}, ${questionnaires.updatedAt}) >= ${sessionStartedAt}`
						: undefined,
				),
			),
		db
			.select({ type: inPersonAssessments.assessmentType })
			.from(inPersonAssessments)
			.where(
				and(
					eq(inPersonAssessments.clientId, clientId),
					eq(inPersonAssessments.status, "EXTERNAL"),
				),
			),
	]);

	const externalTypes = new Set([
		...externalQs.map((q) => q.type),
		...externalIPAs.map((ipa) => ipa.type),
	]);

	const excludedExternal = [...neededTypes].filter((t) => externalTypes.has(t));
	const billableTypes = [...neededTypes].filter((t) => !externalTypes.has(t));

	const typeRows =
		billableTypes.length > 0
			? await db
					.select({
						name: assessmentTypes.name,
						minutes: assessmentTypes.minutes,
					})
					.from(assessmentTypes)
					.where(inArray(assessmentTypes.name, billableTypes))
			: [];

	const minutes = typeRows.reduce((sum, row) => sum + (row.minutes ?? 0), 0);

	return {
		minutes,
		computedAt: new Date().toISOString(),
		ageInYears,
		asdAdhd: asdAdhd ?? null,
		includedTypes: typeRows.map((r) => r.name),
		excludedExternal,
	};
}

export async function computeAndStoreAssessmentSnapshot(
	db: Context["db"],
	clientId: number,
): Promise<AssessmentSnapshot> {
	const client = await db.query.clients.findFirst({
		where: eq(clients.id, clientId),
		columns: { dob: true, asdAdhd: true, sessionStartedAt: true },
	});
	if (!client) {
		return {
			minutes: 0,
			computedAt: new Date().toISOString(),
			ageInYears: 0,
			asdAdhd: null,
			includedTypes: [],
			excludedExternal: [],
		};
	}

	const ageInYears = await getQuestionnaireEligibilityAge(
		db,
		clientId,
		client.dob,
	);

	const snapshot = await computeRuleBasedSnapshot(
		db,
		clientId,
		ageInYears,
		client.asdAdhd,
		client.sessionStartedAt,
	);

	await db
		.update(clients)
		.set({ assessmentData: snapshot })
		.where(eq(clients.id, clientId));

	return snapshot;
}

export const getPriorityInfo = () => {
	const now = new Date();
	const BNAgeOutDate = subYears(now, 3);
	const highPriorityBNAge = subMonths(now, 30); // 2 years and 6 months

	const isHighPriorityClient = eq(clients.highPriority, true);

	const isHighPriorityBN = and(
		or(
			like(clients.primaryInsurance, "%BabyNet%"),
			sql`JSON_SEARCH(${clients.secondaryInsurance}, 'one', '%BabyNet%') IS NOT NULL`,
			eq(clients.babyNet, true),
		),
		lt(clients.dob, localDateToDateOnly(highPriorityBNAge) as string),
		gt(clients.dob, localDateToDateOnly(BNAgeOutDate) as string),
	);

	const sortReasonSQL = sql<string>`CASE
      WHEN ${isHighPriorityBN} AND ${isHighPriorityClient} THEN 'BabyNet and High Priority'
      WHEN ${isHighPriorityBN} THEN 'BabyNet above 2:6'
      WHEN ${isHighPriorityClient} THEN 'High Priority'
      WHEN ${isNotesOnly} THEN 'Notes Only'
      ELSE 'Added Date'
    END`.as("sortReason");

	const orderBySQL = [
		// Primary sorting: 0 for BabyNet, 1 for top priority, 2 for everyone else
		sql`CASE
			WHEN ${isHighPriorityBN} AND ${isHighPriorityClient} THEN 0
      WHEN ${isHighPriorityBN} THEN 1
      WHEN ${isHighPriorityClient} THEN 2
      ELSE 3
    END`,
		// Secondary sorting: BabyNet group is sorted by DOB, all others by added date
		sql`CASE
      WHEN ${isHighPriorityBN} THEN ${clients.dob}
      ELSE ${clients.addedDate}
    END`,
	];

	// A combined flag for any type of priority status
	const isPriority = or(isHighPriorityClient, isHighPriorityBN);

	return {
		isPriority,
		isHighPriorityClient,
		isHighPriorityBN,
		sortReasonSQL,
		orderBySQL,
	};
};
