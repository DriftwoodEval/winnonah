"use client";

import { EditPaAssignedToDialog } from "@components/client/EditPaAssignedToDialog";
import { Redact } from "@components/redaction/Redact";
import { ResponsiveDialog } from "@components/shared/ResponsiveDialog";
import type { inferRouterOutputs } from "@trpc/server";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@ui/card";
import { format } from "date-fns";
import { useState } from "react";
import { toast } from "sonner";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import type { Client } from "~/lib/models";
import {
	dateOnlyToLocalDate,
	formatPhoneNumber,
	formatShortInstantDate,
	isPolicyActive,
	toTitleCase,
} from "~/lib/utils";
import type { AppRouter } from "~/server/api/root";
import { api } from "~/trpc/react";

interface InsuranceTabProps {
	client: Client;
}

function formatDate(dateVal: string | null | undefined): string {
	if (!dateVal) return "—";
	const d = dateOnlyToLocalDate(dateVal);
	if (!d) return String(dateVal);
	return format(d, "MM/dd/yyyy");
}

function InfoRow({
	label,
	value,
	sensitive,
}: {
	label: string;
	value: string | null | undefined;
	sensitive?: boolean;
}) {
	if (!value) return null;
	return (
		<div className="flex flex-col gap-0.5">
			<span className="text-xs text-muted-foreground">{label}</span>
			<span className="text-sm">
				{sensitive ? <Redact>{value}</Redact> : value}
			</span>
		</div>
	);
}

function PaAssignedToRow({
	clientId,
	value,
}: {
	clientId: number;
	value?: string;
}) {
	const can = useCheckPermission();
	const [open, setOpen] = useState(false);

	if (!can("clients:pa-assigned-to")) {
		return <InfoRow label="PA Assigned to" value={value} />;
	}

	return (
		<div className="flex flex-col gap-0.5">
			<span className="text-xs text-muted-foreground">PA Assigned to</span>
			<ResponsiveDialog
				description="Update who's assigned to handle this client's prior authorization. This will push the change to the Punchlist."
				open={open}
				setOpen={setOpen}
				title="Edit PA Assigned To"
			>
				<EditPaAssignedToDialog
					clientId={clientId}
					key={value}
					setOpen={setOpen}
					value={value ?? ""}
				/>
			</ResponsiveDialog>
			<Button
				className="h-auto justify-start p-0 font-normal text-foreground max-md:h-auto"
				onClick={() => setOpen(true)}
				type="button"
				variant="link"
			>
				{value || "Assign"}
			</Button>
		</div>
	);
}

function MedicaidRecheckButton({
	clientId,
	requested,
}: {
	clientId: number;
	requested: boolean;
}) {
	const can = useCheckPermission();
	const utils = api.useUtils();
	const request = api.clients.requestMedicaidRecheck.useMutation({
		onSuccess: () => {
			toast.success("Medicaid eligibility will be rechecked on the next run");
			void utils.clients.getOne.invalidate();
		},
		onError: (err) =>
			toast.error("Failed to request Medicaid recheck", {
				description: err.message,
			}),
	});

	if (!can("clients:medicaid-recheck")) return null;

	return (
		<Button
			disabled={requested || request.isPending}
			onClick={() => request.mutate({ clientId })}
			size="sm"
			variant="outline"
		>
			{requested ? "Recheck requested" : "Request recheck"}
		</Button>
	);
}

function SectionHeader({ children }: { children: React.ReactNode }) {
	return (
		<p className="mt-3 mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
			{children}
		</p>
	);
}

type Policy =
	inferRouterOutputs<AppRouter>["clients"]["getInsurancePolicies"]["policies"][number];

type MedicaidEligibility = {
	qualCategory: string | null;
	paymentCategory: string | null;
	medicaidOrganization: string | null;
	medicaidProviderId: string | null;
	organizationInsurance: string | null;
	medicaidCarrier1: string | null;
	medicaidCarrier2: string | null;
	limitedBenefit: string | null;
	medicaidSpecialProgram: string | null;
	medicaidSpecialProgramMessage: string | null;
	medicaidCheckedAt: Date | string | null;
	medicaidRecheck: boolean;
	clientId: number;
};

function PolicyCard({
	policy,
	medicaidEligibility,
}: {
	policy: Policy;
	medicaidEligibility?: MedicaidEligibility;
}) {
	const active = isPolicyActive(policy.policyStartDate, policy.policyEndDate);
	const companyName =
		policy.insuranceCompanyName ?? policy.policyCompanyName ?? null;

	return (
		<Card className="w-full">
			<CardHeader className="pb-2">
				<div className="flex items-start justify-between gap-2">
					<div>
						<CardTitle className="text-base">
							{companyName ?? "Unknown Company"}
						</CardTitle>
						{policy.planName && (
							<CardDescription>{policy.planName}</CardDescription>
						)}
					</div>
					<div className="flex shrink-0 flex-wrap gap-1.5">
						{policy.policyType && (
							<Badge variant="outline">{policy.policyType}</Badge>
						)}
						{policy.privatePay && (
							<Badge variant="secondary">Private Pay</Badge>
						)}
						<Badge variant={active ? "default" : "secondary"}>
							{active ? "Active" : "Inactive"}
						</Badge>
					</div>
				</div>
			</CardHeader>

			<CardContent className="pt-0">
				<div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
					<InfoRow label="Policy #" sensitive value={policy.insuranceNumber} />
					<InfoRow label="Group #" sensitive value={policy.groupNumber} />
					<InfoRow label="Payer ID" value={policy.insurancePayerId} />
					<InfoRow
						label="Start Date"
						value={formatDate(policy.policyStartDate)}
					/>
					<InfoRow label="End Date" value={formatDate(policy.policyEndDate)} />
					<InfoRow label="Employer" sensitive value={policy.employer} />
					<InfoRow
						label="Phone"
						value={
							formatPhoneNumber(
								policy.insurancePhone ?? policy.policyCompanyPhone ?? "",
							) || null
						}
					/>
					<InfoRow
						label="Precert Phone"
						value={
							policy.insurancePrecertPhone
								? formatPhoneNumber(policy.insurancePrecertPhone)
								: null
						}
					/>
					<InfoRow label="Website" value={policy.insuranceWebsite} />
					<InfoRow
						label="Insurance Type"
						value={policy.insuranceType && toTitleCase(policy.insuranceType)}
					/>
				</div>

				{(policy.insuredFirstName ??
					policy.insuredLastName ??
					policy.insuredRelation) && (
					<>
						<SectionHeader>Insured</SectionHeader>
						<div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
							<InfoRow
								label="Name"
								sensitive
								value={
									[
										policy.insuredFirstName,
										policy.insuredMiddleName,
										policy.insuredLastName,
									]
										.filter(Boolean)
										.join(" ") || null
								}
							/>
							<InfoRow label="Relationship" value={policy.insuredRelation} />
							<InfoRow
								label="DOB"
								sensitive
								value={formatDate(policy.insuredDob)}
							/>
							<InfoRow label="Gender" sensitive value={policy.insuredGender} />
							<InfoRow
								label="Phone"
								sensitive
								value={
									policy.insuredPhone
										? formatPhoneNumber(policy.insuredPhone)
										: null
								}
							/>
						</div>
					</>
				)}

				{(policy.deductible ??
					policy.copayAmount ??
					policy.copayPercent ??
					policy.paysAt) && (
					<>
						<SectionHeader>Benefits</SectionHeader>
						<div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
							<InfoRow label="Deductible" value={policy.deductible} />
							<InfoRow label="Deductible Met" value={policy.deductibleMet} />
							<InfoRow label="Pays At" value={policy.paysAt} />
							<InfoRow
								label="Copay"
								value={
									policy.isCopay
										? (policy.copayAmount ?? policy.copayPercent ?? "Yes")
										: null
								}
							/>
							<InfoRow
								label="Precert Required"
								value={
									policy.precertRequired != null
										? policy.precertRequired
											? "Yes"
											: "No"
										: null
								}
							/>
							<InfoRow label="Treat Frequency" value={policy.treatFrequency} />
							<InfoRow label="Auth #" value={policy.benefitsAuthNumber} />
							<InfoRow
								label="Auth Date"
								value={formatDate(policy.benefitsAuthDate)}
							/>
							<InfoRow label="Spoke To" value={policy.benefitsSpokeTO} />
							<InfoRow label="CPT" value={policy.benefitsCpt} />
						</div>
					</>
				)}

				{(policy.precertExpireDate ??
					policy.precertAuthNumber ??
					policy.precertVisitAllowed) && (
					<>
						<SectionHeader>Pre-Certification</SectionHeader>
						<div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
							<InfoRow
								label="Start Date"
								value={formatDate(policy.precertStartDate)}
							/>
							<InfoRow
								label="Expire Date"
								value={formatDate(policy.precertExpireDate)}
							/>
							<InfoRow
								label="Visits Allowed"
								value={policy.precertVisitAllowed}
							/>
							<InfoRow label="Visits Used" value={policy.precertVisitUsed} />
							<InfoRow label="Auth #" value={policy.precertAuthNumber} />
							<InfoRow
								label="Auth Date"
								value={formatDate(policy.precertAuthDate)}
							/>
							<InfoRow label="Spoke To" value={policy.precertSpokeTO} />
							<InfoRow label="CPT" value={policy.precertCpt} />
						</div>
						{policy.precertMemo && (
							<p className="mt-2 text-sm text-muted-foreground">
								{policy.precertMemo}
							</p>
						)}
					</>
				)}

				{(policy.memo ?? policy.clientMemo) && (
					<>
						<SectionHeader>Notes</SectionHeader>
						{policy.memo && (
							<p className="text-sm">
								<Redact>{policy.memo}</Redact>
							</p>
						)}
						{policy.clientMemo && policy.clientMemo !== policy.memo && (
							<p className="text-sm text-muted-foreground">
								<Redact>{policy.clientMemo}</Redact>
							</p>
						)}
					</>
				)}

				{medicaidEligibility && (
					<>
						<div className="flex items-center justify-between">
							<SectionHeader>Medicaid Eligibility</SectionHeader>
							<MedicaidRecheckButton
								clientId={medicaidEligibility.clientId}
								requested={medicaidEligibility.medicaidRecheck}
							/>
						</div>
						<div className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
							<InfoRow
								label="Qual. Category"
								value={medicaidEligibility.qualCategory}
							/>
							<InfoRow
								label="Payment Category"
								value={medicaidEligibility.paymentCategory}
							/>
							<InfoRow
								label="Organization"
								value={
									medicaidEligibility.organizationInsurance ===
									medicaidEligibility.medicaidOrganization
										? medicaidEligibility.medicaidOrganization
										: `${medicaidEligibility.organizationInsurance} (${medicaidEligibility.medicaidOrganization})`
								}
							/>
							<InfoRow
								label="Provider ID"
								value={medicaidEligibility.medicaidProviderId}
							/>
							<InfoRow
								label="Carrier 1"
								value={medicaidEligibility.medicaidCarrier1}
							/>
							<InfoRow
								label="Carrier 2"
								value={medicaidEligibility.medicaidCarrier2}
							/>
							<InfoRow
								label="Limited Benefit"
								value={medicaidEligibility.limitedBenefit}
							/>
							<InfoRow
								label="Special Program"
								value={medicaidEligibility.medicaidSpecialProgram}
							/>
							<InfoRow
								label="Checked At"
								value={
									medicaidEligibility.medicaidCheckedAt
										? formatShortInstantDate(
												medicaidEligibility.medicaidCheckedAt,
											)
										: null
								}
							/>
						</div>
						{medicaidEligibility.medicaidSpecialProgramMessage && (
							<p className="mt-2 text-sm text-muted-foreground">
								{medicaidEligibility.medicaidSpecialProgramMessage}
							</p>
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}

export function InsuranceTab({ client }: InsuranceTabProps) {
	const clientId = client.id;
	const { data, isLoading } = api.clients.getInsurancePolicies.useQuery(
		clientId,
		{ refetchInterval: POLL_INTERVAL_MS },
	);

	const paAssignedTo = client.paAssignedTo ?? undefined;

	// Private-pay "policies" carry no real insurance company, just a
	// leftover/synced row - showing a card for them reads as "Unknown Company".
	const policies = (data?.policies ?? []).filter((p) => !p.privatePay);
	// Shown on the policy the portal lookup searched, once a lookup has found the client.
	const medicaidEligibility = client.medicaidPolicyId
		? {
				qualCategory: client.qualCategory ?? null,
				paymentCategory: client.paymentCategory ?? null,
				medicaidOrganization: client.medicaidOrganization ?? null,
				medicaidProviderId: client.medicaidProviderId ?? null,
				organizationInsurance: data?.organizationInsurance ?? null,
				medicaidCarrier1: client.medicaidCarrier1 ?? null,
				medicaidCarrier2: client.medicaidCarrier2 ?? null,
				limitedBenefit: client.limitedBenefit ?? null,
				medicaidSpecialProgram: client.medicaidSpecialProgram ?? null,
				medicaidSpecialProgramMessage:
					client.medicaidSpecialProgramMessage ?? null,
				medicaidCheckedAt: client.medicaidCheckedAt ?? null,
				medicaidRecheck: client.medicaidRecheck,
				clientId,
			}
		: undefined;

	const active = policies.filter((p) =>
		isPolicyActive(p.policyStartDate, p.policyEndDate),
	);
	const inactive = policies.filter(
		(p) => !isPolicyActive(p.policyStartDate, p.policyEndDate),
	);

	return (
		<div className="flex w-full flex-col gap-4">
			<PaAssignedToRow clientId={clientId} value={paAssignedTo} />
			{isLoading ? (
				[1, 2].map((i) => (
					<div
						className="h-40 w-full animate-pulse rounded-lg bg-muted"
						key={i}
					/>
				))
			) : !policies.length ? (
				<p className="text-center text-sm text-muted-foreground">
					No insurance policies found.
				</p>
			) : (
				<>
					{active.map((policy) => (
						<PolicyCard
							key={policy.policyId}
							medicaidEligibility={
								policy.policyId === client.medicaidPolicyId
									? medicaidEligibility
									: undefined
							}
							policy={policy}
						/>
					))}
					{inactive.length > 0 && (
						<>
							{active.length > 0 && (
								<p className="text-sm font-medium text-muted-foreground">
									Inactive Policies
								</p>
							)}
							{inactive.map((policy) => (
								<PolicyCard
									key={policy.policyId}
									medicaidEligibility={
										policy.policyId === client.medicaidPolicyId
											? medicaidEligibility
											: undefined
									}
									policy={policy}
								/>
							))}
						</>
					)}
				</>
			)}
		</div>
	);
}
