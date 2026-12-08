import { calculateAgeYearsMonths } from "~/lib/utils";

/** Age-based sections of the referral tab. An unparseable or missing DOB gives NaN ages, so every flag comes out false. */
export interface ReferralAgeFlags {
	isUnder3: boolean;
	isBetween2And3: boolean;
	showSchoolQuestion: boolean;
}

/** Every age-based section shown, for callers that must not lose saved data when the DOB is unknown. */
export const ALL_AGE_SECTIONS: ReferralAgeFlags = {
	isUnder3: true,
	isBetween2And3: true,
	showSchoolQuestion: true,
};

export function getReferralAgeFlags(
	dob: string | null | undefined,
): ReferralAgeFlags {
	const age = calculateAgeYearsMonths(dob) ?? {
		years: Number.NaN,
		months: Number.NaN,
	};
	const ageInMonths = age.years * 12 + age.months;
	return {
		isUnder3: age.years < 3,
		isBetween2And3: age.years >= 2 && age.years < 3,
		showSchoolQuestion: ageInMonths >= 33 && age.years <= 19,
	};
}

type ReferralAnswers = {
	charterSchool?: string | null;
	evaluatedByAgency?: string | null;
};

/**
 * Whether the referral tab shows each field. The tab keeps a saved value when its field is hidden (a corrected DOB or a changed answer), so anything that reads `referralData` outside the tab, like the notes copy on push, must check this first. A field with no rule is always shown.
 */
const FIELD_VISIBLE: Record<
	string,
	(data: ReferralAnswers, age: ReferralAgeFlags) => boolean
> = {
	followedByBabyNet: (_, age) => age.isUnder3,
	walking: (_, age) => age.isBetween2And3,
	charterSchool: (_, age) => age.showSchoolQuestion,
	schoolExplanation: (data, age) =>
		age.showSchoolQuestion && data.charterSchool === "yes",
	charterSchoolConfirmed: (data, age) =>
		age.showSchoolQuestion && data.charterSchool === "yes",
	evaluatedByAgency: (_, age) => age.showSchoolQuestion,
	evaluatedByAgencyNotes: (data, age) =>
		age.showSchoolQuestion && data.evaluatedByAgency === "yes",
};

export function isReferralFieldVisible(
	field: string,
	data: ReferralAnswers,
	age: ReferralAgeFlags,
): boolean {
	return FIELD_VISIBLE[field]?.(data, age) ?? true;
}
