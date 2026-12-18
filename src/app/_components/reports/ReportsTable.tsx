"use client";

import { ClientHoverCard } from "@components/client/ClientHoverCard";
import { Redact } from "@components/redaction/Redact";
import {
	ColumnFilter,
	type FilterOption,
	toFilterOptions,
} from "@components/shared/ColumnFilter";
import { EmptyState } from "@components/shared/EmptyState";
import { Badge } from "@ui/badge";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@ui/dropdown-menu";
import { Input } from "@ui/input";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@ui/table";
import { ArrowDown, ArrowUp, ChevronDown, Columns3 } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useMediaQuery } from "~/hooks/use-media-query";
import {
	type ReportColumnId,
	useReportsColumns,
} from "~/hooks/use-reports-columns";
import { cn, evaluatorDisplayName } from "~/lib/utils";
import { api } from "~/trpc/react";
import { ReportCard } from "./ReportCards";
import { ReportNoteCell } from "./ReportNoteCell";
import {
	ClientDriveLink,
	canApprove,
	formatReportDate,
	isBethEvaluator,
	PaidBadge,
	type Report,
	ReportsLegend,
	StatusBadge,
	statusLabel,
	useReportMutations,
	useReportPermissions,
	WriterCell,
	writerDisplay,
} from "./report-shared";

interface SavedFilters {
	status: string[];
	source: string[];
	writer: string[];
	type: string[];
	evaluator: string[];
	writerDone: string[];
	secondReview: string[];
	billed: string[];
	firstReviewDone: string[];
	paid: string[];
}

type FilterKey = keyof SavedFilters;

// Headers wrap onto several lines and hug the bottom edge, so short labels
// leave the spare room above them.
const HEAD_CLASS = "h-auto whitespace-normal align-bottom py-2";

const EMPTY_FILTERS: SavedFilters = {
	status: [],
	source: [],
	writer: [],
	type: [],
	evaluator: [],
	writerDone: [],
	secondReview: [],
	billed: [],
	firstReviewDone: [],
	paid: [],
};
const FILTER_KEYS = Object.keys(EMPTY_FILTERS) as FilterKey[];

interface SavedView {
	name: string;
	filters: SavedFilters;
}

// The text a report shows for a filterable column; filter options are the
// distinct values and a row passes when its value is among the selected ones.
function filterValue(r: Report, key: FilterKey) {
	switch (key) {
		case "status":
			return statusLabel(r.status);
		case "source":
			return r.selfWritten ? "Self-written" : "Pool";
		case "writer":
			return writerDisplay(r.writerName, r.writerEmail) ?? "Unclaimed";
		case "type":
			return r.asdAdhd ?? "None";
		case "evaluator":
			return r.evalEvaluatorName
				? evaluatorDisplayName(r.evalEvaluatorName)
				: "None";
		case "secondReview":
			if (r.secondReviewDone) return "Done";
			return r.secondReviewNeeded ? "Needed" : "Not needed";
		case "writerDone":
			return r.writerCompletedAt ? "Yes" : "No";
		case "paid":
			return r.paidDate ? "Paid" : "Not paid";
		default:
			return r[key] ? "Yes" : "No";
	}
}

export function ReportsTable({
	reports,
	tab,
}: {
	reports: Report[];
	tab: "active" | "archived";
}) {
	const perms = useReportPermissions();
	const { data: config } = api.reportQueue.getConfig.useQuery();
	const secondReview = config?.secondReviewLabel ?? "Second review";
	// Order matters here: it drives both the header row and each row's cells.
	// secondReview* sits right after "Writer done" and before "Billed".
	const secondReviewFields = [
		{ key: "secondReviewNeeded" as const, label: `${secondReview} needed` },
		{ key: "secondReviewDone" as const, label: `${secondReview} done` },
	];
	const billedField = { key: "billed" as const, label: "Billed" };
	const firstReviewField = {
		key: "firstReviewDone" as const,
		label: config?.firstReviewLabel ?? "First review",
	};
	const otherBillingFields = [billedField, firstReviewField];
	const billingFields = [...secondReviewFields, ...otherBillingFields];
	// Matches Tailwind's `lg` breakpoint; the table's many columns need the width.
	const isMobile = useMediaQuery("(max-width: 1023px)");
	const { markComplete, setBilling, approve, unapprove, archive, unarchive } =
		useReportMutations();

	const columns = useReportsColumns();
	// --- Column filters + saved views -------------------------------------
	const [filters, setFilters] = useState<SavedFilters>(EMPTY_FILTERS);
	const utils = api.useUtils();
	const { data: savedViews } = api.users.getReportsViews.useQuery();
	const saveViews = api.users.setReportsViews.useMutation({
		onSuccess: () => utils.users.getReportsViews.invalidate(),
	});
	const views: SavedView[] = useMemo(() => {
		if (!savedViews) return [];
		try {
			const parsed = JSON.parse(savedViews) as { views?: SavedView[] };
			return parsed.views ?? [];
		} catch {
			return [];
		}
	}, [savedViews]);
	const [newViewName, setNewViewName] = useState("");

	function persistViews(next: SavedView[]) {
		const json = JSON.stringify({ views: next });
		// Show the change right away; the refetch after saving confirms it.
		utils.users.getReportsViews.setData(undefined, json);
		saveViews.mutate({ views: json });
	}

	function saveCurrentView() {
		const name = newViewName.trim();
		if (!name) return;
		const next = [...views.filter((v) => v.name !== name), { name, filters }];
		persistViews(next);
		setNewViewName("");
		toast.success(`Saved filter "${name}".`);
	}

	function deleteView(name: string) {
		persistViews(views.filter((v) => v.name !== name));
	}

	// A hidden column's filter stops applying, so rows never vanish for a reason
	// the user can no longer see.
	function activeFilter(k: FilterKey) {
		return columns.hidden.has(k) ? [] : filters[k];
	}

	const hasActiveFilters = FILTER_KEYS.some((k) => activeFilter(k).length > 0);

	function filterOptions(key: FilterKey): FilterOption[] {
		return toFilterOptions(
			[...new Set(reports.map((r) => filterValue(r, key)))].sort(),
		);
	}

	// Counts reflect the other active filters, so each option shows how many
	// reports it would leave.
	function filterCounts(key: FilterKey) {
		const counts: Record<string, number> = {};
		for (const r of reports) {
			const matchesOthers = FILTER_KEYS.every(
				(k) =>
					k === key ||
					activeFilter(k).length === 0 ||
					activeFilter(k).includes(filterValue(r, k)),
			);
			if (!matchesOthers) continue;
			const value = filterValue(r, key);
			counts[value] = (counts[value] ?? 0) + 1;
		}
		return counts;
	}

	const filteredReports = reports.filter((r) =>
		FILTER_KEYS.every(
			(key) =>
				activeFilter(key).length === 0 ||
				activeFilter(key).includes(filterValue(r, key)),
		),
	);

	function filterButton(key: FilterKey, label: string) {
		return (
			<ColumnFilter
				columnName={label}
				counts={filterCounts(key)}
				onFilterChange={(v) => setFilters((f) => ({ ...f, [key]: v }))}
				options={filterOptions(key)}
				selectedValues={filters[key]}
			/>
		);
	}

	function filterHead(key: FilterKey, label: string) {
		return (
			<TableHead className={HEAD_CLASS} key={key}>
				<div className="flex items-end gap-1">
					{label}
					{filterButton(key, label)}
				</div>
			</TableHead>
		);
	}

	const plainHead = (id: ReportColumnId, label: string) => (
		<TableHead className={HEAD_CLASS} key={id}>
			{label}
		</TableHead>
	);
	const headers: Record<ReportColumnId, React.ReactNode> = {
		type: filterHead("type", "Type"),
		evalDate: plainHead("evalDate", "Eval date"),
		evaluator: filterHead("evaluator", "Evaluator"),
		writer: filterHead("writer", "Writer"),
		claimedOn: plainHead("claimedOn", "Claimed on"),
		writerDone: filterHead("writerDone", "Writer done"),
		status: filterHead("status", "Status"),
		secondReview: filterHead("secondReview", secondReview),
		billed: filterHead("billed", "Billed"),
		firstReviewDone: filterHead("firstReviewDone", firstReviewField.label),
		paid: filterHead("paid", "Paid"),
		notes: plainHead("notes", "Notes"),
	};
	const columnLabels: Record<ReportColumnId, string> = {
		type: "Type",
		evalDate: "Eval date",
		evaluator: "Evaluator",
		writer: "Writer",
		claimedOn: "Claimed on",
		writerDone: "Writer done",
		status: "Status",
		secondReview,
		billed: "Billed",
		firstReviewDone: firstReviewField.label,
		paid: "Paid",
		notes: "Notes",
	};
	const visibleColumns = columns.order.filter((id) => !columns.hidden.has(id));

	// --- Bulk selection + actions -------------------------------------------
	// In select mode, clicking anywhere on a row toggles it.
	const [selectMode, setSelectMode] = useState(false);
	const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
	const visibleIds = filteredReports.map((r) => r.id);
	const allSelected =
		visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
	const someSelected = visibleIds.some((id) => selectedIds.has(id));

	function toggleSelectMode() {
		setSelectMode((on) => !on);
		setSelectedIds(new Set());
	}
	function toggleAll(checked: boolean) {
		setSelectedIds(checked ? new Set(visibleIds) : new Set());
	}
	// Buttons, checkboxes, and inputs inside a row keep their own behavior;
	// anything else, including the client link, selects the row. Clicks inside
	// popovers bubble through React from outside the row's DOM, so skip those.
	function onRowClick(e: React.MouseEvent, id: number) {
		const target = e.target as HTMLElement;
		if (
			!selectMode ||
			!e.currentTarget.contains(target) ||
			target.closest("button, input")
		)
			return;
		e.preventDefault();
		toggleOne(id);
	}
	function toggleOne(id: number) {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}

	const allBulkCheckboxFields = [
		{
			field: "writerCompletedAt" as const,
			label: "Writer done",
			allowed: perms.editAny,
		},
		...billingFields.map((f) => ({
			field: f.key,
			label: f.label,
			allowed: perms.fields[f.key],
		})),
	];
	const bulkCheckboxFields = allBulkCheckboxFields.filter((f) => f.allowed);
	type BulkCheckboxField = (typeof allBulkCheckboxFields)[number]["field"];
	type BulkAction =
		"approve" | "archive" | { field: BulkCheckboxField; value: boolean };

	async function applyBulkAction(action: BulkAction) {
		const selected = filteredReports.filter((r) => selectedIds.has(r.id));
		if (selected.length === 0) return;

		const results = await Promise.allSettled(
			selected.map((r) => {
				if (action === "approve") {
					if (!canApprove(r)) return Promise.resolve();
					return approve.mutateAsync({ id: r.id });
				}
				if (action === "archive") return archive.mutateAsync({ id: r.id });
				if (action.field === "writerCompletedAt")
					return markComplete.mutateAsync({ id: r.id, complete: action.value });
				return setBilling.mutateAsync({
					id: r.id,
					field: action.field,
					value: action.value,
				});
			}),
		);
		const failed = results.filter((r) => r.status === "rejected").length;
		if (failed > 0) {
			toast.error(`${failed} of ${selected.length} failed.`);
		} else {
			toast.success(
				`Updated ${selected.length} report${selected.length === 1 ? "" : "s"}.`,
			);
		}
		setSelectedIds(new Set());
	}

	if (reports.length === 0) {
		return <EmptyState title="No reports to show" />;
	}

	return (
		<div className="flex w-full min-w-0 flex-col gap-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-sm text-muted-foreground">
					Showing {filteredReports.length} of {reports.length} report
					{reports.length === 1 ? "" : "s"}
				</span>
				<div className="flex flex-wrap items-center gap-2">
					<span className="flex items-center text-sm text-muted-foreground">
						Source
						{filterButton("source", "Source")}
					</span>
					{perms.canBulk && (
						<Button
							onClick={toggleSelectMode}
							size="sm"
							variant={selectMode ? "default" : "outline"}
						>
							{selectMode ? "Done selecting" : "Select"}
						</Button>
					)}
					{!isMobile && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button size="sm" variant="outline">
									<Columns3 className="h-4 w-4" />
									Columns
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-56">
								{columns.order.map((id, index) => (
									<div
										className="flex items-center gap-1.5 rounded-md py-1 pr-1 pl-1.5 text-sm"
										key={id}
									>
										<Checkbox
											checked={!columns.hidden.has(id)}
											id={`report-column-${id}`}
											onCheckedChange={() => columns.toggle(id)}
										/>
										<label
											className="flex-1 cursor-pointer select-none"
											htmlFor={`report-column-${id}`}
										>
											{columnLabels[id]}
										</label>
										<Button
											disabled={index === 0}
											onClick={() => columns.move(id, -1)}
											size="icon-xs"
											type="button"
											variant="ghost"
										>
											<ArrowUp className="h-3.5 w-3.5" />
											<span className="sr-only">
												Move {columnLabels[id]} up
											</span>
										</Button>
										<Button
											disabled={index === columns.order.length - 1}
											onClick={() => columns.move(id, 1)}
											size="icon-xs"
											type="button"
											variant="ghost"
										>
											<ArrowDown className="h-3.5 w-3.5" />
											<span className="sr-only">
												Move {columnLabels[id]} down
											</span>
										</Button>
									</div>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button size="sm" variant="outline">
								Saved filters
								<ChevronDown className="ml-1 h-3.5 w-3.5" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-64">
							{views.length === 0 && (
								<div className="p-2 text-sm text-muted-foreground">
									No saved filters yet
								</div>
							)}
							{views.map((v) => (
								<div
									className="flex items-center justify-between px-2 py-1"
									key={v.name}
								>
									<Button
										className="h-auto flex-1 justify-start p-0 font-normal text-foreground max-md:h-auto"
										onClick={() =>
											setFilters({ ...EMPTY_FILTERS, ...v.filters })
										}
										type="button"
										variant="link"
									>
										{v.name}
									</Button>
									<Button
										onClick={() => deleteView(v.name)}
										size="sm"
										variant="ghost"
									>
										Delete
									</Button>
								</div>
							))}
							<DropdownMenuSeparator />
							<div className="flex items-center gap-1 p-2">
								<Input
									className="h-8"
									onChange={(e) => setNewViewName(e.target.value)}
									onKeyDown={(e) => e.key === "Enter" && saveCurrentView()}
									placeholder="Save current filters as..."
									value={newViewName}
								/>
								<Button onClick={saveCurrentView} size="sm">
									Save
								</Button>
							</div>
							{hasActiveFilters && (
								<DropdownMenuItem
									className="justify-center text-destructive"
									onClick={() => setFilters(EMPTY_FILTERS)}
								>
									Clear all filters
								</DropdownMenuItem>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>

			{perms.canBulk && selectMode && (
				<div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/50 p-2">
					<span className="text-sm">
						{selectedIds.size > 0
							? `${selectedIds.size} selected`
							: "Click rows to select them"}
					</span>
					<Button
						onClick={() => toggleAll(!allSelected)}
						size="sm"
						variant="outline"
					>
						{allSelected ? "Deselect all" : "Select all"}
					</Button>
					{someSelected && (
						<>
							{perms.approve && (
								<Button onClick={() => applyBulkAction("approve")} size="sm">
									Approve
								</Button>
							)}
							{bulkCheckboxFields.length > 0 && (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button size="sm" variant="outline">
											Set checkbox <ChevronDown className="ml-1 h-3.5 w-3.5" />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="start" className="w-[26rem] p-2">
										{bulkCheckboxFields.map((f) => (
											<div
												className="flex items-center justify-between gap-4 px-2 py-1.5"
												key={f.field}
											>
												<span className="flex-1 text-sm">{f.label}</span>
												<div className="flex shrink-0 gap-2">
													<Button
														onClick={() =>
															applyBulkAction({ field: f.field, value: true })
														}
														size="sm"
														variant="outline"
													>
														Check
													</Button>
													<Button
														onClick={() =>
															applyBulkAction({ field: f.field, value: false })
														}
														size="sm"
														variant="ghost"
													>
														Uncheck
													</Button>
												</div>
											</div>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
							)}
							{perms.approve && (
								<Button
									onClick={() => applyBulkAction("archive")}
									size="sm"
									variant="destructive"
								>
									Archive
								</Button>
							)}
							<Button
								onClick={() => setSelectedIds(new Set())}
								size="sm"
								variant="ghost"
							>
								Clear
							</Button>
						</>
					)}
				</div>
			)}

			<ReportsLegend />

			{isMobile && (
				<div className="flex flex-wrap gap-x-3 gap-y-1">
					{[
						{ key: "type" as const, label: "Type" },
						{ key: "evaluator" as const, label: "Evaluator" },
						{ key: "writer" as const, label: "Writer" },
						{ key: "writerDone" as const, label: "Writer done" },
						{ key: "status" as const, label: "Status" },
						{ key: "secondReview" as const, label: secondReview },
						...otherBillingFields,
						{ key: "paid" as const, label: "Paid" },
					].map(({ key, label }) => (
						<span
							className="flex items-center gap-0.5 text-xs text-muted-foreground"
							key={key}
						>
							{label}
							{filterButton(key, label)}
						</span>
					))}
				</div>
			)}

			{isMobile ? (
				<div className="flex flex-col gap-2">
					{filteredReports.map((r) => (
						<ReportCard
							billingFields={billingFields}
							key={r.id}
							onToggleSelect={() => toggleOne(r.id)}
							report={r}
							selected={selectedIds.has(r.id)}
							selectMode={selectMode}
							tab={tab}
						/>
					))}
				</div>
			) : (
				<div className="w-full">
					<Table classNameWrapper="max-h-[calc(100vh-4.5rem)]">
						<TableHeader className="sticky top-0 z-20 bg-background shadow-[inset_0_-1px_0_var(--border)]">
							<TableRow>
								<TableHead
									className={cn(
										HEAD_CLASS,
										"max-md:sticky max-md:left-0 max-md:z-10 max-md:bg-background",
									)}
								>
									Client
								</TableHead>
								{visibleColumns.map((id) => headers[id])}
								{perms.approve && <TableHead className={HEAD_CLASS} />}
							</TableRow>
						</TableHeader>
						<TableBody>
							{filteredReports.map((r) => {
								const canEditWriting = r.isMine || perms.editAny;
								const billingCell = (
									f: (typeof otherBillingFields)[number],
								) => (
									<TableCell key={f.key}>
										{perms.fields[f.key] ? (
											<Checkbox
												checked={r[f.key]}
												onCheckedChange={(v) =>
													setBilling.mutate({
														id: r.id,
														field: f.key,
														value: v === true,
													})
												}
											/>
										) : r[f.key] ? (
											<Badge variant="secondary">yes</Badge>
										) : (
											<span className="text-xs text-muted-foreground">-</span>
										)}
									</TableCell>
								);
								const cells: Record<ReportColumnId, React.ReactNode> = {
									type: (
										<TableCell className="whitespace-nowrap" key="type">
											{r.asdAdhd && (
												<Badge variant="secondary">{r.asdAdhd}</Badge>
											)}
											{r.selfWritten && (
												<Badge className="ml-1" variant="outline">
													self
												</Badge>
											)}
										</TableCell>
									),
									evalDate: (
										<TableCell
											className="text-sm whitespace-nowrap"
											key="evalDate"
										>
											{r.evalAppointmentAt ? (
												formatReportDate(r.evalAppointmentAt)
											) : (
												<span className="text-xs text-muted-foreground">-</span>
											)}
										</TableCell>
									),
									evaluator: (
										<TableCell
											className="text-sm whitespace-nowrap"
											key="evaluator"
										>
											{(r.evalEvaluatorName &&
												evaluatorDisplayName(r.evalEvaluatorName)) || (
												<span className="text-xs text-muted-foreground">-</span>
											)}
										</TableCell>
									),
									writer: (
										<TableCell
											className="text-sm whitespace-nowrap"
											key="writer"
										>
											<WriterCell report={r} />
										</TableCell>
									),
									claimedOn: (
										<TableCell
											className="text-sm whitespace-nowrap"
											key="claimedOn"
										>
											{r.claimedAt ? formatReportDate(r.claimedAt) : "-"}
										</TableCell>
									),
									writerDone: (
										<TableCell className="whitespace-nowrap" key="writerDone">
											{r.writerCompletedAt ? (
												<div className="flex items-center gap-1">
													<span className="text-xs text-muted-foreground">
														{formatReportDate(r.writerCompletedAt)}
													</span>
													{canEditWriting && (
														<Button
															onClick={() =>
																markComplete.mutate({
																	id: r.id,
																	complete: false,
																})
															}
															size="xs"
															variant="ghost"
														>
															Undo
														</Button>
													)}
												</div>
											) : canEditWriting ? (
												<Button
													onClick={() =>
														markComplete.mutate({ id: r.id, complete: true })
													}
													size="xs"
												>
													Mark done
												</Button>
											) : (
												<span className="text-xs text-muted-foreground">-</span>
											)}
										</TableCell>
									),
									status: (
										<TableCell className="whitespace-nowrap" key="status">
											<div className="flex items-center gap-1">
												<StatusBadge
													selfWritten={r.selfWritten}
													status={r.status}
												/>
												{perms.approve && tab === "active" && (
													<>
														{canApprove(r) && (
															<Button
																onClick={() => approve.mutate({ id: r.id })}
																size="xs"
															>
																Approve
															</Button>
														)}
														{r.status === "approved" && (
															<Button
																onClick={() => unapprove.mutate({ id: r.id })}
																size="xs"
																variant="ghost"
															>
																Undo
															</Button>
														)}
													</>
												)}
											</div>
										</TableCell>
									),
									secondReview: (
										<TableCell key="secondReview">
											<div className="flex flex-col gap-1">
												{secondReviewFields.map((f) => (
													<div className="flex items-center gap-2" key={f.key}>
														{perms.fields[f.key] ? (
															<Checkbox
																checked={r[f.key]}
																onCheckedChange={(v) =>
																	setBilling.mutate({
																		id: r.id,
																		field: f.key,
																		value: v === true,
																	})
																}
															/>
														) : r[f.key] ? (
															<Badge variant="secondary">yes</Badge>
														) : (
															<span className="text-xs text-muted-foreground">
																-
															</span>
														)}
														<span className="text-xs text-muted-foreground">
															{f.key === "secondReviewNeeded"
																? "Needed"
																: "Done"}
														</span>
													</div>
												))}
											</div>
										</TableCell>
									),
									billed: billingCell(billedField),
									firstReviewDone: billingCell(firstReviewField),
									paid: (
										<TableCell className="whitespace-nowrap" key="paid">
											{r.paidDate ? (
												<PaidBadge paidDate={r.paidDate} />
											) : (
												<span className="text-xs text-muted-foreground">-</span>
											)}
										</TableCell>
									),
									notes: (
										<TableCell key="notes">
											<ReportNoteCell
												canEdit={canEditWriting}
												note={r.notes}
												reportId={r.id}
											/>
										</TableCell>
									),
								};
								return (
									<TableRow
										className={cn(
											// Opacity on the row would dim its buttons too, so dim the cells
											// without buttons, plus the text beside buttons in mixed cells.
											!r.clientActive &&
												"[&_td:has(button)_span]:opacity-50 [&_td:not(:has(button))]:opacity-50",
											selectMode && "cursor-pointer select-none",
											isBethEvaluator(r.evalEvaluatorName) &&
												"font-bold **:font-bold",
											r.clientOutstandingBalance > 0 &&
												"bg-destructive/15 hover:bg-destructive/20",
										)}
										data-state={selectedIds.has(r.id) ? "selected" : undefined}
										key={r.id}
										onClick={(e) => onRowClick(e, r.id)}
									>
										<TableCell
											className={cn(
												"max-w-[200px] max-md:sticky max-md:left-0 max-md:z-10",
												r.clientOutstandingBalance > 0
													? "max-md:bg-destructive/15"
													: "max-md:bg-background",
											)}
										>
											<div className="flex items-center gap-1.5">
												<Link
													className="block truncate text-sm hover:underline"
													href={`/clients/${r.clientHash}`}
													rel="noopener noreferrer"
													target="_blank"
												>
													<ClientHoverCard clientHash={r.clientHash}>
														<Redact>{r.clientFullName}</Redact>
													</ClientHoverCard>
												</Link>
												<ClientDriveLink report={r} />
											</div>
										</TableCell>
										{visibleColumns.map((id) => cells[id])}
										{perms.approve && (
											<TableCell className="whitespace-nowrap">
												{tab === "archived" ? (
													<Button
														onClick={() => unarchive.mutate({ id: r.id })}
														size="xs"
														variant="ghost"
													>
														Restore
													</Button>
												) : (
													<div className="flex items-center gap-1">
														<Button
															onClick={() => archive.mutate({ id: r.id })}
															size="xs"
															variant="destructive"
														>
															Archive
														</Button>
													</div>
												)}
											</TableCell>
										)}
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				</div>
			)}
		</div>
	);
}
