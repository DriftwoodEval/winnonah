"use client";

import { Redact } from "@components/redaction/Redact";
import { ErrorState } from "@components/shared/ErrorState";
import { ResponsiveDialog } from "@components/shared/ResponsiveDialog";
import { Alert, AlertDescription, AlertTitle } from "@ui/alert";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@ui/card";
import { Checkbox } from "@ui/checkbox";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { RadioGroup, RadioGroupItem } from "@ui/radio-group";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { Textarea } from "@ui/textarea";
import {
	AlertCircle,
	Armchair,
	ArrowUpCircle,
	Check,
	Copy,
	FileText,
	InfoIcon,
	Loader2,
	LockIcon,
	Pencil,
	PhoneCall,
	Send,
	Square,
} from "lucide-react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { usePausedClientWarning } from "~/hooks/use-paused-client-warning";
import { ALLOWED_ASD_ADHD_VALUES, POLL_INTERVAL_MS } from "~/lib/constants";
import type { Client } from "~/lib/models";
import { REFERRAL_FIELD_LABELS } from "~/lib/referral-history";
import {
	getReferralAgeFlags,
	isReferralFieldVisible,
} from "~/lib/referral-visibility";
import {
	formatInBusinessTime,
	isBabyNetInsurance,
	isNotesOnlyClientId,
} from "~/lib/utils";
import { api } from "~/trpc/react";
import { ReferralHistoryButton } from "./ReferralHistory";

interface ReferralTabProps {
	client: Client;
	readOnly?: boolean;
}

const TA_MESSAGE =
	"Welcome to Driftwood! Thank you for setting up access to our patient portal. If you haven't already, make sure to complete all the documents and forms. Additionally, in the coming days you should receive another message here with links to questionnaires. Please complete each questionnaire completely so that we can move forward in scheduling an appointment. Failure to complete any of these steps will prevent you from moving forward.\n\nAdditionally, please review this information to better understand our process: https://driftwoodeval.com/eval-process";

const COMMON_LANGUAGES = ["English", "Spanish", "Portuguese"];

type PostPunchEdit = NonNullable<
	NonNullable<Client["referralData"]>["postPunchEdits"]
>[number];

const valueToString = (value: unknown): string | null =>
	value === null || value === undefined || value === "" ? null : String(value);

function PostPunchBadge({ edit }: { edit?: PostPunchEdit }) {
	if (!edit) {
		return null;
	}
	const when = formatInBusinessTime(edit.editedAt, "MMM d, yyyy h:mm a");
	const who = edit.editedBy ?? "unknown";
	return (
		<Badge
			className="ml-2 border-warning text-warning"
			title={`Was "${edit.previousValue ?? "(empty)"}" before push. Changed by ${who} on ${when}.`}
			variant="outline"
		>
			<Pencil className="mr-1 h-3 w-3" />
			Edited after push
		</Badge>
	);
}

export function ReferralTab({ client, readOnly }: ReferralTabProps) {
	const { data: session } = useSession();
	const can = useCheckPermission();
	const utils = api.useUtils();

	const isBabyNet = isBabyNetInsurance(client);
	const canBabyNetLimited =
		can("clients:referral:babynet-limited") && isBabyNet;

	const [notes, setNotes] = useState<string>(client.referralData?.notes ?? "");
	const [language, setLanguage] = useState<string>(
		client.language ?? "English",
	);

	const [schoolExplanation, setSchoolExplanation] = useState<string>(
		client.referralData?.schoolExplanation ?? "",
	);
	const [otherNotes, setOtherNotes] = useState<string>(
		client.referralData?.otherNotes ?? "",
	);
	const [locationPreference, setLocationPreference] = useState<string>(
		client.referralData?.locationPreference ?? "",
	);
	const [followedByBabyNet, setFollowedByBabyNet] = useState<
		"yes" | "no" | null
	>(client.referralData?.followedByBabyNet ?? null);
	const [walking, setWalking] = useState<"yes" | "no" | null>(
		client.referralData?.walking ?? null,
	);
	const [charterSchool, setCharterSchool] = useState<"yes" | "no" | null>(
		client.referralData?.charterSchool ?? null,
	);
	const [evaluatedByAgency, setEvaluatedByAgency] = useState<
		"yes" | "no" | null
	>(client.referralData?.evaluatedByAgency ?? null);
	const [evaluatedByAgencyNotes, setEvaluatedByAgencyNotes] = useState<string>(
		client.referralData?.evaluatedByAgencyNotes ?? "",
	);
	const [logAttemptOpen, setLogAttemptOpen] = useState(false);
	const [attemptNotes, setAttemptNotes] = useState("");

	// Each field re-syncs only when its own saved value changes. A refetch that
	// returns a new referralData object with the same values must not wipe text
	// the user is still typing.
	const rd = client.referralData;
	useEffect(() => setNotes(rd?.notes ?? ""), [rd?.notes]);
	useEffect(() => setLanguage(client.language ?? "English"), [client.language]);
	useEffect(
		() => setSchoolExplanation(rd?.schoolExplanation ?? ""),
		[rd?.schoolExplanation],
	);
	useEffect(() => setOtherNotes(rd?.otherNotes ?? ""), [rd?.otherNotes]);
	useEffect(
		() => setLocationPreference(rd?.locationPreference ?? ""),
		[rd?.locationPreference],
	);
	useEffect(
		() => setFollowedByBabyNet(rd?.followedByBabyNet ?? null),
		[rd?.followedByBabyNet],
	);
	useEffect(() => setWalking(rd?.walking ?? null), [rd?.walking]);
	useEffect(
		() => setCharterSchool(rd?.charterSchool ?? null),
		[rd?.charterSchool],
	);
	useEffect(
		() => setEvaluatedByAgency(rd?.evaluatedByAgency ?? null),
		[rd?.evaluatedByAgency],
	);
	useEffect(
		() => setEvaluatedByAgencyNotes(rd?.evaluatedByAgencyNotes ?? ""),
		[rd?.evaluatedByAgencyNotes],
	);

	// Latest referralData including saves still in flight. Back-to-back saves
	// (notes blur, then Mark for Review) build on this instead of the stale
	// client prop, so the second save can't overwrite the first.
	const pendingReferralData = useRef(client.referralData);
	useEffect(() => {
		pendingReferralData.current = client.referralData;
	}, [client.referralData]);

	const updateClientMutation = api.clients.update.useMutation({
		onSuccess: () => {
			utils.clients.getOne.invalidate({ column: "hash", value: client.hash });
		},
		onError: (error) => {
			pendingReferralData.current = client.referralData;
			toast.error("Failed to update referral info", {
				description: error.message,
			});
		},
	});

	const claimOutreachMutation = api.clients.claimOutreach.useMutation({
		onSuccess: () => {
			utils.clients.getOne.invalidate({ column: "hash", value: client.hash });
		},
		onError: (error) => {
			toast.error("Failed to update claim", { description: error.message });
		},
	});

	const logOutreachAttemptMutation = api.clients.logOutreachAttempt.useMutation(
		{
			onSuccess: () => {
				utils.clients.getOne.invalidate({ column: "hash", value: client.hash });
				toast.success("Outreach attempt logged");
				setAttemptNotes("");
				setLogAttemptOpen(false);
			},
			onError: (error) => {
				toast.error("Failed to log outreach attempt", {
					description: error.message,
				});
			},
		},
	);

	const appendOutreachToNotesMutation =
		api.clients.appendOutreachToNotes.useMutation({
			onSuccess: ({ added }) => {
				toast.success(
					added ? "Added to notes" : "Notes already include these attempts",
				);
				void utils.notes.getNoteByClientId.invalidate(client.id);
			},
			onError: (error) => {
				toast.error("Failed to add to notes", { description: error.message });
			},
		});

	const warnIfPaused = usePausedClientWarning(client.id);

	const pushToPunchMutation = api.google.pushToPunch.useMutation({
		onSuccess: () => {
			toast.success("Pushed to punch list");
			warnIfPaused("Adding the client to the punch list");
			void utils.google.getClientFromPunch.invalidate(client.id.toString());
			void utils.google.getDashboardData.invalidate();
			void utils.notes.getNoteByClientId.invalidate(client.id);
		},
		onError: (error) => {
			toast.error("Failed to push to punch list", {
				description: error.message,
			});
		},
	});

	const { data: punchClient, isLoading: isLoadingPunchClient } =
		api.google.getClientFromPunch.useQuery(client.id.toString(), {
			refetchInterval: POLL_INTERVAL_MS,
			enabled: !!client.id,
		});

	const isNeedsReview = client.referralData?.needsReachOut === "review";

	const {
		data: pushPreview,
		isLoading: isLoadingPreview,
		refetch: refetchPreview,
	} = api.google.getPushPreview.useQuery(client.id, {
		refetchInterval: POLL_INTERVAL_MS,
		enabled:
			!!client.id &&
			isNeedsReview &&
			(can("clients:referral:pushtopunch") || canBabyNetLimited),
	});

	const isOnPunch = !!punchClient;
	// Workflow controls (mark for review, push, outreach) stay locked once the
	// client is on the punchlist. The referral data fields themselves stay
	// editable so downstream programs always read the true, current values;
	// each post-push change is recorded in referralData.postPunchEdits.
	const isReadOnly = readOnly || isOnPunch;
	const fieldsDisabled = !!readOnly;

	const postPunchEdits = client.referralData?.postPunchEdits ?? [];
	const latestEditByField = new Map<string, PostPunchEdit>();
	for (const edit of postPunchEdits) {
		latestEditByField.set(edit.field, edit);
	}

	// Appends a record for each field that actually changed, when the client is
	// on the punchlist. Returns the array to store on referralData.postPunchEdits
	// (unchanged when not on the punchlist).
	const buildPostPunchEdits = (
		changes: {
			field: string;
			previous: string | null;
			next: string | null;
		}[],
	): PostPunchEdit[] | undefined => {
		if (!isOnPunch) {
			return client.referralData?.postPunchEdits;
		}
		const editedAt = new Date().toISOString();
		const editedBy = session?.user?.name ?? undefined;
		const additions: PostPunchEdit[] = changes
			.filter((change) => (change.previous ?? "") !== (change.next ?? ""))
			.map((change) => ({
				field: change.field,
				label: REFERRAL_FIELD_LABELS[change.field] ?? change.field,
				previousValue: change.previous,
				newValue: change.next,
				editedAt,
				editedBy,
			}));
		if (additions.length === 0) {
			return client.referralData?.postPunchEdits;
		}
		return [...postPunchEdits, ...additions];
	};

	const handleAsdAdhdChange = (value: string) => {
		const next =
			value === "none"
				? null
				: (value as (typeof ALLOWED_ASD_ADHD_VALUES)[number]);
		updateClientMutation.mutate({
			clientId: client.id,
			asdAdhd: next,
			...(isOnPunch
				? {
						referralData: {
							...client.referralData,
							postPunchEdits: buildPostPunchEdits([
								{
									field: "asdAdhd",
									previous: valueToString(client.asdAdhd),
									next: valueToString(next),
								},
							]),
						},
					}
				: {}),
		});
	};

	const handleLanguageChange = (value: string) => {
		updateClientMutation.mutate({
			clientId: client.id,
			language: value,
			...(isOnPunch
				? {
						referralData: {
							...client.referralData,
							postPunchEdits: buildPostPunchEdits([
								{
									field: "language",
									previous: valueToString(client.language),
									next: valueToString(value),
								},
							]),
						},
					}
				: {}),
		});
	};

	const handleReferralDataChange = (updates: {
		notes?: string;
		schoolExplanation?: string;
		charterSchool?: "yes" | "no" | null;
		charterSchoolConfirmed?: boolean;
		evaluatedByAgency?: "yes" | "no" | null;
		evaluatedByAgencyNotes?: string;
		otherNotes?: string;
		locationPreference?: string;
		needsReachOut?: "reach_out" | "review" | null;
		followedByBabyNet?: "yes" | "no" | null;
		walking?: "yes" | "no" | null;
	}) => {
		const trackedChanges = Object.keys(updates)
			.filter((key) => key in REFERRAL_FIELD_LABELS)
			.map((key) => ({
				field: key,
				previous: valueToString(
					(client.referralData as Record<string, unknown> | undefined)?.[key],
				),
				next: valueToString((updates as Record<string, unknown>)[key]),
			}));

		const newReferralData = {
			...pendingReferralData.current,
			...updates,
			postPunchEdits: buildPostPunchEdits(trackedChanges),
		};
		pendingReferralData.current = newReferralData;

		updateClientMutation.mutate({
			clientId: client.id,
			referralData: newReferralData,
		});
	};

	const sendMessageMutation = api.quo.sendMessage.useMutation({
		onSuccess: (_data, variables) => {
			toast.success("Text message sent");
			void utils.quo.getContactTimeline.invalidate({
				phoneNumber: variables.phoneNumber,
			});
		},
		onError: (error) => {
			toast.error("Failed to send text message", {
				description: error.message,
			});
		},
	});

	const handleSendBabyNetText = () => {
		if (!client.phoneNumber) {
			toast.error("Client has no phone number");
			return;
		}

		sendMessageMutation.mutate({
			phoneNumber: client.phoneNumber,
			message:
				"Here is the link to send to your Early Interventionist. https://www.driftwoodeval.com/babynet\nThank you!",
		});
	};

	const userName = session?.user?.name?.split(" ")[0] ?? "(Your Name)";
	const asdAdhdValue = client.asdAdhd ?? "(Diagnosis)";
	const isAdhd = client.asdAdhd === "ADHD";
	const isSpanish = client.language === "Spanish";

	const ageFlags = getReferralAgeFlags(client.dob);
	const { isUnder3, isBetween2And3, showSchoolQuestion } = ageFlags;
	const referralAnswers = {
		...client.referralData,
		charterSchool,
		evaluatedByAgency,
	};
	const displayName = client.preferredName ?? client.firstName;

	const isNeedsReachOut = client.referralData?.needsReachOut === "reach_out";

	const isCommonLanguage = COMMON_LANGUAGES.includes(language);

	const outreachAttempts = client.referralData?.outreachAttempts ?? [];
	const attemptCount = outreachAttempts.length;
	const isOutreachExhausted = attemptCount >= 3;
	const canLogAttempt =
		isNeedsReachOut &&
		!isNeedsReview &&
		!isOutreachExhausted &&
		(can("clients:referral:fillout") || canBabyNetLimited);

	return (
		<div className="flex w-full flex-col gap-4">
			{isBabyNet && (
				<Alert variant="destructive">
					<AlertCircle className="h-4 w-4" />
					<AlertTitle>REFERRAL TAB SHOULD NOT BE USED</AlertTitle>
					<AlertDescription>
						REFERRAL TAB SHOULD NOT BE USED BASED ON BABYNET STATUS
					</AlertDescription>
				</Alert>
			)}

			{punchClient && (
				<Alert>
					<LockIcon className="h-4 w-4" />
					<AlertTitle>On the punchlist</AlertTitle>
					<AlertDescription>
						This client is on the punchlist. The referral fields stay editable
						so downstream programs read the current values, but every change
						made from here on is flagged as an "Edited after push" change and
						must be reconciled with the punchlist manually. Outreach and review
						controls are locked.
					</AlertDescription>
				</Alert>
			)}

			<Card className="w-full">
				<CardHeader className="flex flex-row items-center justify-between space-y-0">
					<CardTitle>Referral Information</CardTitle>
					<div className="flex items-center gap-4">
						<ReferralHistoryButton clientId={client.id} />
						{(isNeedsReachOut || isNeedsReview) &&
							client.referralData?.outreachClaimedBy && (
								<span className="text-sm text-muted-foreground">
									Claimed by{" "}
									{client.referralData.outreachClaimedBy.split(" ")[0]}
								</span>
							)}
						{isNeedsReachOut && can("clients:referral:claim") && (
							<Button
								disabled={claimOutreachMutation.isPending}
								onClick={() =>
									claimOutreachMutation.mutate({ clientId: client.id })
								}
								size="sm"
								variant={
									client.referralData?.outreachClaimedBy === session?.user?.name
										? "secondary"
										: "outline"
								}
							>
								{claimOutreachMutation.isPending ? (
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
								) : null}
								{client.referralData?.outreachClaimedBy === session?.user?.name
									? "Unclaim"
									: "Claim"}
							</Button>
						)}
						{(isNeedsReachOut || isNeedsReview) && (
							<Button
								disabled={isReadOnly || !canLogAttempt}
								onClick={() => setLogAttemptOpen(true)}
								size="sm"
								variant="outline"
							>
								<PhoneCall className="mr-2 h-4 w-4" />
								Log Attempt ({attemptCount}/3)
							</Button>
						)}
						<div className="flex items-center space-x-2">
							<Checkbox
								checked={isNeedsReachOut || isNeedsReview}
								disabled={
									isReadOnly ||
									updateClientMutation.isPending ||
									isNeedsReview ||
									!(can("clients:referral:infobox") || canBabyNetLimited)
								}
								id="needsReachOutReferral"
								onCheckedChange={(checked) =>
									handleReferralDataChange({
										needsReachOut: checked === true ? "reach_out" : null,
									})
								}
							/>
							<Label className="font-medium" htmlFor="needsReachOutReferral">
								Needs Outreach
							</Label>
						</div>
					</div>
				</CardHeader>
				<CardContent className="space-y-4">
					{(isNeedsReachOut || isNeedsReview) &&
						outreachAttempts.length > 0 && (
							<div className="space-y-2 rounded-lg bg-muted p-4 text-sm">
								{isOutreachExhausted && (
									<p className="font-semibold text-destructive">
										Outreach exhausted &mdash; added to the Drop List for review
									</p>
								)}
								<Label className="font-semibold">Outreach Attempts</Label>
								<ul className="space-y-1">
									{outreachAttempts.map((attempt) => (
										<li
											className="text-muted-foreground"
											key={attempt.attemptedAt}
										>
											{formatInBusinessTime(
												attempt.attemptedAt,
												"MMM d, yyyy h:mm a",
											)}
											{attempt.attemptedBy ? ` – ${attempt.attemptedBy}` : ""}
											{attempt.notes ? `: ${attempt.notes}` : ""}
										</li>
									))}
								</ul>
								<Button
									disabled={appendOutreachToNotesMutation.isPending}
									onClick={() =>
										appendOutreachToNotesMutation.mutate({
											clientId: client.id,
										})
									}
									size="sm"
									variant="outline"
								>
									{appendOutreachToNotesMutation.isPending ? (
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									) : (
										<FileText className="mr-2 h-4 w-4" />
									)}
									Copy to Main Notes
								</Button>
							</div>
						)}
					<div className="space-y-2">
						<Label className="font-semibold" htmlFor="referralNotes">
							Notes
							<PostPunchBadge edit={latestEditByField.get("notes")} />
						</Label>
						<Textarea
							disabled={
								fieldsDisabled ||
								updateClientMutation.isPending ||
								!can("clients:referral:infobox")
							}
							id="referralNotes"
							onBlur={() => {
								if (notes !== (client.referralData?.notes ?? "")) {
									handleReferralDataChange({ notes });
								}
							}}
							onChange={(e) => setNotes(e.target.value)}
							placeholder="Add referral notes here..."
							value={notes}
						/>
					</div>

					<div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
						<div className="space-y-2">
							<Label htmlFor="asdAdhd">
								This is for
								<PostPunchBadge edit={latestEditByField.get("asdAdhd")} />
							</Label>
							<Select
								disabled={
									fieldsDisabled ||
									updateClientMutation.isPending ||
									!(can("clients:asdadhd") || canBabyNetLimited)
								}
								onValueChange={handleAsdAdhdChange}
								value={client.asdAdhd ?? ""}
							>
								<SelectTrigger id="asdAdhd">
									<SelectValue placeholder="Select status" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="none">—</SelectItem>
									{ALLOWED_ASD_ADHD_VALUES.map((value) => (
										<SelectItem key={value} value={value}>
											{value}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>

						<div className="space-y-2">
							<Label>
								Language
								<PostPunchBadge edit={latestEditByField.get("language")} />
							</Label>
							<div className="flex flex-wrap items-center gap-2">
								<Select
									disabled={fieldsDisabled || !can("clients:language")}
									onValueChange={(val) => {
										if (val !== "Other") {
											setLanguage(val);
											handleLanguageChange(val);
										} else if (isCommonLanguage) {
											// Switching from a preset to custom, clear it for new input
											setLanguage("");
										}
									}}
									value={isCommonLanguage ? language : "Other"}
								>
									<SelectTrigger className="w-40">
										<SelectValue placeholder="Select language" />
									</SelectTrigger>
									<SelectContent>
										{COMMON_LANGUAGES.map((lang) => (
											<SelectItem key={lang} value={lang}>
												{lang}
											</SelectItem>
										))}
										<SelectItem value="Other">Other</SelectItem>
									</SelectContent>
								</Select>
								{!isCommonLanguage && (
									<Input
										className="h-9 w-40"
										disabled={fieldsDisabled || !can("clients:language")}
										onBlur={() => handleLanguageChange(language)}
										onChange={(e) => setLanguage(e.target.value)}
										placeholder="Specify..."
										value={language}
									/>
								)}
							</div>
						</div>

						{!isNotesOnlyClientId(client.id) && (
							<div className="space-y-2">
								<Label>Insurance</Label>
								<div className="py-2 text-sm font-medium">
									{client.primaryInsurance
										? `${client.primaryInsurance}${client.secondaryInsurance && client.secondaryInsurance.length > 0 ? ` | ${client.secondaryInsurance.join(", ")}` : ""}`
										: "No insurance information"}
								</div>
							</div>
						)}
					</div>
				</CardContent>
			</Card>

			{!isNotesOnlyClientId(client.id) && (
				<Card className="w-full">
					<CardHeader>
						<CardTitle>Intake Script</CardTitle>
						<CardDescription>
							Call the client or the client's parent/guardian and follow the
							script below. Fill in information into the form fields.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-6">
						<div className="flex flex-col gap-4">
							<div className="flex flex-col gap-2 rounded-lg bg-muted p-4 text-sm">
								{isSpanish ? (
									<p>
										Le habla Barbara, de Driftwood Evaluation Center. Hemos
										recibido su remisión y queríamos hacerle algunas preguntas
										para iniciar nuestro proceso.
									</p>
								) : (
									<p>
										This is {userName} from Driftwood Evaluation Center. We
										received your referral and wanted to ask you some questions
										to get started on our process.
									</p>
								)}

								{isSpanish ? (
									<p>
										Solo quiero confirmar si usted y/o el pediatra tienen
										inquietudes sobre la posibilidad de{" "}
										{asdAdhdValue
											.replace("ASD", "Autismo")
											.replace("LD", "discapacidades de aprendizaje")}
										.
									</p>
								) : (
									<p>
										I just want to confirm you and/or your pediatrician have
										concerns about potential{" "}
										{asdAdhdValue
											.replace("ASD", "autism")
											.replace("LD", "learning disability")}
										.
									</p>
								)}
							</div>

							{isUnder3 && (
								<div className="space-y-4">
									<div className="rounded-lg bg-muted p-4 text-sm">
										{isSpanish ? (
											<p>¿El Niño es seguido por BabyNet?</p>
										) : (
											<p>Is the child being followed by BabyNet?</p>
										)}
									</div>
									<div className="space-y-3 px-4">
										<Label className="font-semibold">
											BabyNet?
											<PostPunchBadge
												edit={latestEditByField.get("followedByBabyNet")}
											/>
										</Label>
										<RadioGroup
											className="flex flex-wrap gap-4"
											disabled={
												fieldsDisabled ||
												updateClientMutation.isPending ||
												!can("clients:referral:fillout")
											}
											onValueChange={(value) => {
												const val = value as "yes" | "no";
												setFollowedByBabyNet(val);
												handleReferralDataChange({
													followedByBabyNet: val,
												});
											}}
											value={followedByBabyNet ?? undefined}
										>
											<div className="flex items-center space-x-2">
												<RadioGroupItem id="bn-yes" value="yes" />
												<Label className="font-normal" htmlFor="bn-yes">
													Yes
												</Label>
											</div>
											<div className="flex items-center space-x-2">
												<RadioGroupItem id="bn-no" value="no" />
												<Label className="font-normal" htmlFor="bn-no">
													No
												</Label>
											</div>
										</RadioGroup>
									</div>

									{followedByBabyNet === "yes" && (
										<div className="flex items-center justify-between rounded-lg bg-muted p-4 text-sm">
											{isSpanish ? (
												<p>
													Le estoy enviando un mensaje de texto, por favor
													envíelo a su especialista en intervención temprana.
												</p>
											) : (
												<p>
													I'm sending you a text, please forward it to your
													early interventionist.
												</p>
											)}
											<Button
												className="cursor-pointer"
												disabled={isReadOnly || sendMessageMutation.isPending}
												onClick={handleSendBabyNetText}
												size="sm"
											>
												{sendMessageMutation.isPending ? (
													<Loader2 className="mr-2 h-4 w-4 animate-spin" />
												) : (
													<Send className="mr-2 h-4 w-4" />
												)}
												Text Link
											</Button>
										</div>
									)}
								</div>
							)}

							{isBetween2And3 && (
								<div className="space-y-4">
									<div className="rounded-lg bg-muted p-4 text-sm">
										{isSpanish ? (
											<p>
												Los niños alcanzan los hitos del desarrollo en
												diferentes momentos. ¿<Redact>{displayName}</Redact>{" "}
												está caminando?
											</p>
										) : (
											<p>
												Children hit developmental milestones at different
												times. Is <Redact>{displayName}</Redact> walking?
											</p>
										)}
									</div>
									<div className="space-y-3 px-4">
										<Label className="font-semibold">
											Walking?
											<PostPunchBadge edit={latestEditByField.get("walking")} />
										</Label>
										<RadioGroup
											className="flex flex-wrap gap-4"
											disabled={
												fieldsDisabled ||
												updateClientMutation.isPending ||
												!can("clients:referral:fillout")
											}
											onValueChange={(value) => {
												const val = value as "yes" | "no";
												setWalking(val);
												handleReferralDataChange({ walking: val });
											}}
											value={walking ?? undefined}
										>
											<div className="flex items-center space-x-2">
												<RadioGroupItem id="walking-yes" value="yes" />
												<Label className="font-normal" htmlFor="walking-yes">
													Yes
												</Label>
											</div>
											<div className="flex items-center space-x-2">
												<RadioGroupItem id="walking-no" value="no" />
												<Label className="font-normal" htmlFor="walking-no">
													No
												</Label>
											</div>
										</RadioGroup>
									</div>
								</div>
							)}

							{showSchoolQuestion && (
								<div className="space-y-4">
									<div className="rounded-lg bg-muted p-4 text-sm">
										{isSpanish ? (
											<p>
												¿Asiste el niño a una escuela chárter? En caso
												afirmativo, ¿a qué escuela?
											</p>
										) : (
											<p>
												Does the child go to charter school? If so, which
												school?
											</p>
										)}
									</div>
									<div className="space-y-4">
										<div className="space-y-3 px-4">
											<Label className="font-semibold">
												Charter School?
												<PostPunchBadge
													edit={latestEditByField.get("charterSchool")}
												/>
											</Label>
											<RadioGroup
												className="flex flex-wrap gap-4"
												disabled={
													fieldsDisabled ||
													updateClientMutation.isPending ||
													!can("clients:referral:fillout")
												}
												onValueChange={(value) => {
													const val = value as "yes" | "no";
													setCharterSchool(val);
													handleReferralDataChange({
														charterSchool: val,
														charterSchoolConfirmed: false,
													});
												}}
												value={charterSchool ?? undefined}
											>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="ps-yes" value="yes" />
													<Label className="font-normal" htmlFor="ps-yes">
														Yes
													</Label>
												</div>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="ps-no" value="no" />
													<Label className="font-normal" htmlFor="ps-no">
														No
													</Label>
												</div>
											</RadioGroup>
											{isReferralFieldVisible(
												"schoolExplanation",
												referralAnswers,
												ageFlags,
											) && (
												<div className="space-y-2">
													<Label
														className="font-semibold"
														htmlFor="schoolExplanation"
													>
														Which school?
														<PostPunchBadge
															edit={latestEditByField.get("schoolExplanation")}
														/>
													</Label>
													<Textarea
														disabled={
															fieldsDisabled ||
															updateClientMutation.isPending ||
															!can("clients:referral:fillout")
														}
														id="schoolExplanation"
														onBlur={() => {
															if (
																schoolExplanation !==
																(client.referralData?.schoolExplanation ?? "")
															) {
																handleReferralDataChange({ schoolExplanation });
															}
														}}
														onChange={(e) =>
															setSchoolExplanation(e.target.value)
														}
														placeholder="..."
														value={schoolExplanation}
													/>
													{client.referralData?.charterSchoolConfirmed ? (
														<p className="text-sm text-muted-foreground">
															Confirmed as a charter school.
														</p>
													) : can("clients:referral:confirmcharterschool") ? (
														<Button
															disabled={updateClientMutation.isPending}
															onClick={() =>
																handleReferralDataChange({
																	charterSchoolConfirmed: true,
																})
															}
															type="button"
														>
															Confirm Charter School
														</Button>
													) : (
														<p className="text-sm text-muted-foreground">
															Records requests wait until this is confirmed as a
															charter school.
														</p>
													)}
												</div>
											)}
										</div>
										<div className="space-y-3 px-4">
											<Label className="font-semibold">
												Has your child been evaluated or are they awaiting an
												evaluation by the school district, MUSC, Prisma, or
												OIDD? If yes, where, when?
												<PostPunchBadge
													edit={latestEditByField.get("evaluatedByAgency")}
												/>
											</Label>
											<RadioGroup
												className="flex flex-wrap gap-4"
												disabled={
													fieldsDisabled ||
													updateClientMutation.isPending ||
													!can("clients:referral:fillout")
												}
												onValueChange={(value) => {
													const val = value as "yes" | "no";
													setEvaluatedByAgency(val);
													handleReferralDataChange({ evaluatedByAgency: val });
												}}
												value={evaluatedByAgency ?? undefined}
											>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="eba-yes" value="yes" />
													<Label className="font-normal" htmlFor="eba-yes">
														Yes
													</Label>
												</div>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="eba-no" value="no" />
													<Label className="font-normal" htmlFor="eba-no">
														No
													</Label>
												</div>
											</RadioGroup>
											{isReferralFieldVisible(
												"evaluatedByAgencyNotes",
												referralAnswers,
												ageFlags,
											) && (
												<div className="space-y-2">
													<Label
														className="font-normal"
														htmlFor="evaluatedByAgencyNotes"
													>
														Notes
														<PostPunchBadge
															edit={latestEditByField.get(
																"evaluatedByAgencyNotes",
															)}
														/>
													</Label>
													<Textarea
														disabled={
															fieldsDisabled ||
															updateClientMutation.isPending ||
															!can("clients:referral:fillout")
														}
														id="evaluatedByAgencyNotes"
														onBlur={() => {
															if (
																evaluatedByAgencyNotes !==
																(client.referralData?.evaluatedByAgencyNotes ??
																	"")
															) {
																handleReferralDataChange({
																	evaluatedByAgencyNotes,
																});
															}
														}}
														onChange={(e) =>
															setEvaluatedByAgencyNotes(e.target.value)
														}
														placeholder="..."
														value={evaluatedByAgencyNotes}
													/>
												</div>
											)}
										</div>
									</div>
								</div>
							)}
						</div>

						{!isSpanish ? (
							<>
								<div className="flex flex-col gap-2 rounded-lg bg-muted p-4 text-sm">
									<p>
										We would like to set you up in our{" "}
										{client.taHash ? (
											<Link
												className="underline"
												href={`https://api.portal.therapyappointment.com/n/client/${client.taHash}`}
												target="_blank"
											>
												Patient Portal
											</Link>
										) : (
											<span>Patient Portal</span>
										)}{" "}
										. To do that, we need to send you an email.{" "}
										{client.email ? (
											<>
												I want to confirm that your email is "
												<Redact>{client.email}</Redact>"?
											</>
										) : (
											"Can I please have your email address?"
										)}
									</p>
								</div>

								<div className="space-y-4">
									<div className="flex flex-col gap-2 rounded-lg bg-secondary p-4 text-sm text-secondary-foreground">
										<div className="flex w-full items-center justify-between">
											<h3 className="font-semibold">
												Invite to TherapyAppointment
											</h3>
											<div className="flex items-center gap-2">
												{client.taHash && (
													<Link
														href={`https://api.portal.therapyappointment.com/n/client/${client.taHash}`}
														target="_blank"
													>
														<Armchair height="16" width="16" />
													</Link>
												)}
											</div>
										</div>
										<p>
											Go to the client's TherapyAppointment page by clicking the
											chair icon. If the client's email is different, update it
											in TherapyAppointment. Then, click{" "}
											<span className="font-bold">Send Portal Invitation</span>.
										</p>
										<p className="whitespace-pre-wrap"></p>
									</div>

									<div className="flex flex-col gap-2 rounded-lg bg-muted p-4 text-sm">
										<p>
											I'd like you to create your account while we're on the
											phone together. You should receive an email from
											TherapyAppointment, please click on the link in that email
											to sign into the Patient Portal. You will use the client's
											date of birth to set up your account. Let me know if you
											have any questions with that process.
										</p>

										<p>
											Once you're in the portal, there will be documents to
											sign. They usually will pop up as part of the sign-up
											process. Please complete them so we can move forward.
										</p>

										{showSchoolQuestion && (
											<p>
												We will request records from the school district and
												then be in touch to discuss next steps.
											</p>
										)}

										{isAdhd ? (
											<>
												<p>
													We will send you a questionnaire through the portal
													soon. Look for a new message, which is usually in the
													upper right hand corner of the screen. You will also
													get an email telling you that you have a new message.
												</p>
												<p>
													We will contact you after this is done to set up the
													appointment.
												</p>
												<p>
													This appointment takes approximately 1 hour and can be
													done either virtually or in person.
												</p>
											</>
										) : (
											<>
												<p>
													Soon, we will send you questionnaires to complete.
													Look for a new message, which is usually in the upper
													right hand corner of the screen. You will also get an
													email telling you that you have a new message.
													Generally, we will schedule an intake appointment via
													video call/Telehealth. That appointment will tell us
													if we are moving ahead with the evaluation. If so, we
													will request approval from insurance before sending
													more questionnaires in order to get the in-person
													comprehensive evaluation scheduled.
												</p>
												<p>
													This process takes approximately 4-6 months to
													complete. It is very important that we have your
													cooperation with this process; if we have to wait for
													you to complete something that delays everything.
													Please be patient with us as we help as many people as
													possible across the state.
												</p>
											</>
										)}
									</div>

									{isAdhd && (
										<div className="space-y-2">
											<Label className="font-semibold">
												Preference?
												<PostPunchBadge
													edit={latestEditByField.get("locationPreference")}
												/>
											</Label>
											<RadioGroup
												className="flex flex-wrap gap-4"
												disabled={
													fieldsDisabled ||
													updateClientMutation.isPending ||
													!can("clients:referral:fillout")
												}
												onValueChange={(value) => {
													setLocationPreference(value);
													handleReferralDataChange({
														locationPreference: value,
													});
												}}
												value={locationPreference}
											>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="virtual" value="virtual" />
													<Label className="font-normal" htmlFor="virtual">
														Virtual
													</Label>
												</div>
												<div className="flex items-center space-x-2">
													<RadioGroupItem id="in-person" value="in-person" />
													<Label className="font-normal" htmlFor="in-person">
														In Person
													</Label>
												</div>
											</RadioGroup>
										</div>
									)}
									<div className="space-y-2">
										<Label className="font-semibold" htmlFor="otherNotes">
											Other Notes
											<PostPunchBadge
												edit={latestEditByField.get("otherNotes")}
											/>
										</Label>
										<Textarea
											disabled={
												fieldsDisabled ||
												updateClientMutation.isPending ||
												!can("clients:referral:fillout")
											}
											id="otherNotes"
											onBlur={() => {
												if (
													otherNotes !== (client.referralData?.otherNotes ?? "")
												) {
													handleReferralDataChange({ otherNotes });
												}
											}}
											onChange={(e) => setOtherNotes(e.target.value)}
											placeholder="..."
											value={otherNotes}
										/>
									</div>
								</div>

								<div className="flex flex-col gap-2 rounded-lg bg-secondary p-4 text-sm text-secondary-foreground">
									<div className="flex w-full items-center justify-between">
										<h3 className="font-semibold">
											TherapyAppointment Message
										</h3>
										<div className="flex items-center gap-2">
											<Button
												onClick={() => {
													void navigator.clipboard.writeText(TA_MESSAGE);
													toast.success("Copied to clipboard");
												}}
												size="icon"
												variant="ghost"
											>
												<Copy className="h-4 w-4" />
											</Button>
											{client.taHash && (
												<Link
													href={`https://api.portal.therapyappointment.com/n/client/${client.taHash}`}
													target="_blank"
												>
													<Armchair height="16" width="16" />
												</Link>
											)}
										</div>
									</div>
									<p className="font-bold">
										Copy the message below by clicking the two boxes in the top
										right. Go to the client's TherapyAppointment page by
										clicking the chair icon and send them the following message:
									</p>
									<p className="whitespace-pre-wrap">{TA_MESSAGE}</p>
								</div>
							</>
						) : (
							<div className="flex flex-col gap-2 rounded-lg bg-muted p-4 text-sm">
								{!isAdhd ? (
									<>
										<p>
											Pronto le enviaremos por correo electrónico algunos
											formularios de consentimiento y relacionados con la
											normativa HIPAA para que los firme; estos estarán en
											español. Una vez firmados, le enviaremos un cuestionario,
											el cual consiste en una lista de preguntas que deberá
											responder, también en español. Una vez completados, se le
											asignará un intérprete. Esta persona nos ayudará a
											programar su cita en nuestra oficina. Por lo general, en
											esa cita determinaremos si vamos a proceder con la
											evaluación. De ser así, solicitaremos el permiso de su
											compañía de seguros médico. Una vez recibida dicho
											permiso, le enviaremos más cuestionarios. Cuando estos
											estén completos, nuestro intérprete se comunicará con
											usted para programar la evaluación completa en persona.
										</p>
										{showSchoolQuestion && (
											<p>Solicitaremos los expedientes al distrito escolar.</p>
										)}
										<p>
											Este proceso tarda aproximadamente entre 4 y 6 meses en
											completarse. Es fundamental contar con su colaboración
											durante este proceso; si témenos que esperar que usted
											complete alguna tarea, esto retrasará todo el
											procedimiento. Le pedimos paciencia, ya que nuestra
											intención es ayudar al mayor número posible de personas en
											todo el estado.
										</p>
									</>
								) : (
									<p>
										Pronto le enviaremos por correo electrónico algunos
										formularios de consentimiento y relacionados con la
										normativa HIPAA para que nos los firme; estos estarán en
										español. Una vez firmados, le enviaremos un cuestionario
										—que consiste en una lista de preguntas para responder,
										también en español. Una vez completado, se le asignará un
										intérprete, quien nos ayudará a programar su cita en nuestra
										oficina.{" "}
										{showSchoolQuestion && (
											<span>
												Solicitaremos los expedientes al distrito escolar.
											</span>
										)}{" "}
										Nos pondremos en contacto con Usted una vez finalizado este
										proceso para concertar la cita. Esta cita tiene una duración
										aproximada de una hora.
									</p>
								)}
							</div>
						)}

						{isNeedsReview &&
							(can("clients:referral:pushtopunch") || canBabyNetLimited) &&
							!punchClient && (
								<Alert className="bg-secondary/20">
									<InfoIcon className="h-4 w-4" />
									<AlertTitle>Push to Punch Preview</AlertTitle>
									<AlertDescription>
										{isLoadingPreview ? (
											<Loader2 className="h-4 w-4 animate-spin" />
										) : pushPreview ? (
											<div className="mt-2 grid grid-cols-2 items-center gap-x-4 gap-y-1 text-xs">
												<span className="font-semibold text-muted-foreground uppercase">
													Primary:
												</span>
												<span>{pushPreview.primaryPayer}</span>
												{pushPreview.secondaryPayer && (
													<>
														<span className="font-semibold text-muted-foreground uppercase">
															Secondary:
														</span>
														<span>{pushPreview.secondaryPayer}</span>
													</>
												)}
												<span className="font-semibold text-muted-foreground uppercase">
													For:
												</span>
												<span>{pushPreview.asdAdhd}</span>
												{pushPreview.language && (
													<>
														<span className="font-semibold text-muted-foreground uppercase">
															Language:
														</span>
														<span>{pushPreview.language}</span>
													</>
												)}
												<span className="font-semibold text-muted-foreground uppercase">
													Location:
												</span>
												<span>{pushPreview.location ?? "Unknown"}</span>
												<span className="font-semibold text-muted-foreground uppercase">
													DA Qs:
												</span>
												<span>
													{pushPreview.daQsNeeded ? (
														<Check className="h-3 w-3" />
													) : (
														<Square className="h-3 w-3 text-muted-foreground" />
													)}
												</span>
												<span className="font-semibold text-muted-foreground uppercase">
													EVAL Qs:
												</span>
												<span>
													{pushPreview.evalQsNeeded ? (
														<Check className="h-3 w-3" />
													) : (
														<Square className="h-3 w-3 text-muted-foreground" />
													)}
												</span>
												<span className="col-span-2 my-1">
													Additionally, pushing will update this data in the
													EMR:
												</span>
												<span className="font-semibold text-muted-foreground uppercase">
													Records:
												</span>
												<span>
													{pushPreview.recordsNeeded ?? "Not Needed"}
													{pushPreview.recordsNeeded === "Needed" &&
														pushPreview.isCharterSchoolUnconfirmed && (
															<span className="ml-1 text-muted-foreground">
																(Charter School on intake - records wait until
																it is confirmed)
															</span>
														)}
												</span>
											</div>
										) : (
											<ErrorState
												compact
												message="Failed to load preview."
												onRetry={refetchPreview}
											/>
										)}
									</AlertDescription>
								</Alert>
							)}

						<div className="flex flex-wrap gap-2">
							<Button
								className="w-full sm:w-auto"
								disabled={
									isReadOnly ||
									updateClientMutation.isPending ||
									!(can("clients:referral:fillout") || canBabyNetLimited)
								}
								onClick={() =>
									handleReferralDataChange({
										needsReachOut: isNeedsReview ? null : "review",
									})
								}
								variant={isNeedsReview ? "secondary" : "default"}
							>
								{isNeedsReview ? "Marked for Review" : "Mark for Review"}
							</Button>

							{isOnPunch && (
								<span className="self-center text-sm text-muted-foreground">
									Already on the punchlist
								</span>
							)}

							{isNeedsReview &&
								(can("clients:referral:pushtopunch") || canBabyNetLimited) && (
									<Button
										className="w-full sm:w-auto"
										disabled={
											isReadOnly ||
											pushToPunchMutation.isPending ||
											!!punchClient ||
											isLoadingPunchClient
										}
										onClick={() => pushToPunchMutation.mutate(client.id)}
										variant="outline"
									>
										{pushToPunchMutation.isPending ? (
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										) : (
											<ArrowUpCircle className="mr-2 h-4 w-4" />
										)}
										{punchClient ? "Already on Punchlist" : "Push to Punchlist"}
									</Button>
								)}
						</div>
					</CardContent>
				</Card>
			)}

			<ResponsiveDialog
				description="Add notes about this contact attempt, then confirm to log it."
				footer={
					<Button
						disabled={logOutreachAttemptMutation.isPending}
						onClick={() =>
							logOutreachAttemptMutation.mutate({
								clientId: client.id,
								notes: attemptNotes || undefined,
							})
						}
					>
						{logOutreachAttemptMutation.isPending ? (
							<Loader2 className="mr-2 h-4 w-4 animate-spin" />
						) : null}
						Log Attempt
					</Button>
				}
				open={logAttemptOpen}
				setOpen={setLogAttemptOpen}
				title="Log Outreach Attempt"
			>
				<div className="space-y-2 px-4 sm:px-0">
					<Label className="font-semibold" htmlFor="attemptNotes">
						Notes
					</Label>
					<Textarea
						id="attemptNotes"
						onChange={(e) => setAttemptNotes(e.target.value)}
						placeholder="What happened on this attempt..."
						value={attemptNotes}
					/>
				</div>
			</ResponsiveDialog>
		</div>
	);
}
