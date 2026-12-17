"use client";
import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { ManualAddressDialog } from "@components/client/location/ManualAddressDialog";
import { MergePreviewDialog } from "@components/clients/MergePreviewDialog";
import { Redact } from "@components/redaction/Redact";
import { EmptyState } from "@components/shared/EmptyState";
import { ErrorState } from "@components/shared/ErrorState";
import { ResponsiveDialog } from "@components/shared/ResponsiveDialog";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@ui/card";
import { Label } from "@ui/label";
import { ScrollArea } from "@ui/scroll-area";
import { Separator } from "@ui/separator";
import { Textarea } from "@ui/textarea";
import { formatDistanceToNow } from "date-fns";
import {
	ClipboardList,
	Loader2,
	MapIcon,
	MapPinIcon,
	Pin,
	PinOff,
	RotateCw,
	UserX,
} from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { useIssueCounts } from "~/hooks/use-issue-counts";
import { useIssueListOrder } from "~/hooks/use-issue-list-order";
import type {
	DuplicateDriveGroup,
	SharedQuestionnaireData,
} from "~/lib/api-types";
import {
	ACTION_ITEM_IDS,
	ISSUE_LIST_PERMISSIONS,
	ISSUE_TITLES,
	type IssueListId,
	splitActionItems,
} from "~/lib/issues/issue-titles";
import type { Client, ClientWithIssueInfo } from "~/lib/models";
import type { PermissionId } from "~/lib/types";
import {
	formatClientAge,
	formatInBusinessTime,
	formatShortDate,
} from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import {
	DDS_REQUESTS_DESCRIPTION,
	DdsRequestActions,
} from "./DdsRequestActions";
import { IssueListCustomizer } from "./IssueListCustomizer";

interface IssueListProps {
	title: string;
	description?: string;
	clients: ClientWithIssueInfo[];
	action?: React.ReactNode;
	fill?: boolean;
	showOutreachLog?: boolean;
	rowAction?: (client: ClientWithIssueInfo) => React.ReactNode;
}

export const ClientAgeLabel = ({ client }: { client: ClientWithIssueInfo }) => (
	<span className="shrink-0 text-sm text-muted-foreground">
		{client.dob ? formatClientAge(client.dob, "years") : ""}
	</span>
);

export const SpecialAccommodationsActions = ({
	clientId,
}: {
	clientId: number;
}) => {
	const utils = api.useUtils();
	const decide = api.clients.decideSpecialAccommodations.useMutation({
		onSuccess: () => utils.clients.getSpecialAccommodations.invalidate(),
		onError: (error) => toast.error(error.message),
	});
	return (
		<div className="flex gap-1">
			<Button
				disabled={decide.isPending}
				onClick={() => decide.mutate({ clientId, decision: "approved" })}
				size="sm"
				variant="outline"
			>
				Approve
			</Button>
			<Button
				disabled={decide.isPending}
				onClick={() => decide.mutate({ clientId, decision: "denied" })}
				size="sm"
				variant="ghost"
			>
				Deny
			</Button>
		</div>
	);
};

export const IssueList = ({
	title,
	description,
	clients,
	action,
	fill,
	showOutreachLog,
	rowAction,
}: IssueListProps) => {
	const utils = api.useUtils();
	const savedClientRef = useRef<HTMLDivElement>(null);
	const savedPlaceKey = title
		.split(" ")
		.map((word, index) =>
			index === 0
				? word.toLowerCase()
				: word.replace(/^[a-z]/, (letter) => letter.toUpperCase()),
		)
		.join("");

	const { data: savedPlaces } = api.users.getSavedPlaces.useQuery();
	const savedPlaceData = savedPlaces?.[savedPlaceKey || ""];
	const savedPlaceHash = savedPlaceData?.hash;
	const savedPlaceIndex =
		typeof savedPlaceData === "object" && savedPlaceData !== null
			? savedPlaceData?.index
			: undefined;

	const { mutate: updateSavedPlaces } = api.users.updateSavedPlaces.useMutation(
		{
			onSuccess: () => {
				utils.users.getSavedPlaces.invalidate();
			},
		},
	);

	const { mutate: deleteSavedPlace } = api.users.deleteSavedPlace.useMutation({
		onSuccess: () => {
			utils.users.getSavedPlaces.invalidate();
		},
	});

	useEffect(() => {
		if (!savedPlaceKey || !savedPlaceHash || clients.length === 0) return;

		const savedClientIndex = clients.findIndex(
			(client) => client.hash === savedPlaceHash,
		);

		if (savedClientIndex === -1) {
			const fallbackIndex =
				savedPlaceIndex !== undefined
					? Math.min(savedPlaceIndex - 1, clients.length - 1)
					: 0;

			if (clients[fallbackIndex]) {
				updateSavedPlaces({
					key: savedPlaceKey,
					clientId: clients[fallbackIndex].id,
					hash: clients[fallbackIndex].hash,
					index: fallbackIndex,
				});
			}
		}
	}, [
		clients,
		savedPlaceKey,
		savedPlaceHash,
		savedPlaceIndex,
		updateSavedPlaces,
	]);

	const isSavedClient = (clientHash: string) => {
		return savedPlaceKey && savedPlaceHash === clientHash;
	};

	const scrollToSavedClient = () => {
		if (savedClientRef.current) {
			savedClientRef.current.scrollIntoView({
				behavior: "smooth",
			});
		}
	};

	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96 w-full sm:w-96"}>
			<ScrollArea
				className={`h-full w-full rounded-md border bg-card text-card-foreground shadow-sm [&>[data-slot=scroll-area-viewport]>div]:!block`}
				type="auto"
			>
				<div className="p-4">
					<div className="flex items-center justify-between gap-4">
						<h1 className="mb-1 text-lg leading-none font-bold">
							{title}{" "}
							<span className="text-sm font-medium text-muted-foreground">
								({clients.length})
							</span>
						</h1>
						<div className="mb-1 flex items-center gap-2">
							{savedPlaceKey && savedPlaceHash && (
								<Button
									aria-label="Scroll to saved client"
									className="text-xs font-medium text-muted-foreground"
									onClick={scrollToSavedClient}
									size="sm"
									type="button"
									variant="ghost"
								>
									<MapIcon className="h-3 w-3" />
									<span className="hidden sm:block">Go to saved</span>
								</Button>
							)}
							{action && <div>{action}</div>}
						</div>
					</div>
					{description && (
						<p className="mb-4 text-xs text-muted-foreground">{description}</p>
					)}
					{clients.length === 0 && (
						<EmptyState compact title="No clients in this list" />
					)}
					{clients.map((client, index) => (
						<div
							className="scroll-mt-12"
							key={`${client.hash}-${client.ddsRequestId ?? ""}`}
							ref={isSavedClient(client.hash) ? savedClientRef : null}
						>
							<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
								<Link
									className="min-w-40 flex-1"
									href={`/clients/${client.hash}`}
								>
									<div className="text-sm break-words">
										<ClientHoverCard clientHash={client.hash}>
											<Redact>{client.fullName}</Redact>{" "}
										</ClientHoverCard>
										{client.additionalInfo && (
											<span className="text-muted-foreground">
												<Redact>{client.additionalInfo}</Redact>
											</span>
										)}
										{client.initialFailureDate && (
											<div className="text-xs text-muted-foreground">
												(first failed{" "}
												{formatShortDate(client.initialFailureDate)})
											</div>
										)}
										{showOutreachLog &&
											(() => {
												const attempts = getOutreachAttempts(client);
												const lastAttempt = attempts.at(-1);
												if (!lastAttempt) return null;
												return (
													<div className="text-xs text-muted-foreground">
														{attempts.length} attempt
														{attempts.length === 1 ? "" : "s"} logged, last{" "}
														{formatInBusinessTime(
															lastAttempt.attemptedAt,
															"MM/dd/yy",
														)}
														{lastAttempt.attemptedBy
															? ` – ${lastAttempt.attemptedBy}`
															: ""}
														{lastAttempt.notes ? (
															<>
																: <Redact>{lastAttempt.notes}</Redact>
															</>
														) : null}
													</div>
												);
											})()}
									</div>
								</Link>
								{client.flag === "poor_address_lookup" && (
									<ManualAddressDialog
										client={client}
										trigger={
											<Button size="icon-sm" variant="ghost">
												<MapPinIcon className="h-3 w-3" />
											</Button>
										}
									/>
								)}
								{showOutreachLog && (
									<LogOutreachAttemptButton client={client} />
								)}
								{rowAction?.(client)}
							</div>
							{isSavedClient(client.hash) && (
								<button
									aria-label={`Remove ${client.fullName} as saved client for ${title}`}
									className="group relative flex w-full cursor-pointer items-center py-2"
									onClick={() => {
										if (savedPlaceKey) {
											deleteSavedPlace({ key: savedPlaceKey });
										}
									}}
									type="button"
								>
									<Separator className="my-2 flex-1 rounded bg-secondary data-[orientation=horizontal]:h-1" />
									<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-secondary px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
										<PinOff className="h-4 w-4" />
									</div>
								</button>
							)}

							{index < clients.length - 1 &&
								savedPlaceKey &&
								!isSavedClient(client.hash) && (
									<button
										aria-label={`Set ${client.fullName} as saved client for ${title}`}
										className="group relative flex w-full cursor-pointer items-center py-2"
										onClick={() => {
											updateSavedPlaces({
												key: savedPlaceKey,
												clientId: client.id,
												hash: client.hash,
												index,
											});
										}}
										type="button"
									>
										<Separator className="flex-1" />
										<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
											<Pin className="h-4 w-4" />
										</div>
									</button>
								)}

							{index < clients.length - 1 && !savedPlaceKey && (
								<Separator className="my-2" />
							)}
						</div>
					))}
				</div>
			</ScrollArea>
		</div>
	);
};

interface OutreachAttempt {
	attemptedAt: string;
	attemptedBy?: string;
	notes?: string;
}

function getOutreachAttempts(client: ClientWithIssueInfo): OutreachAttempt[] {
	const loggedAttempts = client.referralData?.privatePayOutreachAttempts ?? [];
	const attempts: OutreachAttempt[] = client.referralMessageSentAt
		? [
				{
					attemptedAt: new Date(client.referralMessageSentAt).toISOString(),
					notes: "Outreach text message sent",
				},
				...loggedAttempts,
			]
		: loggedAttempts;

	return [...attempts].sort(
		(a, b) =>
			new Date(a.attemptedAt).getTime() - new Date(b.attemptedAt).getTime(),
	);
}

function LogOutreachAttemptButton({ client }: { client: ClientWithIssueInfo }) {
	const utils = api.useUtils();
	const [open, setOpen] = useState(false);
	const [notes, setNotes] = useState("");
	const attempts = getOutreachAttempts(client);

	const logAttemptMutation =
		api.clients.logPrivatePayOutreachAttempt.useMutation({
			onSuccess: () => {
				utils.clients.getPossiblePrivatePay.invalidate();
				toast.success("Outreach attempt logged");
				setNotes("");
				setOpen(false);
			},
			onError: (error) => {
				toast.error("Failed to log outreach attempt", {
					description: error.message,
				});
			},
		});

	return (
		<ResponsiveDialog
			description="Add notes about this attempt, then confirm to log it."
			footer={
				<Button
					disabled={logAttemptMutation.isPending}
					onClick={() =>
						logAttemptMutation.mutate({
							clientId: client.id,
							notes: notes || undefined,
						})
					}
				>
					{logAttemptMutation.isPending ? (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					) : null}
					Log Attempt
				</Button>
			}
			open={open}
			setOpen={setOpen}
			title="Log Outreach Attempt"
			trigger={
				<Button
					size="icon-sm"
					title={`${attempts.length} attempt(s) logged`}
					variant="ghost"
				>
					<ClipboardList className="h-3 w-3" />
				</Button>
			}
		>
			<div className="space-y-4 px-4 sm:px-0">
				{attempts.length > 0 && (
					<div className="space-y-2 rounded-lg bg-muted p-4 text-sm">
						<Label className="font-semibold">Previous Attempts</Label>
						<ul className="space-y-1">
							{attempts.map((attempt) => (
								<li className="text-muted-foreground" key={attempt.attemptedAt}>
									{formatInBusinessTime(
										attempt.attemptedAt,
										"MMM d, yyyy h:mm a",
									)}
									{attempt.attemptedBy ? ` – ${attempt.attemptedBy}` : ""}
									{attempt.notes ? (
										<>
											: <Redact>{attempt.notes}</Redact>
										</>
									) : null}
								</li>
							))}
						</ul>
					</div>
				)}
				<div className="space-y-2">
					<Label className="font-semibold" htmlFor="privatePayAttemptNotes">
						Notes
					</Label>
					<Textarea
						id="privatePayAttemptNotes"
						onChange={(e) => setNotes(e.target.value)}
						placeholder="What happened on this attempt..."
						value={notes}
					/>
				</div>
			</div>
		</ResponsiveDialog>
	);
}

interface SuggestionIssueListProps {
	title: string;
	description?: string;
	items: {
		id: string;
		name: string;
		hash?: string;
		suggestions: Client[];
		originalData?: Client; // For MergePreviewDialog if it's a NotesOnly client
	}[];
	onAction?: (itemId: string, suggestedId: number) => void;
	isActioning?: boolean;
	actionButtonText?: string;
	action?: React.ReactNode;
	fill?: boolean;
}

export const SuggestionIssueList = ({
	title,
	description,
	items,
	onAction: onFix,
	isActioning: isFixing,
	actionButtonText: fixButtonText = "Fix",
	action,
	fill,
}: SuggestionIssueListProps) => {
	const utils = api.useUtils();
	const savedClientRef = useRef<HTMLDivElement>(null);
	const savedPlaceKey = title
		.split(" ")
		.map((word, index) =>
			index === 0
				? word.toLowerCase()
				: word.replace(/^[a-z]/, (letter) => letter.toUpperCase()),
		)
		.join("");

	const { data: savedPlaces } = api.users.getSavedPlaces.useQuery();
	const savedPlaceData = savedPlaces?.[savedPlaceKey || ""];
	const savedPlaceHash = savedPlaceData?.hash;
	const savedPlaceIndex =
		typeof savedPlaceData === "object" && savedPlaceData !== null
			? savedPlaceData?.index
			: undefined;

	const { mutate: updateSavedPlaces } = api.users.updateSavedPlaces.useMutation(
		{
			onSuccess: () => {
				utils.users.getSavedPlaces.invalidate();
			},
		},
	);

	const { mutate: deleteSavedPlace } = api.users.deleteSavedPlace.useMutation({
		onSuccess: () => {
			utils.users.getSavedPlaces.invalidate();
		},
	});

	useEffect(() => {
		if (!savedPlaceKey || !savedPlaceHash || items.length === 0) return;

		const savedItemIndex = items.findIndex(
			(item) => item.id === savedPlaceHash,
		);

		if (savedItemIndex === -1) {
			const fallbackIndex =
				savedPlaceIndex !== undefined
					? Math.min(savedPlaceIndex - 1, items.length - 1)
					: 0;

			if (items[fallbackIndex]) {
				updateSavedPlaces({
					key: savedPlaceKey,
					hash: items[fallbackIndex].id,
					index: fallbackIndex,
				});
			}
		}
	}, [
		items,
		savedPlaceKey,
		savedPlaceHash,
		savedPlaceIndex,
		updateSavedPlaces,
	]);

	const isSavedItem = (itemId: string) => {
		return savedPlaceKey && savedPlaceHash === itemId;
	};

	const scrollToSavedItem = () => {
		if (savedClientRef.current) {
			savedClientRef.current.scrollIntoView({
				behavior: "smooth",
			});
		}
	};

	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96"}>
			<ScrollArea
				className={`${fill ? "h-full w-full" : "h-full w-full sm:w-96"} rounded-md border bg-card text-card-foreground shadow-sm`}
				type="auto"
			>
				<div className="p-4">
					<div className="flex items-center justify-between gap-4">
						<h1 className="mb-1 text-lg leading-none font-bold">
							{title}{" "}
							<span className="text-sm font-medium text-muted-foreground">
								({items.length})
							</span>
						</h1>
						<div className="mb-1 flex items-center gap-2">
							{savedPlaceKey && savedPlaceHash && (
								<Button
									aria-label="Scroll to saved client"
									className="text-xs font-medium text-muted-foreground"
									onClick={scrollToSavedItem}
									size="sm"
									type="button"
									variant="ghost"
								>
									<MapIcon className="h-3 w-3" />
									<span className="hidden sm:block">Go to saved</span>
								</Button>
							)}
							{action && <div>{action}</div>}
						</div>
					</div>
					{description && (
						<p className="mb-4 text-xs text-muted-foreground">{description}</p>
					)}
					<div>
						{items.length === 0 && (
							<EmptyState compact title="No clients in this list" />
						)}
						{items.map((item, index) => (
							<div
								className="scroll-mt-12"
								key={item.id}
								ref={isSavedItem(item.id) ? savedClientRef : null}
							>
								<div className="mb-1 flex items-center justify-between gap-2">
									{item.hash ? (
										<Link href={`/clients/${item.hash}`}>
											<div className="text-sm font-medium hover:underline">
												<ClientHoverCard clientHash={item.hash}>
													<Redact>{item.name}</Redact>
												</ClientHoverCard>
											</div>
										</Link>
									) : (
										<div className="text-sm font-medium">
											<Redact>{item.name}</Redact>{" "}
											<span className="text-xs font-normal text-muted-foreground">
												(ID: <Redact>{item.id}</Redact>)
											</span>
										</div>
									)}
								</div>

								{item.suggestions.length > 0 && (
									<div className="mt-2 rounded-md border bg-muted p-2">
										<p className="mb-1 text-[10px] font-bold tracking-wider text-muted-foreground uppercase">
											Suggestions:
										</p>
										<div className="space-y-2">
											{item.suggestions.map((suggestion) => (
												<div
													className="flex items-center justify-between gap-2"
													key={suggestion.id}
												>
													<Link href={`/clients/${suggestion.hash}`}>
														<div className="text-xs hover:underline">
															<ClientHoverCard clientHash={suggestion.hash}>
																<Redact>{suggestion.fullName}</Redact>
															</ClientHoverCard>
															<span className="ml-1 text-muted-foreground">
																(ID: <Redact>{String(suggestion.id)}</Redact>)
															</span>
														</div>
													</Link>
													{onFix ? (
														<Button
															className="h-6 cursor-pointer px-2 text-[10px]"
															disabled={isFixing}
															onClick={() => onFix(item.id, suggestion.id)}
															size="sm"
															variant="outline"
														>
															{fixButtonText}
														</Button>
													) : (
														item.originalData && (
															<MergePreviewDialog
																fakeClient={item.originalData}
																realClient={suggestion}
															>
																<Button
																	className="h-6 cursor-pointer px-2 text-[10px]"
																	size="sm"
																	variant="outline"
																>
																	Merge
																</Button>
															</MergePreviewDialog>
														)
													)}
												</div>
											))}
										</div>
									</div>
								)}

								{isSavedItem(item.id) && (
									<button
										aria-label={`Remove ${item.name} as saved client for ${title}`}
										className="group relative flex w-full cursor-pointer items-center py-2"
										onClick={() => {
											if (savedPlaceKey) {
												deleteSavedPlace({ key: savedPlaceKey });
											}
										}}
										type="button"
									>
										<Separator className="my-2 flex-1 rounded bg-secondary data-[orientation=horizontal]:h-1" />
										<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-secondary px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
											<PinOff className="h-4 w-4" />
										</div>
									</button>
								)}

								{index < items.length - 1 &&
									savedPlaceKey &&
									!isSavedItem(item.id) && (
										<button
											aria-label={`Set ${item.name} as saved client for ${title}`}
											className="group relative flex w-full cursor-pointer items-center py-2"
											onClick={() => {
												updateSavedPlaces({
													key: savedPlaceKey,
													hash: item.id,
													index,
												});
											}}
											type="button"
										>
											<Separator className="flex-1" />
											<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
												<Pin className="h-4 w-4" />
											</div>
										</button>
									)}

								{index < items.length - 1 && !savedPlaceKey && (
									<Separator className="mt-4" />
								)}
							</div>
						))}
					</div>
				</div>
			</ScrollArea>
		</div>
	);
};

export const DuplicateNamesList = ({
	groups,
	fill,
}: {
	groups: RouterOutputs["clients"]["getDuplicateNames"];
	fill?: boolean;
}) => {
	const utils = api.useUtils();

	const { mutate: ignorePair, isPending } =
		api.clients.ignoreDuplicateNamePair.useMutation({
			onSuccess: () => {
				utils.clients.getDuplicateNames.invalidate();
			},
		});

	const totalPairs = groups.reduce((sum, g) => sum + g.pairs.length, 0);

	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96"}>
			<ScrollArea
				className={`${fill ? "h-full w-full" : "h-full w-full sm:w-96"} rounded-md border bg-card text-card-foreground shadow-sm`}
				type="auto"
			>
				<div className="p-4">
					<h1 className="mb-1 text-lg leading-none font-bold">
						{ISSUE_TITLES.duplicateNames}{" "}
						<span className="text-sm font-medium text-muted-foreground">
							({totalPairs} pair{totalPairs !== 1 ? "s" : ""})
						</span>
					</h1>
					<p className="mb-4 text-xs text-muted-foreground">
						Active clients sharing the same first and last name
						(case-insensitive).
					</p>
					<div className="space-y-4">
						{groups.length === 0 && (
							<EmptyState compact title="No duplicate names" />
						)}
						{groups.map((group) => (
							<div className="rounded-md border bg-muted p-3" key={group.name}>
								<div className="mb-2 text-sm font-medium">
									<Redact>{group.name}</Redact>
								</div>
								<div className="space-y-2">
									{group.pairs.map(({ clientA, clientB }, pairIndex) => (
										<div key={`${clientA.id}-${clientB.id}`}>
											{pairIndex > 0 && <Separator className="my-2" />}
											<div className="flex items-start justify-between gap-2">
												<div className="space-y-1">
													<Link href={`/clients/${clientA.hash}`}>
														<div className="text-xs hover:underline">
															<ClientHoverCard clientHash={clientA.hash}>
																<Redact>{clientA.fullName}</Redact>
															</ClientHoverCard>
															<span className="ml-1 text-muted-foreground">
																(DOB:{" "}
																<Redact>{formatShortDate(clientA.dob)}</Redact>)
															</span>
														</div>
													</Link>
													<Link href={`/clients/${clientB.hash}`}>
														<div className="text-xs hover:underline">
															<ClientHoverCard clientHash={clientB.hash}>
																<Redact>{clientB.fullName}</Redact>
															</ClientHoverCard>
															<span className="ml-1 text-muted-foreground">
																(DOB:{" "}
																<Redact>{formatShortDate(clientB.dob)}</Redact>)
															</span>
														</div>
													</Link>
												</div>
												<Button
													className="h-6 cursor-pointer px-2 text-[10px]"
													disabled={isPending}
													onClick={() =>
														ignorePair({
															clientIdA: clientA.id,
															clientIdB: clientB.id,
														})
													}
													size="sm"
													variant="outline"
												>
													<UserX className="mr-1 h-3 w-3" />
													Not Duplicates
												</Button>
											</div>
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			</ScrollArea>
		</div>
	);
};

export const IssueListSkeleton = () => (
	<div className="flex h-96 w-80 animate-pulse">
		<div className="w-full rounded-md border bg-card p-4 shadow-sm">
			<div className="flex items-center justify-between gap-4">
				<div className="mb-4 h-6 w-3/4 rounded bg-muted-foreground/20" />
				<div className="mb-4 h-8 w-12 rounded bg-muted-foreground/20" />
			</div>
			<div className="space-y-4">
				<div className="h-4 w-11/12 rounded bg-muted-foreground/10" />
				<div className="h-4 w-10/12 rounded bg-muted-foreground/10" />
				<div className="h-4 w-9/12 rounded bg-muted-foreground/10" />
				<div className="h-4 w-11/12 rounded bg-muted-foreground/10" />
			</div>
		</div>
	</div>
);

export const DuplicateDriveFoldersList = ({
	duplicates,
	lastFetched,
	fill,
}: {
	duplicates: DuplicateDriveGroup[];
	lastFetched: number;
	fill?: boolean;
}) => {
	const utils = api.useUtils();

	const { mutate: invalidateCacheMutate, isPending } =
		api.google.invalidateDuplicatesCache.useMutation({
			onSuccess: async () => {
				await utils.google.findDuplicates.invalidate();
				await utils.google.findDuplicates.refetch();
			},
		});

	const handleForceRefresh = () => {
		invalidateCacheMutate();
	};

	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96"}>
			<ScrollArea
				className={`${fill ? "h-full w-full" : "h-full w-full sm:w-96"} rounded-md border bg-card text-card-foreground shadow-sm`}
				type="auto"
			>
				<div className="flex flex-col p-4">
					<div className="flex items-center justify-between">
						<h1 className="text-lg leading-none font-bold">
							{ISSUE_TITLES.duplicateDriveFolders}{" "}
							<span className="text-sm font-medium text-muted-foreground">
								({duplicates.length} client{duplicates.length !== 1 ? "s" : ""})
							</span>
						</h1>
						<Button
							aria-label="Force refresh duplicate drive folders"
							className="cursor-pointer"
							disabled={isPending}
							onClick={handleForceRefresh}
							size="icon-sm"
							variant="outline"
						>
							{isPending ? (
								<span className="rotate-180 transform animate-spin">
									<RotateCw />
								</span>
							) : (
								<span>
									<RotateCw />
								</span>
							)}
						</Button>
					</div>
					<div className="mb-2">
						<p className="flex gap-1 text-sm">
							<span>Last updated:</span>
							<span>
								{formatDistanceToNow(new Date(lastFetched), {
									addSuffix: true,
								})}
							</span>
							<span className="text-muted-foreground">
								{formatInBusinessTime(new Date(lastFetched), "MM/dd h:mm a")}
							</span>
						</p>
						<p className="max-w-md text-sm text-muted-foreground">
							Multiple Google Drive folders found for the same client ID.
						</p>
					</div>
					<div className="flex flex-col gap-4">
						{duplicates.length === 0 && (
							<EmptyState compact title="No clients in this list" />
						)}
						{duplicates.map((group) => (
							<div
								className="rounded-md border bg-muted p-3"
								key={group.clientId}
							>
								<div className="mb-2 text-lg font-bold">
									<Link href={`/clients/${group.clientHash}`}>
										<span className="hover:underline">
											<ClientHoverCard clientHash={group.clientHash}>
												<Redact>{group.clientFullName}</Redact>
											</ClientHoverCard>
										</span>
									</Link>
									<span className="ml-2 text-sm font-medium text-muted-foreground">
										[<Redact>{String(group.clientId)}</Redact>]
									</span>
								</div>

								<div className="space-y-2">
									{group.folders.map((folder) => (
										<div key={folder.id}>
											<Link
												href={folder.url ?? "#"}
												rel="noopener noreferrer"
												target="_blank"
											>
												<div className="flex items-baseline gap-1 text-sm hover:underline">
													<span>
														<Redact>{folder.name}</Redact>
													</span>
													{folder.isDbMatch && (
														<span className="text-xs font-semibold text-primary">
															(Canonical Folder)
														</span>
													)}
												</div>
											</Link>
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			</ScrollArea>
		</div>
	);
};

export const ClientsSharingQuestionnaires = ({
	sharedLinksData,
	fill,
}: {
	sharedLinksData: SharedQuestionnaireData[];
	fill?: boolean;
}) => {
	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96"}>
			<ScrollArea
				className={`${fill ? "h-full w-full" : "h-full w-full sm:w-96"} rounded-md border bg-card text-card-foreground shadow-sm`}
				type="auto"
			>
				<div className="p-4">
					<h1 className="mb-1 text-lg leading-none font-bold">
						{ISSUE_TITLES.sharedQuestionnaires}{" "}
						<span className="text-sm font-medium text-muted-foreground">
							({sharedLinksData.length} shared link
							{sharedLinksData.length > 1 ? "s" : ""})
						</span>
					</h1>
					<p className="mb-4 text-xs text-muted-foreground">
						Multiple clients with the same questionnaire link between them.
					</p>
					<div className="space-y-4">
						{sharedLinksData.length === 0 && (
							<EmptyState compact title="No shared questionnaire links" />
						)}
						{sharedLinksData.map(({ link, clients }) => (
							<div className="rounded-md border p-3" key={link}>
								<div className="mb-2 text-sm font-medium text-muted-foreground">
									Link:{" "}
									<Link href={link ?? "#"} target="_blank">
										<Redact>{link}</Redact>
									</Link>
								</div>
								<div className="space-y-2">
									{clients.map(({ client, count }, index) => (
										<div key={client.id}>
											<Link href={`/clients/${client.hash}`}>
												<div className="text-sm hover:underline">
													<ClientHoverCard clientHash={client.hash}>
														<Redact>{client.fullName}</Redact>
													</ClientHoverCard>
													<span className="ml-2 text-xs text-muted-foreground">
														({count} count{count > 1 ? "s" : ""})
													</span>
												</div>
											</Link>
											{index < clients.length - 1 && (
												<Separator className="my-2" />
											)}
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			</ScrollArea>
		</div>
	);
};

export const PartialBatteryList = ({
	issues,
	fill,
}: {
	issues: RouterOutputs["questionnaires"]["getPartialBatteries"];
	fill?: boolean;
}) => {
	const grouped = issues.reduce<
		Map<
			number,
			{
				client: (typeof issues)[number];
				batteries: { daeval: "DA" | "EVAL"; missingTypes: string[] }[];
			}
		>
	>((acc, issue) => {
		const existing = acc.get(issue.id);
		if (existing) {
			existing.batteries.push({
				daeval: issue.daeval,
				missingTypes: issue.missingTypes,
			});
		} else {
			acc.set(issue.id, {
				client: issue,
				batteries: [{ daeval: issue.daeval, missingTypes: issue.missingTypes }],
			});
		}
		return acc;
	}, new Map());

	const clients = [...grouped.values()].map(({ client, batteries }) => {
		const da = batteries.find((b) => b.daeval === "DA");
		const evaluation = batteries.find((b) => b.daeval === "EVAL");

		const lines =
			da && evaluation
				? [
						{
							label: "DA+EVAL",
							missingTypes: [
								...new Set([...da.missingTypes, ...evaluation.missingTypes]),
							],
						},
					]
				: batteries.map((b) => ({
						label: b.daeval,
						missingTypes: b.missingTypes,
					}));

		return { client, lines };
	});

	return (
		<div className={fill ? "flex h-full w-full" : "flex h-96"}>
			<ScrollArea
				className={`${fill ? "h-full w-full" : "h-full w-full sm:w-96"} rounded-md border bg-card text-card-foreground shadow-sm`}
				type="auto"
			>
				<div className="flex flex-col p-4">
					<h1 className="text-lg leading-none font-bold">
						{ISSUE_TITLES.partialBatteries}{" "}
						<span className="text-sm font-medium text-muted-foreground">
							({clients.length} client{clients.length !== 1 ? "s" : ""})
						</span>
					</h1>
					<p className="mb-4 text-xs text-muted-foreground">
						Clients with some but not all needed questionnaires sent.
					</p>
					<div className="flex flex-col gap-4">
						{clients.length === 0 && (
							<EmptyState compact title="No clients in this list" />
						)}
						{clients.map(({ client, lines }) => (
							<div className="rounded-md border bg-muted p-3" key={client.id}>
								<div className="flex flex-wrap items-baseline gap-2">
									<Link href={`/clients/${client.hash}`}>
										<span className="font-bold hover:underline">
											<ClientHoverCard clientHash={client.hash}>
												<Redact>{client.fullName}</Redact>
											</ClientHoverCard>
										</span>
									</Link>
									{client.language && client.language !== "English" && (
										<span className="text-xs text-muted-foreground">
											({client.language})
										</span>
									)}
								</div>
								{(client.hasDocsNotSigned || client.hasPortalNotOpened) && (
									<div className="mt-1 flex flex-wrap gap-1">
										{client.hasDocsNotSigned && (
											<Badge variant="destructive">Docs not signed</Badge>
										)}
										{client.hasPortalNotOpened && (
											<Badge variant="destructive">Portal not opened</Badge>
										)}
									</div>
								)}
								<div className="mt-1 space-y-1">
									{lines.map((line) => (
										<div className="text-sm" key={line.label}>
											<span className="font-medium">{line.label}:</span>{" "}
											<span className="text-muted-foreground">
												missing {line.missingTypes.join(", ")}
											</span>
										</div>
									))}
								</div>
							</div>
						))}
					</div>
				</div>
			</ScrollArea>
		</div>
	);
};

type GuardedIssueProps = {
	permission: PermissionId;
	isLoading: boolean;
	isError: boolean;
	onRetry: () => void;
	title: string;
	children: React.ReactNode;
};

const GuardedIssue = ({
	permission,
	isLoading,
	isError,
	onRetry,
	title,
	children,
}: GuardedIssueProps) => {
	const can = useCheckPermission();

	if (!can(permission)) return null;

	if (isLoading) return <IssueListSkeleton />;

	if (isError) {
		return (
			<ErrorState
				compact
				message={`Could not load ${title}.`}
				onRetry={onRetry}
			/>
		);
	}

	return <>{children}</>;
};

const EmptyListsCard = ({ titles }: { titles: string[] }) => {
	if (titles.length === 0) return null;

	const sortedTitles = titles.toSorted((a, b) => a.localeCompare(b));

	return (
		<Card className="h-96 w-full gap-3 rounded-md border py-4 shadow-sm ring-0 sm:w-96">
			<CardHeader className="px-4">
				<CardTitle className="text-lg leading-none font-bold">
					Empty Lists{" "}
					<span className="text-sm font-medium text-muted-foreground">
						({titles.length})
					</span>
				</CardTitle>
				<CardDescription className="text-xs">
					These lists have no items.
				</CardDescription>
			</CardHeader>
			<CardContent className="px-4">
				<ul className="list-disc space-y-1 pl-5 text-sm marker:text-muted-foreground">
					{sortedTitles.map((title) => (
						<li key={title}>{title}</li>
					))}
				</ul>
			</CardContent>
		</Card>
	);
};

export function IssuesList() {
	const utils = api.useUtils();
	const can = useCheckPermission();

	const {
		data: districtErrors,
		isLoading: isLoadingDistrictErrors,
		isError: isErrorDistrictErrors,
		refetch: refetchDistrictErrors,
	} = api.clients.getDistrictErrors.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:district-issues"),
	});
	const { clientsWithoutDistrict = [], clientsWithPoorAddressLookup = [] } =
		districtErrors ?? {};
	const {
		data: babyNetErrors,
		isLoading: isLoadingBabyNetErrors,
		isError: isErrorBabyNetErrors,
		refetch: refetchBabyNetErrors,
	} = api.clients.getBabyNetErrors.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:babynet-ageout"),
	});

	const {
		data: adultClients,
		isLoading: isLoadingAdultClients,
		isError: isErrorAdultClients,
		refetch: refetchAdultClients,
	} = api.clients.getAdultClients.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:adult-clients"),
	});

	const {
		data: expiringPaNoEval,
		isLoading: isLoadingExpiringPaNoEval,
		isError: isErrorExpiringPaNoEval,
		refetch: refetchExpiringPaNoEval,
	} = api.clients.getExpiringPaNoEval.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:expiring-pa-no-eval"),
	});

	const { mutate: autoUpdateBabyNet } =
		api.clients.autoUpdateBabyNet.useMutation({
			onSuccess: (data) => {
				if (data.count > 0) {
					utils.clients.getBabyNetErrors.invalidate();
				}
			},
		});

	useEffect(() => {
		if (babyNetErrors && babyNetErrors.length > 0) {
			autoUpdateBabyNet();
		}
	}, [babyNetErrors, autoUpdateBabyNet]);

	const {
		data: notInTAErrors,
		isLoading: isLoadingNotInTAErrors,
		isError: isErrorNotInTAErrors,
		refetch: refetchNotInTAErrors,
	} = api.clients.getNotInTAErrors.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:not-in-ta"),
	});
	const {
		data: dropList,
		isLoading: isLoadingDropList,
		isError: isErrorDropList,
		refetch: refetchDropList,
	} = api.clients.getDropList.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:droplist"),
	});
	const {
		data: autismStops,
		isLoading: isLoadingAutismStops,
		isError: isErrorAutismStops,
		refetch: refetchAutismStops,
	} = api.clients.getAutismStops.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:autism-stops"),
	});
	const {
		data: pausedClients,
		isLoading: isLoadingPausedClients,
		isError: isErrorPausedClients,
		refetch: refetchPausedClients,
	} = api.clients.getPaused.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:paused-clients"),
	});
	const {
		data: evaluationInProcess,
		isLoading: isLoadingEvaluationInProcess,
		isError: isErrorEvaluationInProcess,
		refetch: refetchEvaluationInProcess,
	} = api.clients.getEvaluationInProcess.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:evaluation-in-process"),
	});
	const {
		data: notesOnlyClients,
		isLoading: isLoadingNotesOnlyClients,
		isError: isErrorNotesOnlyClients,
		refetch: refetchNotesOnlyClients,
	} = api.clients.getNotesOnlyClients.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("clients:merge"),
	});
	const {
		data: mergeSuggestions,
		isLoading: isLoadingMergeSuggestions,
		isError: isErrorMergeSuggestions,
		refetch: refetchMergeSuggestions,
	} = api.clients.getMergeSuggestions.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("clients:merge"),
	});
	const {
		data: noDriveIds,
		isLoading: isLoadingNoDriveIds,
		isError: isErrorNoDriveIds,
		refetch: refetchNoDriveIds,
	} = api.clients.getNoDriveIdErrors.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:no-drive-ids"),
	});
	const {
		data: duplicateFolderNames,
		isLoading: isLoadingDuplicateFolderNames,
		isError: isErrorDuplicateFolderNames,
		refetch: refetchDuplicateFolderNames,
	} = api.google.findDuplicates.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:duplicate-drive"),
	});
	const {
		data: dd4,
		isLoading: isLoadingDD4,
		isError: isErrorDD4,
		refetch: refetchDD4,
	} = api.clients.getDD4.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:dd4"),
	});
	const {
		data: possiblePrivatePay,
		isLoading: isLoadingPossiblePrivatePay,
		isError: isErrorPossiblePrivatePay,
		refetch: refetchPossiblePrivatePay,
	} = api.clients.getPossiblePrivatePay.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:private-pay"),
	});
	const {
		data: unreviewedRecords,
		isLoading: isLoadingUnreviewedRecords,
		isError: isErrorUnreviewedRecords,
		refetch: refetchUnreviewedRecords,
	} = api.clients.getUnreviewedRecords.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:unreviewed-records"),
	});
	const {
		data: unconfirmedCharterSchool,
		isLoading: isLoadingUnconfirmedCharterSchool,
		isError: isErrorUnconfirmedCharterSchool,
		refetch: refetchUnconfirmedCharterSchool,
	} = api.clients.getUnconfirmedCharterSchool.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:charter-school-confirm"),
	});
	const {
		data: insuranceMismatch,
		isLoading: isLoadingInsuranceMismatch,
		isError: isErrorInsuranceMismatch,
		refetch: refetchInsuranceMismatch,
	} = api.clients.getInsuranceMismatch.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:insurance-mismatch"),
	});
	const {
		data: specialAccommodations,
		isLoading: isLoadingSpecialAccommodations,
		isError: isErrorSpecialAccommodations,
		refetch: refetchSpecialAccommodations,
	} = api.clients.getSpecialAccommodations.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:special-accommodations"),
	});
	const {
		data: ddsRequests,
		isLoading: isLoadingDdsRequests,
		isError: isErrorDdsRequests,
		refetch: refetchDdsRequests,
	} = api.clients.getDdsRequests.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:dds-requests"),
	});
	const {
		data: medicaidNotFound,
		isLoading: isLoadingMedicaidNotFound,
		isError: isErrorMedicaidNotFound,
		refetch: refetchMedicaidNotFound,
	} = api.clients.getMedicaidNotFound.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:insurance-mismatch"),
	});
	const {
		data: medicaidIneligible,
		isLoading: isLoadingMedicaidIneligible,
		isError: isErrorMedicaidIneligible,
		refetch: refetchMedicaidIneligible,
	} = api.clients.getMedicaidIneligible.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:insurance-mismatch"),
	});
	const {
		data: duplicateQLinks,
		isLoading: isLoadingDuplicateQLinks,
		isError: isErrorDuplicateQLinks,
		refetch: refetchDuplicateQLinks,
	} = api.questionnaires.getDuplicateLinks.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:duplicate-questionnaires"),
	});
	const {
		data: justAddedQuestionnaires,
		isLoading: isLoadingJustAdded,
		isError: isErrorJustAdded,
		refetch: refetchJustAdded,
	} = api.questionnaires.getJustAdded.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:just-added"),
	});
	const {
		data: partialBatteries,
		isLoading: isLoadingPartialBatteries,
		isError: isErrorPartialBatteries,
		refetch: refetchPartialBatteries,
	} = api.questionnaires.getPartialBatteries.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:partial-battery"),
	});
	const {
		data: punchlistIssues,
		isLoading: isLoadingPunchlistIssues,
		isError: isErrorPunchlistIssues,
		refetch: refetchPunchlistIssues,
	} = api.google.verifyPunchClients.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled:
			can("issues:clients-not-in-db") ||
			can("issues:punchlist-inactive") ||
			can("issues:punchlist-duplicates"),
	});

	const { mutate: updatePunchId, isPending: isFixingPunchId } =
		api.google.updatePunchId.useMutation({
			onSuccess: () => {
				utils.google.verifyPunchClients.invalidate();
			},
		});

	const punchlistDuplicateIds =
		punchlistIssues?.duplicateIdClients.map(
			(c) =>
				({
					...c,
					fullName: c.fullName ?? c["Client Name"] ?? "Unknown",
					hash: c.hash ?? "",
					additionalInfo: `(ID: ${c["Client ID"]}, found ${
						(c as unknown as { duplicateCount: number }).duplicateCount
					} times)`,
				}) as ClientWithIssueInfo,
		) ?? [];

	const clientsWithDuplicateLinks =
		duplicateQLinks?.duplicatePerClient
			.map((item) => item.client)
			.filter((client): client is Client => client !== undefined)
			.filter(
				(client, index, self) =>
					self.findIndex((c) => c.id === client.id) === index,
			) ?? [];

	const sortedNotesOnlyClients = (notesOnlyClients ?? []).toSorted((a, b) => {
		const aHasSuggestion = mergeSuggestions?.some(
			(s) => s.notesOnlyClient.id === a.id,
		);
		const bHasSuggestion = mergeSuggestions?.some(
			(s) => s.notesOnlyClient.id === b.id,
		);

		if (aHasSuggestion && !bHasSuggestion) return -1;
		if (!aHasSuggestion && bHasSuggestion) return 1;

		return (
			(notesOnlyClients ?? []).indexOf(a) - (notesOnlyClients ?? []).indexOf(b)
		);
	});

	const {
		data: noReferralSource,
		isLoading: isLoadingNoReferralSource,
		isError: isErrorNoReferralSource,
		refetch: refetchNoReferralSource,
	} = api.clients.getNoReferralSource.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:no-referral-source"),
	});
	const {
		data: missingAppointments,
		isLoading: isLoadingMissingAppointments,
		isError: isErrorMissingAppointments,
		refetch: refetchMissingAppointments,
	} = api.clients.getMissingAppointments.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:missing-appointments"),
	});
	const {
		data: duplicateNames,
		isLoading: isLoadingDuplicateNames,
		isError: isErrorDuplicateNames,
		refetch: refetchDuplicateNames,
	} = api.clients.getDuplicateNames.useQuery(undefined, {
		refetchInterval: 60_000,
		enabled: can("issues:duplicate-names"),
	});

	// Lists the user can see that finished loading with no items.
	const counts = useIssueCounts({ refetchInterval: 60_000 });
	const actionItemTitles: string[] = ACTION_ITEM_IDS.map(
		(id) => ISSUE_TITLES[id],
	);
	const actionItemCounts = counts.filter(
		({ title, count }) =>
			actionItemTitles.includes(title) && count !== undefined,
	);
	const emptyActionItems = actionItemCounts
		.filter(({ count }) => count === 0)
		.map(({ title }) => title);
	const emptyLists = counts
		.filter(
			({ title, count }) => count === 0 && !actionItemTitles.includes(title),
		)
		.map(({ title }) => title);

	const { order, setOrder: handleOrderChange } = useIssueListOrder();
	const { actionItems: actionItemIds, issues: issueIds } =
		splitActionItems(order);

	const issueBlocks: Record<IssueListId, React.ReactNode> = {
		dd4: (
			<GuardedIssue
				isError={isErrorDD4}
				isLoading={isLoadingDD4}
				onRetry={refetchDD4}
				permission={ISSUE_LIST_PERMISSIONS.dd4}
				title={ISSUE_TITLES.dd4}
			>
				{dd4 && dd4.length !== 0 && (
					<IssueList
						clients={dd4}
						description="Clients located in Dorchester District 4."
						title={ISSUE_TITLES.dd4}
					/>
				)}
			</GuardedIssue>
		),
		justAddedQuestionnaires: (
			<GuardedIssue
				isError={isErrorJustAdded}
				isLoading={isLoadingJustAdded}
				onRetry={refetchJustAdded}
				permission={ISSUE_LIST_PERMISSIONS.justAddedQuestionnaires}
				title={ISSUE_TITLES.justAddedQuestionnaires}
			>
				{justAddedQuestionnaires && justAddedQuestionnaires.length !== 0 && (
					<IssueList
						clients={justAddedQuestionnaires}
						description="Questionnaires generated but not sent to client."
						title={ISSUE_TITLES.justAddedQuestionnaires}
					/>
				)}
			</GuardedIssue>
		),
		pausedClients: (
			<GuardedIssue
				isError={isErrorPausedClients}
				isLoading={isLoadingPausedClients}
				onRetry={refetchPausedClients}
				permission={ISSUE_LIST_PERMISSIONS.pausedClients}
				title={ISSUE_TITLES.pausedClients}
			>
				{pausedClients && pausedClients.length !== 0 && (
					<IssueList
						clients={pausedClients}
						description="Manually paused clients for review."
						title={ISSUE_TITLES.pausedClients}
					/>
				)}
			</GuardedIssue>
		),
		evaluationInProcess: (
			<GuardedIssue
				isError={isErrorEvaluationInProcess}
				isLoading={isLoadingEvaluationInProcess}
				onRetry={refetchEvaluationInProcess}
				permission={ISSUE_LIST_PERMISSIONS.evaluationInProcess}
				title={ISSUE_TITLES.evaluationInProcess}
			>
				{evaluationInProcess && evaluationInProcess.length !== 0 && (
					<IssueList
						clients={evaluationInProcess}
						description="Clients with an evaluation currently in process."
						title={ISSUE_TITLES.evaluationInProcess}
					/>
				)}
			</GuardedIssue>
		),
		missingAppointments: (
			<GuardedIssue
				isError={isErrorMissingAppointments}
				isLoading={isLoadingMissingAppointments}
				onRetry={refetchMissingAppointments}
				permission={ISSUE_LIST_PERMISSIONS.missingAppointments}
				title={ISSUE_TITLES.missingAppointments}
			>
				{missingAppointments && missingAppointments.length !== 0 && (
					<IssueList
						clients={missingAppointments}
						description="Clients with fewer scheduled appointments than the insurance calculation requires."
						title={ISSUE_TITLES.missingAppointments}
					/>
				)}
			</GuardedIssue>
		),
		autismStops: (
			<GuardedIssue
				isError={isErrorAutismStops}
				isLoading={isLoadingAutismStops}
				onRetry={refetchAutismStops}
				permission={ISSUE_LIST_PERMISSIONS.autismStops}
				title={ISSUE_TITLES.autismStops}
			>
				{autismStops && autismStops.length !== 0 && (
					<IssueList
						clients={autismStops}
						description='"Autism" found in school records, should be discharged.'
						title={ISSUE_TITLES.autismStops}
					/>
				)}
			</GuardedIssue>
		),
		punchlistNotInDb: (
			<GuardedIssue
				isError={isErrorPunchlistIssues}
				isLoading={isLoadingPunchlistIssues}
				onRetry={refetchPunchlistIssues}
				permission={ISSUE_LIST_PERMISSIONS.punchlistNotInDb}
				title={ISSUE_TITLES.punchlistNotInDb}
			>
				{punchlistIssues && punchlistIssues.clientsNotInDb.length !== 0 && (
					<SuggestionIssueList
						actionButtonText="Update Punch ID"
						description="Clients on the punchlist but not in the database, likely incorrect IDs."
						isActioning={isFixingPunchId}
						items={punchlistIssues.clientsNotInDb.map((c) => ({
							id: c["Client ID"] ?? "",
							name: c["Client Name"] ?? "Unknown",
							suggestions: c.suggestions,
						}))}
						onAction={(itemId, suggestedId) =>
							updatePunchId({
								clientId: suggestedId,
								currentId: itemId,
								newId: suggestedId,
							})
						}
						title={ISSUE_TITLES.punchlistNotInDb}
					/>
				)}
			</GuardedIssue>
		),
		punchlistInactive: (
			<GuardedIssue
				isError={isErrorPunchlistIssues}
				isLoading={isLoadingPunchlistIssues}
				onRetry={refetchPunchlistIssues}
				permission={ISSUE_LIST_PERMISSIONS.punchlistInactive}
				title={ISSUE_TITLES.punchlistInactive}
			>
				{punchlistIssues && punchlistIssues.inactiveClients.length !== 0 && (
					<IssueList
						clients={punchlistIssues.inactiveClients}
						description="Inactive clients currently on the punchlist."
						title={ISSUE_TITLES.punchlistInactive}
					/>
				)}
			</GuardedIssue>
		),
		punchlistDuplicateIds: (
			<GuardedIssue
				isError={isErrorPunchlistIssues}
				isLoading={isLoadingPunchlistIssues}
				onRetry={refetchPunchlistIssues}
				permission={ISSUE_LIST_PERMISSIONS.punchlistDuplicateIds}
				title={ISSUE_TITLES.punchlistDuplicateIds}
			>
				{punchlistDuplicateIds.length !== 0 && (
					<IssueList
						clients={punchlistDuplicateIds as ClientWithIssueInfo[]}
						description="Duplicate client IDs found on the punchlist."
						title={ISSUE_TITLES.punchlistDuplicateIds}
					/>
				)}
			</GuardedIssue>
		),
		noReferralSource: (
			<GuardedIssue
				isError={isErrorNoReferralSource}
				isLoading={isLoadingNoReferralSource}
				onRetry={refetchNoReferralSource}
				permission={ISSUE_LIST_PERMISSIONS.noReferralSource}
				title={ISSUE_TITLES.noReferralSource}
			>
				{noReferralSource && noReferralSource.length !== 0 && (
					<IssueList
						clients={noReferralSource}
						description="Active clients with no referral source."
						title={ISSUE_TITLES.noReferralSource}
					/>
				)}
			</GuardedIssue>
		),
		missingDistricts: (
			<GuardedIssue
				isError={isErrorDistrictErrors}
				isLoading={isLoadingDistrictErrors}
				onRetry={refetchDistrictErrors}
				permission={ISSUE_LIST_PERMISSIONS.missingDistricts}
				title={ISSUE_TITLES.missingDistricts}
			>
				{clientsWithoutDistrict && clientsWithoutDistrict.length !== 0 && (
					<IssueList
						clients={clientsWithoutDistrict}
						description="Clients missing a school district."
						title={ISSUE_TITLES.missingDistricts}
					/>
				)}
			</GuardedIssue>
		),
		poorAddressLookup: (
			<GuardedIssue
				isError={isErrorDistrictErrors}
				isLoading={isLoadingDistrictErrors}
				onRetry={refetchDistrictErrors}
				permission={ISSUE_LIST_PERMISSIONS.poorAddressLookup}
				title={ISSUE_TITLES.poorAddressLookup}
			>
				{clientsWithPoorAddressLookup &&
					clientsWithPoorAddressLookup.length !== 0 && (
						<IssueList
							clients={clientsWithPoorAddressLookup}
							description="Address info was only found after cutting, should be double checked."
							title={ISSUE_TITLES.poorAddressLookup}
						/>
					)}
			</GuardedIssue>
		),
		babyNetAgeOut: (
			<GuardedIssue
				isError={isErrorBabyNetErrors}
				isLoading={isLoadingBabyNetErrors}
				onRetry={refetchBabyNetErrors}
				permission={ISSUE_LIST_PERMISSIONS.babyNetAgeOut}
				title={ISSUE_TITLES.babyNetAgeOut}
			>
				{babyNetErrors && babyNetErrors.length !== 0 && (
					<IssueList
						clients={babyNetErrors}
						description="Clients who have aged out of BabyNet eligibility, but still have it listed."
						title={ISSUE_TITLES.babyNetAgeOut}
					/>
				)}
			</GuardedIssue>
		),
		adultClients: (
			<GuardedIssue
				isError={isErrorAdultClients}
				isLoading={isLoadingAdultClients}
				onRetry={refetchAdultClients}
				permission={ISSUE_LIST_PERMISSIONS.adultClients}
				title={ISSUE_TITLES.adultClients}
			>
				{adultClients && adultClients.length !== 0 && (
					<IssueList
						clients={adultClients}
						description="Active clients who are 22 or older, oldest first."
						rowAction={(client) => <ClientAgeLabel client={client} />}
						title={ISSUE_TITLES.adultClients}
					/>
				)}
			</GuardedIssue>
		),
		expiringPaNoEval: (
			<GuardedIssue
				isError={isErrorExpiringPaNoEval}
				isLoading={isLoadingExpiringPaNoEval}
				onRetry={refetchExpiringPaNoEval}
				permission={ISSUE_LIST_PERMISSIONS.expiringPaNoEval}
				title={ISSUE_TITLES.expiringPaNoEval}
			>
				{expiringPaNoEval && expiringPaNoEval.length !== 0 && (
					<IssueList
						clients={expiringPaNoEval}
						description="Active clients whose PA expires within the next 30 days and have no evaluation scheduled, soonest first."
						title={ISSUE_TITLES.expiringPaNoEval}
					/>
				)}
			</GuardedIssue>
		),
		notInTA: (
			<GuardedIssue
				isError={isErrorNotInTAErrors}
				isLoading={isLoadingNotInTAErrors}
				onRetry={refetchNotInTAErrors}
				permission={ISSUE_LIST_PERMISSIONS.notInTA}
				title={ISSUE_TITLES.notInTA}
			>
				{notInTAErrors && notInTAErrors.length !== 0 && (
					<IssueList
						clients={notInTAErrors}
						description="Clients who were not imported from TA and were not added using the Notes Only feature."
						title={ISSUE_TITLES.notInTA}
					/>
				)}
			</GuardedIssue>
		),
		dropList: (
			<GuardedIssue
				isError={isErrorDropList}
				isLoading={isLoadingDropList}
				onRetry={refetchDropList}
				permission={ISSUE_LIST_PERMISSIONS.dropList}
				title={ISSUE_TITLES.dropList}
			>
				{dropList && dropList.length !== 0 && (
					<IssueList
						clients={dropList}
						description="Clients who have been reminded more than 3 times and aren't completing tasks."
						title={ISSUE_TITLES.dropList}
					/>
				)}
			</GuardedIssue>
		),
		notesOnly: (
			<GuardedIssue
				isError={isErrorNotesOnlyClients || isErrorMergeSuggestions}
				isLoading={isLoadingNotesOnlyClients || isLoadingMergeSuggestions}
				onRetry={() => {
					refetchNotesOnlyClients();
					refetchMergeSuggestions();
				}}
				permission={ISSUE_LIST_PERMISSIONS.notesOnly}
				title={ISSUE_TITLES.notesOnly}
			>
				{notesOnlyClients && notesOnlyClients.length !== 0 && (
					<SuggestionIssueList
						action={
							<Link href="/clients/merge">
								<Button className="cursor-pointer" size="sm" variant="outline">
									Merge Menu
								</Button>
							</Link>
						}
						description='Notes Only clients created, should be merged with "Real" client from TA when possible.'
						items={sortedNotesOnlyClients.map((client) => ({
							id: client.id.toString(),
							name: client.fullName,
							hash: client.hash,
							originalData: client,
							suggestions:
								mergeSuggestions?.find(
									(s) => s.notesOnlyClient.id === client.id,
								)?.suggestedRealClients ?? [],
						}))}
						title={ISSUE_TITLES.notesOnly}
					/>
				)}
			</GuardedIssue>
		),
		noDriveIds: (
			<GuardedIssue
				isError={isErrorNoDriveIds}
				isLoading={isLoadingNoDriveIds}
				onRetry={refetchNoDriveIds}
				permission={ISSUE_LIST_PERMISSIONS.noDriveIds}
				title={ISSUE_TITLES.noDriveIds}
			>
				{noDriveIds && noDriveIds.length !== 0 && (
					<IssueList
						clients={noDriveIds}
						description="Clients missing a Google Drive folder ID."
						title={ISSUE_TITLES.noDriveIds}
					/>
				)}
			</GuardedIssue>
		),
		possiblePrivatePay: (
			<GuardedIssue
				isError={isErrorPossiblePrivatePay}
				isLoading={isLoadingPossiblePrivatePay}
				onRetry={refetchPossiblePrivatePay}
				permission={ISSUE_LIST_PERMISSIONS.possiblePrivatePay}
				title={ISSUE_TITLES.possiblePrivatePay}
			>
				{possiblePrivatePay && possiblePrivatePay.length !== 0 && (
					<IssueList
						clients={possiblePrivatePay}
						description="Clients with no eligible evaluators based on insurance and district/zip code."
						showOutreachLog
						title={ISSUE_TITLES.possiblePrivatePay}
					/>
				)}
			</GuardedIssue>
		),
		unreviewedRecords: (
			<GuardedIssue
				isError={isErrorUnreviewedRecords}
				isLoading={isLoadingUnreviewedRecords}
				onRetry={refetchUnreviewedRecords}
				permission={ISSUE_LIST_PERMISSIONS.unreviewedRecords}
				title={ISSUE_TITLES.unreviewedRecords}
			>
				{unreviewedRecords && unreviewedRecords.length !== 0 && (
					<IssueList
						clients={unreviewedRecords}
						description="Records needed and requested more than 3 weekdays ago, but not reviewed."
						title={ISSUE_TITLES.unreviewedRecords}
					/>
				)}
			</GuardedIssue>
		),
		charterSchoolConfirm: (
			<GuardedIssue
				isError={isErrorUnconfirmedCharterSchool}
				isLoading={isLoadingUnconfirmedCharterSchool}
				onRetry={refetchUnconfirmedCharterSchool}
				permission={ISSUE_LIST_PERMISSIONS.charterSchoolConfirm}
				title={ISSUE_TITLES.charterSchoolConfirm}
			>
				{unconfirmedCharterSchool && unconfirmedCharterSchool.length !== 0 && (
					<IssueList
						clients={unconfirmedCharterSchool}
						description="Intake says charter school. Records requests wait until someone confirms it on the Referral tab."
						title={ISSUE_TITLES.charterSchoolConfirm}
					/>
				)}
			</GuardedIssue>
		),
		insuranceMismatch: (
			<GuardedIssue
				isError={isErrorInsuranceMismatch}
				isLoading={isLoadingInsuranceMismatch}
				onRetry={refetchInsuranceMismatch}
				permission={ISSUE_LIST_PERMISSIONS.insuranceMismatch}
				title={ISSUE_TITLES.insuranceMismatch}
			>
				{insuranceMismatch && insuranceMismatch.length !== 0 && (
					<IssueList
						clients={insuranceMismatch}
						description="Medicaid portal organization doesn't match either insurance on file."
						title={ISSUE_TITLES.insuranceMismatch}
					/>
				)}
			</GuardedIssue>
		),
		specialAccommodations: (
			<GuardedIssue
				isError={isErrorSpecialAccommodations}
				isLoading={isLoadingSpecialAccommodations}
				onRetry={refetchSpecialAccommodations}
				permission={ISSUE_LIST_PERMISSIONS.specialAccommodations}
				title={ISSUE_TITLES.specialAccommodations}
			>
				{specialAccommodations && specialAccommodations.length !== 0 && (
					<IssueList
						clients={specialAccommodations}
						description="Non-English BabyNet clients with Medicaid and a new appointment. Approve to email SCDHHS Special Accommodations so an interpreter can be arranged, or deny to skip it."
						rowAction={(client) => (
							<SpecialAccommodationsActions clientId={client.id} />
						)}
						title={ISSUE_TITLES.specialAccommodations}
					/>
				)}
			</GuardedIssue>
		),
		ddsRequests: (
			<GuardedIssue
				isError={isErrorDdsRequests}
				isLoading={isLoadingDdsRequests}
				onRetry={refetchDdsRequests}
				permission={ISSUE_LIST_PERMISSIONS.ddsRequests}
				title={ISSUE_TITLES.ddsRequests}
			>
				{ddsRequests && ddsRequests.length !== 0 && (
					<IssueList
						clients={ddsRequests}
						description={DDS_REQUESTS_DESCRIPTION}
						rowAction={(client) => <DdsRequestActions client={client} />}
						title={ISSUE_TITLES.ddsRequests}
					/>
				)}
			</GuardedIssue>
		),
		medicaidNotFound: (
			<GuardedIssue
				isError={isErrorMedicaidNotFound}
				isLoading={isLoadingMedicaidNotFound}
				onRetry={refetchMedicaidNotFound}
				permission={ISSUE_LIST_PERMISSIONS.medicaidNotFound}
				title={ISSUE_TITLES.medicaidNotFound}
			>
				{medicaidNotFound && medicaidNotFound.length !== 0 && (
					<IssueList
						clients={medicaidNotFound}
						description="The Medicaid portal couldn't find these clients. Check the insurance number on file."
						title={ISSUE_TITLES.medicaidNotFound}
					/>
				)}
			</GuardedIssue>
		),
		medicaidIneligible: (
			<GuardedIssue
				isError={isErrorMedicaidIneligible}
				isLoading={isLoadingMedicaidIneligible}
				onRetry={refetchMedicaidIneligible}
				permission={ISSUE_LIST_PERMISSIONS.medicaidIneligible}
				title={ISSUE_TITLES.medicaidIneligible}
			>
				{medicaidIneligible && medicaidIneligible.length !== 0 && (
					<IssueList
						clients={medicaidIneligible}
						description="The Medicaid portal reports these clients as an ineligible beneficiary. Check the Insurance tab."
						title={ISSUE_TITLES.medicaidIneligible}
					/>
				)}
			</GuardedIssue>
		),
		duplicateDriveFolders: (
			<GuardedIssue
				isError={isErrorDuplicateFolderNames}
				isLoading={isLoadingDuplicateFolderNames}
				onRetry={refetchDuplicateFolderNames}
				permission={ISSUE_LIST_PERMISSIONS.duplicateDriveFolders}
				title={ISSUE_TITLES.duplicateDriveFolders}
			>
				{duplicateFolderNames && duplicateFolderNames.data.length > 0 && (
					<DuplicateDriveFoldersList
						duplicates={duplicateFolderNames.data}
						lastFetched={duplicateFolderNames.lastFetched}
					/>
				)}
			</GuardedIssue>
		),
		duplicateQuestionnaireLinks: (
			<GuardedIssue
				isError={isErrorDuplicateQLinks}
				isLoading={isLoadingDuplicateQLinks}
				onRetry={refetchDuplicateQLinks}
				permission={ISSUE_LIST_PERMISSIONS.duplicateQuestionnaireLinks}
				title={ISSUE_TITLES.duplicateQuestionnaireLinks}
			>
				{duplicateQLinks && clientsWithDuplicateLinks.length > 0 && (
					<IssueList
						clients={clientsWithDuplicateLinks}
						description="Clients who have the same questionnaire link multiple times."
						title={ISSUE_TITLES.duplicateQuestionnaireLinks}
					/>
				)}
			</GuardedIssue>
		),
		sharedQuestionnaires: (
			<GuardedIssue
				isError={isErrorDuplicateQLinks}
				isLoading={isLoadingDuplicateQLinks}
				onRetry={refetchDuplicateQLinks}
				permission={ISSUE_LIST_PERMISSIONS.sharedQuestionnaires}
				title={ISSUE_TITLES.sharedQuestionnaires}
			>
				{duplicateQLinks?.sharedAcrossClients &&
					duplicateQLinks.sharedAcrossClients.length > 0 && (
						<ClientsSharingQuestionnaires
							sharedLinksData={duplicateQLinks.sharedAcrossClients}
						/>
					)}
			</GuardedIssue>
		),
		duplicateNames: (
			<GuardedIssue
				isError={isErrorDuplicateNames}
				isLoading={isLoadingDuplicateNames}
				onRetry={refetchDuplicateNames}
				permission={ISSUE_LIST_PERMISSIONS.duplicateNames}
				title={ISSUE_TITLES.duplicateNames}
			>
				{duplicateNames && duplicateNames.length > 0 && (
					<DuplicateNamesList groups={duplicateNames} />
				)}
			</GuardedIssue>
		),
		partialBatteries: (
			<GuardedIssue
				isError={isErrorPartialBatteries}
				isLoading={isLoadingPartialBatteries}
				onRetry={refetchPartialBatteries}
				permission={ISSUE_LIST_PERMISSIONS.partialBatteries}
				title={ISSUE_TITLES.partialBatteries}
			>
				{partialBatteries && partialBatteries.length > 0 && (
					<PartialBatteryList issues={partialBatteries} />
				)}
			</GuardedIssue>
		),
	};

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center justify-end">
				<IssueListCustomizer onChange={handleOrderChange} order={order} />
			</div>
			{actionItemCounts.length > 0 && (
				<>
					<h2 className="text-xl font-semibold">Action Items</h2>
					<div className="flex flex-wrap justify-center gap-10">
						{actionItemIds.map((id) => (
							<Fragment key={id}>{issueBlocks[id]}</Fragment>
						))}
						<EmptyListsCard titles={emptyActionItems} />
					</div>
					<h2 className="text-xl font-semibold">Issues</h2>
				</>
			)}
			<div className="flex flex-wrap justify-center gap-10">
				{issueIds.map((id) => (
					<Fragment key={id}>{issueBlocks[id]}</Fragment>
				))}
				<EmptyListsCard titles={emptyLists} />
			</div>
		</div>
	);
}
