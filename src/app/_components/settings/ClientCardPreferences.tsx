"use client";

import { ClientInfoCard } from "@components/client/ClientInfoCard";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import { Label } from "@ui/label";
import { useClientCardFields } from "~/hooks/use-client-card-fields";
import {
	CLIENT_CARD_FIELD_IDS,
	CLIENT_CARD_FIELDS,
	type CLIENT_CARD_GROUPS,
	type ClientCardFieldId,
	type ClientCardSummary,
	DEFAULT_CLIENT_CARD_FIELDS,
} from "~/lib/clients/client-card";

/** Field groups laid out as columns, balancing the long lists against the short ones. */
const FIELD_COLUMNS: (typeof CLIENT_CARD_GROUPS)[number][][] = [
	["Title", "Quick facts"],
	["Badges"],
	["Details"],
];

const SAMPLE_CLIENT: ClientCardSummary = {
	id: 123456789,
	status: true,
	fullName: "Sample Client",
	color: "teal",
	dob: "2020-03-14",
	gender: "Female",
	language: "English",
	asdAdhd: "ASD",
	phoneNumber: "8435550123",
	email: "parent@example.com",
	address: "123 Main St, Charleston, SC 29401",
	schoolDistrict: "Charleston County",
	primaryInsurance: "Example_Health",
	secondaryInsurance: ["Example_Secondary"],
	precertExpires: "2027-01-31",
	privatePay: false,
	outstandingBalance: 42.5,
	addedDate: "2026-09-01",
	highPriority: true,
	babyNet: true,
	pause: true,
	autismStop: false,
	alreadyDx: true,
	pendingQuestionnaires: 2,
	using90000BillingCode: true,
	nextAppointment: {
		startTime: new Date("2026-11-12T15:00:00Z"),
		evaluatorName: "Sample Evaluator",
		officeName: "Main Office",
	},
	lastAppointment: {
		startTime: new Date("2026-09-20T14:00:00Z"),
		evaluatorName: "Sample Evaluator",
		officeName: "Main Office",
	},
	assignedEvaluators: ["Sample Evaluator", "Other Evaluator"],
	dashboardSections: ["Questionnaires Done", "Ready to Schedule"],
};

export function ClientCardPreferences() {
	const { fields, isLoading, setFields } = useClientCardFields();

	if (isLoading || !fields) return null;

	const toggle = (id: ClientCardFieldId, checked: boolean) => {
		const next = new Set(fields);
		if (checked) {
			next.add(id);
		} else {
			next.delete(id);
		}
		setFields(CLIENT_CARD_FIELD_IDS.filter((fieldId) => next.has(fieldId)));
	};

	const isDefault =
		fields.length === DEFAULT_CLIENT_CARD_FIELDS.length &&
		DEFAULT_CLIENT_CARD_FIELDS.every((id) => fields.includes(id));

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-start justify-between gap-4">
				<p className="text-sm text-muted-foreground">
					Hover a client's name in lists, dashboards, and schedules to see a
					small card of their info without opening the client page. Choose what
					it shows. Turn every field off to disable the card.
				</p>
				<Button
					disabled={isDefault}
					onClick={() => setFields(DEFAULT_CLIENT_CARD_FIELDS)}
					size="sm"
					variant="outline"
				>
					Reset to default
				</Button>
			</div>
			<div className="flex flex-wrap items-center gap-4 rounded-lg bg-muted/50 p-4">
				<div className="w-72 max-w-full rounded-lg bg-popover p-3 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
					<ClientInfoCard client={SAMPLE_CLIENT} fields={fields} />
				</div>
				<div className="flex flex-col gap-1">
					<p className="text-sm font-medium">Preview</p>
					<p className="max-w-xs text-xs text-muted-foreground">
						Sample data. A real card leaves out fields a client has no value
						for.
					</p>
				</div>
			</div>
			<div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
				{FIELD_COLUMNS.map((groups) => (
					<div className="flex flex-col gap-4" key={groups.join()}>
						{groups.map((group) => (
							<div className="flex flex-col gap-0.5" key={group}>
								<p className="px-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
									{group}
								</p>
								{CLIENT_CARD_FIELDS.filter(
									(field) => field.group === group,
								).map((field) => (
									<div
										className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted"
										key={field.id}
									>
										<Checkbox
											checked={fields.includes(field.id)}
											id={`client-card-${field.id}`}
											onCheckedChange={(value) =>
												toggle(field.id, value === true)
											}
										/>
										<Label
											className="flex-1 cursor-pointer text-sm leading-tight font-normal"
											htmlFor={`client-card-${field.id}`}
										>
											{field.label}
										</Label>
									</div>
								))}
							</div>
						))}
					</div>
				))}
			</div>
		</div>
	);
}
