"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import {
	DismissButton,
	DismissedBadge,
	HideDismissedToggle,
	type ListDismissals,
	useListDismissals,
} from "@components/dashboard/ListDismissals";
import { PinListButton } from "@components/dashboard/PinListButton";
import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import { Badge } from "@ui/badge";
import { Skeleton } from "@ui/skeleton";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { getHexFromColor, isClientColor } from "~/lib/colors";
import {
	type DashboardClient,
	SECTION_NEEDS_OUTREACH,
	SECTION_REACHED_OUT_NEEDS_REVIEW,
	SECTION_RECORDS_NEEDED_NOT_REQUESTED,
	SECTION_RECORDS_REQUESTED_NOT_RETURNED,
} from "~/lib/dashboard";
import type { Client, FullClientInfo } from "~/lib/models";
import { uniqueFailureReasons } from "~/lib/utils";
import { api } from "~/trpc/react";

interface DashboardSectionWidgetProps {
	sectionTitle: string;
}

export function DashboardSectionWidget({
	sectionTitle,
}: DashboardSectionWidgetProps) {
	const { data, isLoading, isError, refetch } =
		api.google.getDashboardData.useQuery(undefined, {
			refetchInterval: 180000,
		});
	const section = data?.sections.find((s) => s.title === sectionTitle);
	const rawClients = section?.clients ?? [];
	const dismissals = useListDismissals(
		`section:${sectionTitle}`,
		rawClients.map((c) => c.id),
		!!data,
	);

	if (isLoading) {
		return (
			<div className="flex flex-col gap-2 p-3">
				<Skeleton className="h-4 w-1/2" />
				<Skeleton className="h-3 w-full" />
				<Skeleton className="h-3 w-full" />
				<Skeleton className="h-3 w-3/4" />
			</div>
		);
	}

	if (isError) {
		return <ErrorState compact onRetry={refetch} />;
	}

	const sortedClients =
		sectionTitle === SECTION_RECORDS_REQUESTED_NOT_RETURNED
			? rawClients.toSorted((a, b) => {
					const aDate =
						(a as FullClientInfo).externalRecordsRequestedDate ?? "";
					const bDate =
						(b as FullClientInfo).externalRecordsRequestedDate ?? "";
					return aDate < bDate ? -1 : aDate > bDate ? 1 : 0;
				})
			: rawClients;
	const clients = dismissals.filterVisible(sortedClients, (c) => c.id);

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
				<span className="text-sm font-medium">
					{sectionTitle}{" "}
					<span className="text-muted-foreground">({clients.length})</span>
				</span>
				<PinListButton
					pinned={{ kind: "dashboardSection", title: sectionTitle }}
				/>
			</div>
			<div className="px-3 pt-2 empty:hidden">
				<HideDismissedToggle dismissals={dismissals} />
			</div>
			{clients.length === 0 ? (
				<EmptyState compact title="No clients in this list" />
			) : (
				<ul className="min-h-0 flex-1 divide-y overflow-auto">
					{clients.map((client) => (
						<DashboardClientRow
							client={client}
							dismissals={dismissals}
							key={client.id}
							sectionTitle={sectionTitle}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

function DashboardClientRow({
	client,
	dismissals,
	sectionTitle,
}: {
	client: DashboardClient;
	dismissals: ListDismissals;
	sectionTitle: string;
}) {
	const { data: session } = useSession();

	const full = client as FullClientInfo & DashboardClient;
	const bare = client as Client & DashboardClient;

	const name = full.fullName ?? full["Client Name"] ?? String(client.id);
	const hash = full.hash ?? "";
	const color = full.color;
	const language = full.language ?? full.Language;
	const extraInfo = full.extraInfo;

	const isOutreachSection =
		sectionTitle === SECTION_NEEDS_OUTREACH ||
		sectionTitle === SECTION_REACHED_OUT_NEEDS_REVIEW;
	const isRecordsNeededNotRequestedSection =
		sectionTitle === SECTION_RECORDS_NEEDED_NOT_REQUESTED;
	const isRecordsNotReturnedSection =
		sectionTitle === SECTION_RECORDS_REQUESTED_NOT_RETURNED;

	const showLanguage =
		(isOutreachSection || isRecordsNeededNotRequestedSection) &&
		language &&
		language.toLowerCase() !== "english";

	const claimedBy = bare.referralData?.outreachClaimedBy;
	const isClaimedByMe = claimedBy === session?.user?.name;

	const href = `/clients/${hash}${isOutreachSection ? "?tab=referral" : ""}`;

	return (
		<li className="flex items-center pr-2">
			<Link
				className="flex min-w-0 grow items-start justify-between gap-2 px-3 py-1.5 text-sm hover:bg-muted/50"
				href={href}
			>
				<span className="flex min-w-0 flex-col gap-0.5">
					<span className="flex min-w-0 flex-wrap items-center gap-1.5">
						{color && isClientColor(color) && (
							<span
								className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
								style={{ backgroundColor: getHexFromColor(color) }}
							/>
						)}
						<span className="truncate">
							<ClientHoverCard clientHash={full.hash}>
								<Redact>{name}</Redact>
							</ClientHoverCard>
						</span>
						{isRecordsNotReturnedSection && full.asdAdhd && (
							<span className="shrink-0 text-xs text-muted-foreground">
								{full.asdAdhd}
							</span>
						)}
						{showLanguage && (
							<span className="shrink-0 text-xs font-bold text-destructive">
								({language})
							</span>
						)}
						{claimedBy && (
							<span className="shrink-0 text-xs text-muted-foreground">
								{isClaimedByMe
									? "Claimed by you"
									: `Claimed by ${claimedBy.split(" ")[0]}`}
							</span>
						)}
						{isRecordsNotReturnedSection && full.evaluationInProcess && (
							<Badge className="shrink-0" size="sm" variant="destructive">
								Eval In Process
							</Badge>
						)}
						{dismissals.isDismissed(client.id) && (
							<DismissedBadge note={dismissals.noteFor(client.id)} />
						)}
						{full.autismStop && (
							<Badge className="shrink-0" size="sm" variant="warning">
								Autism Stop
							</Badge>
						)}
						{full.pause && (
							<Badge className="shrink-0" size="sm" variant="warning">
								Paused
							</Badge>
						)}
						{uniqueFailureReasons(full.failures).map((reason) => (
							<Badge
								className="shrink-0"
								key={reason}
								size="sm"
								variant="destructive"
							>
								{reason}
							</Badge>
						))}
					</span>
					{full.matchedSections && (
						<span className="text-xs text-muted-foreground">
							{full.matchedSections.join(", ")}
						</span>
					)}
				</span>
				{extraInfo && (
					<span className="mt-0.5 shrink-0 text-xs text-muted-foreground">
						{extraInfo}
					</span>
				)}
			</Link>
			<DismissButton clientId={client.id} dismissals={dismissals} />
		</li>
	);
}
