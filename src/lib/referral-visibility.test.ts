import { describe, expect, it } from "vitest";
import { referralDataNoteFields } from "~/lib/referral-history";

function yearsAgo(years: number): string {
	const date = new Date();
	date.setFullYear(date.getFullYear() - years);
	return date.toISOString().slice(0, 10);
}

// Born 1900, so always an adult: the age-gated school fields are hidden.
const ADULT_DOB = "1900-01-01";
// One year old: under 3 but not 2 to 3.
const BABY_DOB = yearsAgo(1);
const SCHOOL_AGE_DOB = yearsAgo(8);

const labels = (fields: [string, string][]) => fields.map(([label]) => label);

describe("referralDataNoteFields", () => {
	it("copies filled-in fields that the tab shows", () => {
		const fields = referralDataNoteFields(
			{ notes: "call mom", locationPreference: "virtual" },
			ADULT_DOB,
		);
		expect(labels(fields)).toEqual(["Notes", "Location Preference"]);
	});

	it("drops saved values for fields the tab hides for this age", () => {
		const fields = referralDataNoteFields(
			{
				notes: "call mom",
				followedByBabyNet: "yes",
				walking: "no",
				evaluatedByAgency: "yes",
				evaluatedByAgencyNotes: "MUSC, 2023",
				charterSchool: "yes",
				schoolExplanation: "Some school",
			},
			ADULT_DOB,
		);
		expect(labels(fields)).toEqual(["Notes"]);
	});

	it("shows BabyNet for under 3 and hides outreach status", () => {
		const fields = referralDataNoteFields(
			{ followedByBabyNet: "yes", needsReachOut: "reach_out" },
			BABY_DOB,
		);
		expect(labels(fields)).toEqual(["BabyNet"]);
	});
});

describe("referralDataNoteFields labels", () => {
	it("uses the short notes labels and skips charter confirmation", () => {
		const fields = referralDataNoteFields(
			{
				charterSchool: "yes",
				charterSchoolConfirmed: true,
				evaluatedByAgency: "yes",
			},
			SCHOOL_AGE_DOB,
		);
		expect(fields).toEqual([
			["Charter School", "yes"],
			["Evaluated Elsewhere", "yes"],
		]);
	});
});

describe("referralDataNoteFields order", () => {
	it("follows the referral tab, not the saved key order", () => {
		const fields = referralDataNoteFields(
			{
				otherNotes: "o",
				locationPreference: "virtual",
				evaluatedByAgencyNotes: "e",
				evaluatedByAgency: "yes",
				schoolExplanation: "s",
				charterSchool: "yes",
				notes: "n",
			},
			SCHOOL_AGE_DOB,
		);
		expect(labels(fields)).toEqual([
			"Notes",
			"Charter School",
			"School Notes",
			"Evaluated Elsewhere",
			"Evaluation Notes",
			"Location Preference",
			"Other Notes",
		]);
	});
});

describe("referralDataNoteFields with no usable DOB", () => {
	it("keeps saved age-based fields instead of dropping them", () => {
		const data = {
			followedByBabyNet: "yes",
			charterSchool: "yes",
			schoolExplanation: "s",
		};
		for (const dob of [null, "not-a-date"]) {
			expect(labels(referralDataNoteFields(data, dob))).toEqual([
				"BabyNet",
				"Charter School",
				"School Notes",
			]);
		}
	});
});
