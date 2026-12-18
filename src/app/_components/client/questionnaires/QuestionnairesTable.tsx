"use client";

import { ProtocolsScannedCheckbox } from "@components/client/ProtocolsScannedCheckbox";
import { ScreenshotButton } from "@components/client/ScreenshotButton";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@ui/alert";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@ui/dropdown-menu";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { Skeleton } from "@ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@ui/table";
import {
	CheckCircle2,
	ClipboardList,
	Copy,
	Info,
	RefreshCw,
} from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { usePausedClientWarning } from "~/hooks/use-paused-client-warning";
import { POLL_INTERVAL_MS, QUESTIONNAIRE_STATUSES } from "~/lib/constants";
import { statusLabel } from "~/lib/questionnaires/questionnaire-history";
import {
	cn,
	dateOnlyToLocalDate,
	formatShortDate,
	formatShortInstantDate,
	formatTaMessage,
	getReminderColorClass,
	getStatusColorClass,
	sanitizeFailureReason,
} from "~/lib/utils";
import { api } from "~/trpc/react";
import { AddQuestionnaireButton } from "./AddQuestionnaireButton";
import { PdfStatus } from "./PdfStatus";
import { QuestionnaireHistoryButton } from "./QuestionnaireHistory";
import { QuestionnaireReminderOverridesSummary } from "./QuestionnaireReminderOverride";
import { QuestionnaireActionsMenu } from "./QuestionnaireTableActionsMenu";

const truncateLink = (link: string | null, maxLength = 25) => {
	if (!link) return "";
	let truncated = link.replace(/^https?:\/\/(www\.)?/, "");
	if (truncated.length > maxLength) {
		truncated = `${truncated.slice(0, maxLength - 3)}...`;
	}
	return truncated;
};

interface QuestionnairesTableProps {
	clientId: number | undefined;
	sessionStartedAt?: Date | string | null;
	readOnly?: boolean;
}

export function QuestionnairesTable({
	clientId,
	sessionStartedAt,
	readOnly,
}: QuestionnairesTableProps) {
	const sessionStart = sessionStartedAt ? new Date(sessionStartedAt) : null;
	const isPreSession = (q: { sent: string | null; updatedAt: Date | null }) => {
		if (!sessionStart) return false;
		const date = q.sent ? dateOnlyToLocalDate(q.sent) : q.updatedAt;
		return date ? date < sessionStart : false;
	};
	const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
	const [bulkStatus, setBulkStatus] = useState<string>("");

	const { data: questionnairesSent, isLoading: isLoadingQuestionnaires } =
		api.questionnaires.getSentQuestionnaires.useQuery(clientId ?? 0, {
			refetchInterval: POLL_INTERVAL_MS,
			enabled: typeof clientId === "number" && clientId > 0,
		});

	const { data: applicableRules } =
		api.questionnaires.getApplicableRules.useQuery(
			{ clientId: clientId ?? 0 },
			{
				refetchInterval: POLL_INTERVAL_MS,
				enabled: typeof clientId === "number" && clientId > 0,
			},
		);

	const questionnaireBattery = useMemo(() => {
		if (!applicableRules?.rules.length) return [];

		const activeTypes = new Set(
			(questionnairesSent ?? [])
				.filter((q) => q.status !== "ARCHIVED")
				.map((q) => q.questionnaireType),
		);

		const groups = new Map<string, string[]>();
		for (const rule of applicableRules.rules) {
			const existing = groups.get(rule.daeval) ?? [];
			for (const q of rule.questionnaires) {
				if (!existing.includes(q)) existing.push(q);
			}
			groups.set(rule.daeval, existing);
		}

		return Array.from(groups.entries())
			.filter(([, qs]) => qs.length > 0)
			.map(([daeval, questionnaires]) => ({
				daeval,
				questionnaires: questionnaires.map((q) => ({
					name: q,
					sent: activeTypes.has(q),
				})),
				complete: questionnaires.every((q) => activeTypes.has(q)),
			}));
	}, [applicableRules, questionnairesSent]);

	const can = useCheckPermission();
	const canResolveFailure = can("clients:resolvefailure");

	const { data: allFailures } = api.clients.getFailures.useQuery(clientId, {
		refetchInterval: POLL_INTERVAL_MS,
	});
	const failures = allFailures?.filter(
		(f) =>
			f.daEval !== "Records" ||
			f.reason === "docs not signed" ||
			f.reason === "portal not opened",
	);

	const utils = api.useUtils();
	const warnIfPaused = usePausedClientWarning(clientId);

	const resolveFailure = api.clients.resolveFailure.useMutation({
		onSuccess: () => {
			void utils.clients.getFailures.invalidate(clientId);
			warnIfPaused("Resolving the failure");
		},
		onError: (err) =>
			toast.error("Failed to mark failure resolved", {
				description: err.message,
			}),
	});

	const checkPdfs = api.questionnaires.checkPdfs.useMutation({
		onSuccess: ({ found }) => {
			void utils.questionnaires.getSentQuestionnaires.invalidate(clientId);
			toast.success(
				found > 0 ? "PDF found in Drive." : "No PDF found in Drive yet.",
			);
		},
		onError: (err) => toast.error(err.message),
	});

	const bulkUpdate = api.questionnaires.bulkUpdateStatus.useMutation({
		onSuccess: () => {
			void utils.questionnaires.getSentQuestionnaires.invalidate(clientId);
			setSelectedIds(new Set());
			setBulkStatus("");
			toast.success("Questionnaires updated.");
			warnIfPaused("The status change");
		},
		onError: (err) =>
			toast.error("Failed to update", { description: err.message }),
	});

	const hasJustAdded = questionnairesSent?.some(
		(q) => q.status === "JUST_ADDED",
	);

	const visibleQs =
		questionnairesSent?.filter((q) => q.status !== "ARCHIVED") ?? [];
	// Only completed questionnaires have a PDF to find, so the recheck button
	// goes away once every one of them has its PDF.
	const needsPdfCheck = visibleQs.some(
		(q) => q.status === "COMPLETED" && !q.pdfFileId,
	);

	const allSentDates = [
		...new Set(visibleQs.map((q) => q.sent).filter((s): s is string => !!s)),
	];
	// Batches whose reminders are fully exhausted (all 3 stages already sent)
	// have nothing left to override, so don't offer them for customization.
	const sentDates = allSentDates.filter((sent) => {
		const maxReminded = Math.max(
			0,
			...visibleQs.filter((q) => q.sent === sent).map((q) => q.reminded ?? 0),
		);
		return maxReminded < 3;
	});

	const allVisibleIds = visibleQs.map((q) => q.id);
	const allSelected =
		allVisibleIds.length > 0 &&
		allVisibleIds.every((id) => selectedIds.has(id));
	const someSelected = allVisibleIds.some((id) => selectedIds.has(id));

	function toggleAll(checked: boolean) {
		if (checked) {
			setSelectedIds(new Set(allVisibleIds));
		} else {
			setSelectedIds(new Set());
		}
	}

	function toggleOne(id: number, checked: boolean) {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (checked) next.add(id);
			else next.delete(id);
			return next;
		});
	}

	function applyBulkStatus() {
		if (!bulkStatus || selectedIds.size === 0) return;
		bulkUpdate.mutate({
			ids: [...selectedIds],
			status: bulkStatus as (typeof QUESTIONNAIRE_STATUSES)[number],
		});
	}

	async function copyTaMessage() {
		const selected = visibleQs.filter((q) => selectedIds.has(q.id) && q.link);
		if (selected.length === 0) {
			toast.error("No selected questionnaires have a link.");
			return;
		}
		const message = formatTaMessage(selected);
		await navigator.clipboard.writeText(message);
		toast.success("TA message copied to clipboard.");
	}

	return (
		<div className="flex w-full flex-col gap-4">
			{hasJustAdded && (
				<Alert variant="destructive">
					<Info className="h-4 w-4" />
					<AlertTitle>"JUST_ADDED" Questionnaires</AlertTitle>
					<AlertDescription>
						"JUST_ADDED" questionnaires have NOT been sent to the client and
						will not be checked for completion or included in reminders. Send
						them to the client and set them to "Pending".
					</AlertDescription>
				</Alert>
			)}
			<div className="w-full rounded-md border shadow-sm">
				<div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 p-4">
					<div className="flex flex-wrap items-center gap-4">
						<h4 className="leading-none font-bold">Questionnaires</h4>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									className="px-2"
									disabled={questionnaireBattery.length === 0}
									size="sm"
									variant="outline"
								>
									<ClipboardList className="h-4 w-4" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start" className="w-64">
								{questionnaireBattery.map(
									({ daeval, questionnaires, complete }, index) => (
										<div key={daeval}>
											{index > 0 && <DropdownMenuSeparator />}
											<DropdownMenuLabel className="flex items-center gap-1.5">
												{daeval} Battery
												{complete && (
													<CheckCircle2 className="h-3.5 w-3.5 text-primary" />
												)}
											</DropdownMenuLabel>
											<div className="flex flex-wrap gap-1 px-2 pb-2">
												{questionnaires.map((q) => (
													<Badge
														className="text-xs"
														key={q.name}
														variant={q.sent ? "secondary" : "outline"}
													>
														{q.name}
													</Badge>
												))}
											</div>
										</div>
									),
								)}
							</DropdownMenuContent>
						</DropdownMenu>
						{clientId && (
							<ProtocolsScannedCheckbox
								clientId={clientId}
								readOnly={readOnly}
							/>
						)}
					</div>

					<div className="flex items-center gap-2">
						{!readOnly && <AddQuestionnaireButton clientId={clientId} />}
						{clientId && <QuestionnaireHistoryButton clientId={clientId} />}
					</div>
				</div>

				{failures && failures.length > 0 && (
					<div className="flex flex-col gap-2 border-t px-4 py-3">
						{failures.map((failure) => {
							const reason = sanitizeFailureReason(failure.reason);
							return (
								<Alert key={failure.reason} variant="destructive">
									<Info className="h-4 w-4" />
									<AlertTitle>
										{reason.charAt(0).toUpperCase() + reason.slice(1)}
									</AlertTitle>
									<AlertDescription>
										First noted {formatShortDate(failure.failedDate)}, last
										updated {formatShortInstantDate(failure.updatedAt)}.
									</AlertDescription>
									{canResolveFailure && (
										<AlertAction>
											<Button
												disabled={resolveFailure.isPending}
												onClick={() =>
													clientId &&
													resolveFailure.mutate({
														clientId,
														reason: failure.reason,
													})
												}
												size="sm"
												variant="outline"
											>
												Mark Resolved
											</Button>
										</AlertAction>
									)}
								</Alert>
							);
						})}
					</div>
				)}

				{clientId && (
					<QuestionnaireReminderOverridesSummary
						clientId={clientId}
						readOnly={readOnly}
						sentDates={sentDates}
					/>
				)}

				{!readOnly && someSelected && (
					<div className="flex items-center gap-2 border-t bg-muted/40 px-4 py-2">
						<span className="text-xs text-muted-foreground">
							{selectedIds.size} selected
						</span>
						<Select onValueChange={setBulkStatus} value={bulkStatus}>
							<SelectTrigger className="h-7 w-44 text-xs">
								<SelectValue placeholder="Set status..." />
							</SelectTrigger>
							<SelectContent>
								{QUESTIONNAIRE_STATUSES.filter(
									(s) => s !== "ARCHIVED" && s !== "JUST_ADDED",
								).map((s) => (
									<SelectItem key={s} value={s}>
										{statusLabel(s)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Button
							disabled={!bulkStatus || bulkUpdate.isPending}
							onClick={applyBulkStatus}
							size="sm"
							variant="secondary"
						>
							{bulkUpdate.isPending ? "Saving..." : "Apply"}
						</Button>
						<Button
							className="gap-1.5"
							onClick={copyTaMessage}
							size="sm"
							variant="outline"
						>
							<Copy className="h-3.5 w-3.5" />
							Copy TA Message
						</Button>
						<Button
							className="ml-auto"
							onClick={() => setSelectedIds(new Set())}
							size="sm"
							variant="ghost"
						>
							Clear
						</Button>
					</div>
				)}

				<div className="px-4 pb-4">
					<Table className="text-xs [&_td]:p-1 sm:[&_td]:p-2 [&_th]:p-1 sm:[&_th]:p-2">
						<TableHeader>
							<TableRow>
								{!readOnly && (
									<TableHead className="w-8">
										<Checkbox
											checked={
												allSelected
													? true
													: someSelected
														? "indeterminate"
														: false
											}
											onCheckedChange={(c) => toggleAll(!!c)}
										/>
									</TableHead>
								)}
								{!readOnly && <TableHead className="w-8"></TableHead>}
								<TableHead className="hidden w-20 sm:table-cell">
									Date
								</TableHead>
								<TableHead className="w-24">Type</TableHead>
								<TableHead className="hidden w-32 sm:table-cell">
									Link
								</TableHead>
								<TableHead className="hidden w-16 sm:table-cell">
									Reminded
								</TableHead>
								<TableHead className="w-12 sm:w-20">Status</TableHead>
								<TableHead className="hidden w-12 sm:table-cell">
									<span className="flex items-center gap-1">
										PDF
										{clientId && needsPdfCheck && (
											<Button
												aria-label="Check Drive for PDFs now"
												className="text-muted-foreground hover:text-primary"
												disabled={checkPdfs.isPending}
												onClick={() => checkPdfs.mutate({ clientId })}
												size="icon-xs"
												title="Check Drive for PDFs now"
												type="button"
												variant="ghost"
											>
												<RefreshCw
													className={cn(
														"h-3 w-3",
														checkPdfs.isPending && "animate-spin",
													)}
												/>
											</Button>
										)}
									</span>
								</TableHead>
								<TableHead className="w-20">As Of</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{isLoadingQuestionnaires &&
								["sk-q1", "sk-q2", "sk-q3"].map((k) => (
									<TableRow key={k}>
										<TableCell colSpan={8}>
											<Skeleton className="h-4 w-full" />
										</TableCell>
									</TableRow>
								))}
							{visibleQs.map((questionnaire) => (
								<TableRow
									className={cn(isPreSession(questionnaire) && "opacity-50")}
									key={questionnaire.id}
								>
									{!readOnly && (
										<TableCell>
											<Checkbox
												checked={selectedIds.has(questionnaire.id)}
												onCheckedChange={(c) =>
													toggleOne(questionnaire.id, !!c)
												}
											/>
										</TableCell>
									)}
									{!readOnly && (
										<TableCell>
											<QuestionnaireActionsMenu questionnaire={questionnaire} />
										</TableCell>
									)}
									<TableCell className="hidden sm:table-cell">
										{formatShortDate(questionnaire.sent)}
									</TableCell>
									<TableCell className="w-24 max-w-24 truncate font-medium sm:max-w-none">
										{isPreSession(questionnaire) && (
											<Badge className="mr-1 text-[10px]" variant="outline">
												Previous session
											</Badge>
										)}
										{questionnaire.link ? (
											<Link
												className="text-primary hover:underline"
												href={questionnaire.link}
												rel="noopener noreferrer"
												target="_blank"
											>
												{questionnaire.questionnaireType}
											</Link>
										) : (
											questionnaire.questionnaireType
										)}
									</TableCell>
									<TableCell className="hidden sm:table-cell">
										{questionnaire.link ? (
											<Link
												className="text-primary hover:underline"
												href={questionnaire.link}
												rel="noopener noreferrer"
												target="_blank"
											>
												{truncateLink(questionnaire.link)}
											</Link>
										) : (
											"N/A"
										)}
									</TableCell>
									<TableCell
										className={cn(
											"hidden sm:table-cell",
											getReminderColorClass(questionnaire.reminded),
										)}
									>
										{questionnaire.reminded}
									</TableCell>
									<TableCell
										className={cn(
											"w-12 sm:w-20",
											getStatusColorClass(questionnaire.status),
										)}
									>
										<span className="sm:hidden">
											{questionnaire.status ? questionnaire.status[0] : "U"}
										</span>
										<span className="hidden sm:inline">
											{questionnaire.status
												? statusLabel(questionnaire.status)
												: null}
										</span>
									</TableCell>
									<TableCell className="hidden sm:table-cell">
										<PdfStatus
											pdfCheckedAt={questionnaire.pdfCheckedAt}
											pdfFileId={questionnaire.pdfFileId}
										/>
									</TableCell>
									<TableCell className="w-20">
										{questionnaire.link ? (
											<ScreenshotButton
												className="w-full cursor-pointer text-left hover:underline"
												link={questionnaire.link}
											>
												{formatShortInstantDate(questionnaire.updatedAt)}
											</ScreenshotButton>
										) : (
											formatShortInstantDate(questionnaire.updatedAt)
										)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			</div>
		</div>
	);
}
