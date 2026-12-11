"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@ui/dialog";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@ui/form";
import { Input } from "@ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { Switch } from "@ui/switch";
import { Textarea } from "@ui/textarea";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { ConfirmDialog } from "~/app/_components/shared/ConfirmDialog";
import { HighlightedPreview } from "~/app/_components/shared/PlaceholderHighlight";
import { getSmsSegmentInfo } from "~/lib/integrations/sms";
import { cn, formatInBusinessTime } from "~/lib/utils";
import {
	type ReminderTemplateFormValues,
	reminderTemplateSchema,
} from "~/lib/validations/reminders";
import { api } from "~/trpc/react";

function SmsSegmentCounter({ text }: { text: string }) {
	const { length, encoding, segments } = getSmsSegmentInfo(text);
	if (length === 0) return null;
	return (
		<p className="text-[10px] text-muted-foreground">
			{length} characters ({encoding}) &middot;{" "}
			{segments === 1 ? "1 text message" : `${segments} text messages`}
		</p>
	);
}

interface ReminderTemplateDialogProps {
	isOpen: boolean;
	onClose: () => void;
	// If initialData is provided, we are in EDIT mode
	initialData?: ReminderTemplateFormValues & { id: number };
}

export function ReminderTemplateDialog({
	isOpen,
	onClose,
	initialData,
}: ReminderTemplateDialogProps) {
	const utils = api.useUtils();
	const isEditing = !!initialData;

	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [offsetUnit, setOffsetUnit] = useState<"hours" | "days">(() =>
		(initialData?.sendOffsetHours ?? 24) >= 24 ? "days" : "hours",
	);

	const { data: offices } = api.offices.getAll.useQuery(undefined, {
		enabled: isOpen,
	});

	const form = useForm<ReminderTemplateFormValues>({
		resolver: zodResolver(reminderTemplateSchema),
		mode: "onTouched",
		defaultValues: {
			name: "",
			triggerKeyword: null,
			triggerDaEval: null,
			triggerLocationKey: null,
			minAgeYears: null,
			maxAgeYears: null,
			messageTemplate: "",
			confirmationReply: null,
			sendOffsetHours: 24,
			isActive: true,
			isNoReplyFollowUp: false,
			isConfirmedFollowUp: false,
			isEiReminder: false,
			isInterpreterReminder: false,
		},
	});

	useEffect(() => {
		if (isOpen) {
			if (initialData) {
				form.reset(initialData);
				setOffsetUnit(initialData.sendOffsetHours >= 24 ? "days" : "hours");
			} else {
				form.reset({
					name: "",
					triggerKeyword: null,
					triggerDaEval: null,
					triggerLocationKey: null,
					minAgeYears: null,
					maxAgeYears: null,
					messageTemplate: "",
					confirmationReply: null,
					sendOffsetHours: 24,
					isActive: true,
					isNoReplyFollowUp: false,
					isConfirmedFollowUp: false,
					isEiReminder: false,
					isInterpreterReminder: false,
				});
				setOffsetUnit("days");
			}
		}
	}, [initialData, isOpen, form]);

	const upsertTemplate = api.reminders.upsertTemplate.useMutation({
		onSuccess: () => {
			toast.success(isEditing ? "Template updated" : "Template created");
			void utils.reminders.getTemplates.invalidate();
			onClose();
		},
		onError: (error) => {
			toast.error(`Error: ${error.message}`);
		},
	});
	const deleteTemplate = api.reminders.deleteTemplate.useMutation({
		onSuccess: () => {
			toast.success("Template deleted");
			void utils.reminders.getTemplates.invalidate();
			onClose();
		},
		onError: (error) => {
			toast.error(`Error: ${error.message}`);
		},
	});

	const triggerLocationKeys = form.watch("triggerLocationKey");
	const previewOffice =
		offices?.find((o) => triggerLocationKeys?.includes(o.key)) ?? offices?.[0];

	const sendOffsetHours = form.watch("sendOffsetHours");
	const previewApptTime = new Date(
		Date.now() + sendOffsetHours * 60 * 60 * 1000,
	);

	const previewValues = {
		$CLIENT_FNAME: "Alex (Alexander)",
		$START_TIME: formatInBusinessTime(previewApptTime, "h:mm a"),
		$DATE: formatInBusinessTime(previewApptTime, "EEEE, MMMM d"),
		$OFFICE_NAME: previewOffice?.prettyName ?? "",
		$LOCATION: previewOffice?.locationPhrase ?? "",
	};

	const applyPreviewVars = (t: string) =>
		t
			.replace(/\$CLIENT_FNAME/g, previewValues.$CLIENT_FNAME)
			.replace(/\$START_TIME/g, previewValues.$START_TIME)
			.replace(/\$DATE/g, previewValues.$DATE)
			.replace(/\$OFFICE_NAME/g, previewValues.$OFFICE_NAME)
			.replace(/\$LOCATION/g, previewValues.$LOCATION);

	const messageTemplate = form.watch("messageTemplate");
	const messagePreview = messageTemplate
		? applyPreviewVars(messageTemplate)
		: undefined;

	const confirmationReply = form.watch("confirmationReply");
	const confirmationPreview = confirmationReply
		? applyPreviewVars(confirmationReply)
		: undefined;

	function onSubmit(values: ReminderTemplateFormValues) {
		const isFollowUp = values.isNoReplyFollowUp || values.isConfirmedFollowUp;
		upsertTemplate.mutate({
			...values,
			triggerKeyword: isFollowUp ? null : values.triggerKeyword || null,
			triggerDaEval: isFollowUp
				? null
				: (values.triggerDaEval as string) === "NONE"
					? null
					: values.triggerDaEval,
			triggerLocationKey: isFollowUp
				? null
				: values.triggerLocationKey?.length
					? values.triggerLocationKey
					: null,
			minAgeYears: values.minAgeYears ?? null,
			maxAgeYears: values.maxAgeYears ?? null,
			...(initialData?.id ? { id: initialData.id } : {}),
		});
	}
	return (
		<Dialog onOpenChange={onClose} open={isOpen}>
			<DialogContent className="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-[700px]">
				<DialogHeader>
					<DialogTitle>
						{isEditing ? "Edit Reminder Template" : "Create Reminder Template"}
					</DialogTitle>
					<DialogDescription>
						Templates define how and when reminders are sent based on calendar
						events.
					</DialogDescription>
				</DialogHeader>

				<Form {...form}>
					<form
						className="flex min-h-0 flex-col"
						onSubmit={form.handleSubmit(onSubmit)}
					>
						<div className="flex-1 space-y-4 overflow-y-auto pr-1">
							<FormField
								control={form.control}
								name="name"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Template Name</FormLabel>
										<FormControl>
											<Input
												placeholder="e.g., ASD Evaluation Reminder"
												{...field}
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="triggerKeyword"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Keyword (Title Match)</FormLabel>
										<FormControl>
											<Input
												disabled={
													form.watch("isNoReplyFollowUp") ||
													form.watch("isConfirmedFollowUp") ||
													(!!form.watch("triggerDaEval") &&
														(form.watch("triggerDaEval") as string) !== "NONE")
												}
												placeholder="e.g., ASD"
												{...field}
												value={field.value ?? ""}
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>

							<div className="relative flex items-center py-2">
								<div className="grow border-t" />
								<span className="mx-4 shrink text-xs text-muted-foreground uppercase">
									Or
								</span>
								<div className="grow border-t" />
							</div>

							<div className="grid grid-cols-2 gap-4">
								<FormField
									control={form.control}
									name="triggerDaEval"
									render={({ field }) => (
										<FormItem>
											<FormLabel>DA/Eval</FormLabel>
											<Select
												disabled={
													form.watch("isNoReplyFollowUp") ||
													form.watch("isConfirmedFollowUp") ||
													!!form.watch("triggerKeyword")
												}
												onValueChange={(val) =>
													field.onChange(val === "NONE" ? null : val)
												}
												value={field.value ?? "NONE"}
											>
												<FormControl>
													<SelectTrigger>
														<SelectValue placeholder="Select type" />
													</SelectTrigger>
												</FormControl>
												<SelectContent>
													<SelectItem value="NONE">Any</SelectItem>
													<SelectItem value="EVAL">EVAL</SelectItem>
													<SelectItem value="DA">DA</SelectItem>
													<SelectItem value="DAEVAL">DAEVAL</SelectItem>
												</SelectContent>
											</Select>
											<FormMessage />
										</FormItem>
									)}
								/>

								<FormField
									control={form.control}
									name="triggerLocationKey"
									render={({ field }) => {
										const isDisabled =
											form.watch("isNoReplyFollowUp") ||
											form.watch("isConfirmedFollowUp") ||
											!!form.watch("triggerKeyword");
										const selected = field.value ?? [];
										const allLocations = [
											{ key: "Virtual", prettyName: "Virtual" },
											...(offices ?? []),
										];
										const toggle = (key: string) => {
											const next = selected.includes(key)
												? selected.filter((k) => k !== key)
												: [...selected, key];
											field.onChange(next);
										};
										return (
											<FormItem>
												<FormLabel>Locations</FormLabel>
												<div className="flex flex-wrap gap-x-4 gap-y-2">
													{allLocations.map((loc) => (
														<label
															className={cn(
																"flex cursor-pointer items-center gap-1.5 text-sm",
																isDisabled && "cursor-not-allowed opacity-50",
															)}
															htmlFor={`loc-${loc.key}`}
															key={loc.key}
														>
															<Checkbox
																checked={selected.includes(loc.key)}
																disabled={isDisabled}
																id={`loc-${loc.key}`}
																onCheckedChange={() => toggle(loc.key)}
															/>
															{loc.prettyName}
														</label>
													))}
												</div>
												<FormMessage />
											</FormItem>
										);
									}}
								/>
							</div>

							<div className="grid grid-cols-2 gap-4">
								<FormField
									control={form.control}
									name="minAgeYears"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Min Client Age (Optional)</FormLabel>
											<FormControl>
												<Input
													min={0}
													onChange={(e) =>
														field.onChange(
															e.target.value === ""
																? null
																: Number(e.target.value),
														)
													}
													placeholder="No minimum"
													type="number"
													value={field.value ?? ""}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>

								<FormField
									control={form.control}
									name="maxAgeYears"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Max Client Age (Optional)</FormLabel>
											<FormControl>
												<Input
													min={0}
													onChange={(e) =>
														field.onChange(
															e.target.value === ""
																? null
																: Number(e.target.value),
														)
													}
													placeholder="No maximum"
													type="number"
													value={field.value ?? ""}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
							</div>
							<p className="text-[10px] text-muted-foreground">
								Restrict this template to clients within an age range, based on
								date of birth. Leave blank to apply to any age.
							</p>

							<FormField
								control={form.control}
								name="messageTemplate"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Message Template</FormLabel>
										<FormControl>
											<Textarea
												className="min-h-[120px] font-mono"
												placeholder="Hello, this is a reminder..."
												{...field}
											/>
										</FormControl>
										<p className="text-[10px] text-muted-foreground">
											Available:{" "}
											{
												"$CLIENT_FNAME, $START_TIME, $DATE, $OFFICE_NAME, $LOCATION"
											}
										</p>
										<SmsSegmentCounter
											text={messagePreview ?? field.value ?? ""}
										/>
										{field.value && (
											<HighlightedPreview
												className="rounded-md bg-muted p-3 font-mono text-sm text-muted-foreground"
												template={field.value}
												values={previewValues}
											/>
										)}
										<FormMessage />
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="confirmationReply"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Confirmation Reply (Optional)</FormLabel>
										<FormControl>
											<Textarea
												className="min-h-[120px] font-mono"
												placeholder="Thank you for confirming..."
												{...field}
												value={field.value ?? ""}
											/>
										</FormControl>
										<p className="text-[10px] text-muted-foreground">
											Available:{" "}
											{
												"$CLIENT_FNAME, $START_TIME, $DATE, $OFFICE_NAME, $LOCATION"
											}
										</p>
										<SmsSegmentCounter
											text={confirmationPreview ?? field.value ?? ""}
										/>
										{field.value && (
											<HighlightedPreview
												className="rounded-md bg-muted p-3 font-mono text-sm text-muted-foreground"
												template={field.value}
												values={previewValues}
											/>
										)}
										<FormMessage />
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="sendOffsetHours"
								render={({ field }) => {
									const displayValue =
										offsetUnit === "days" ? field.value / 24 : field.value;
									return (
										<FormItem>
											<FormLabel>Send Before Appointment</FormLabel>
											<div className="flex gap-2">
												<FormControl>
													<Input
														className="w-24"
														min={1}
														onChange={(e) => {
															const val = Number(e.target.value);
															field.onChange(
																offsetUnit === "days"
																	? Math.round(val * 24)
																	: val,
															);
														}}
														step={offsetUnit === "days" ? 0.5 : 1}
														type="number"
														value={displayValue}
													/>
												</FormControl>
												<Select
													onValueChange={(v: "hours" | "days") => {
														setOffsetUnit(v);
													}}
													value={offsetUnit}
												>
													<SelectTrigger className="w-28">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="hours">Hours</SelectItem>
														<SelectItem value="days">Days</SelectItem>
													</SelectContent>
												</Select>
											</div>
											<FormMessage />
										</FormItem>
									);
								}}
							/>

							<FormField
								control={form.control}
								name="isNoReplyFollowUp"
								render={({ field }) => (
									<FormItem className="flex flex-row items-center justify-between rounded-md border p-3 shadow-sm">
										<div className="space-y-0.5">
											<FormLabel>No-Reply Follow-up</FormLabel>
											<FormDescription>
												Only send if a previous reminder has not been confirmed.
											</FormDescription>
										</div>
										<FormControl>
											<Switch
												checked={field.value}
												onCheckedChange={(checked) => {
													field.onChange(checked);
													if (checked)
														form.setValue("isConfirmedFollowUp", false);
												}}
											/>
										</FormControl>
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="isConfirmedFollowUp"
								render={({ field }) => (
									<FormItem className="flex flex-row items-center justify-between rounded-md border p-3 shadow-sm">
										<div className="space-y-0.5">
											<FormLabel>Confirmed Follow-up</FormLabel>
											<FormDescription>
												Only send if the appointment HAS been confirmed.
											</FormDescription>
										</div>
										<FormControl>
											<Switch
												checked={field.value}
												onCheckedChange={(checked) => {
													field.onChange(checked);
													if (checked)
														form.setValue("isNoReplyFollowUp", false);
												}}
											/>
										</FormControl>
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="isEiReminder"
								render={({ field }) => (
									<FormItem className="flex flex-row items-center justify-between rounded-md border p-3 shadow-sm">
										<div className="space-y-0.5">
											<FormLabel>EI Reminder</FormLabel>
											<FormDescription>
												For clients with EI Reminders enabled, send this to
												their EI contact's number instead of their own.
											</FormDescription>
										</div>
										<FormControl>
											<Switch
												checked={field.value}
												onCheckedChange={(checked) => {
													field.onChange(checked);
													if (checked)
														form.setValue("isInterpreterReminder", false);
												}}
											/>
										</FormControl>
									</FormItem>
								)}
							/>

							<FormField
								control={form.control}
								name="isInterpreterReminder"
								render={({ field }) => (
									<FormItem className="flex flex-row items-center justify-between rounded-md border p-3 shadow-sm">
										<div className="space-y-0.5">
											<FormLabel>Interpreter Reminder</FormLabel>
											<FormDescription>
												For clients with Interpreter Reminders enabled, send
												this to their interpreter's number instead of their own.
											</FormDescription>
										</div>
										<FormControl>
											<Switch
												checked={field.value}
												onCheckedChange={(checked) => {
													field.onChange(checked);
													if (checked) form.setValue("isEiReminder", false);
												}}
											/>
										</FormControl>
									</FormItem>
								)}
							/>
						</div>
						<div className="flex flex-col gap-3 border-t pt-4">
							<div className="flex gap-3">
								<Button
									className="flex-1"
									disabled={
										upsertTemplate.isPending ||
										(isEditing
											? !form.formState.isDirty
											: !form.formState.isValid)
									}
									type="submit"
								>
									{upsertTemplate.isPending
										? isEditing
											? "Saving..."
											: "Creating..."
										: isEditing
											? "Save Changes"
											: "Create Template"}
								</Button>
								<Button
									disabled={upsertTemplate.isPending}
									onClick={onClose}
									type="button"
									variant="outline"
								>
									Cancel
								</Button>
							</div>
							{isEditing && initialData?.id && (
								<Button
									className="w-full"
									disabled={deleteTemplate.isPending}
									onClick={() => setConfirmingDelete(true)}
									type="button"
									variant="destructive"
								>
									{deleteTemplate.isPending ? "Deleting..." : "Delete Template"}
								</Button>
							)}
						</div>
					</form>
				</Form>
				<ConfirmDialog
					confirmLabel="Delete"
					description="This template will be permanently deleted. This cannot be undone."
					onConfirm={() => {
						if (initialData?.id) deleteTemplate.mutate({ id: initialData.id });
					}}
					onOpenChange={setConfirmingDelete}
					open={confirmingDelete}
					title="Delete this template?"
					variant="destructive"
				/>
			</DialogContent>
		</Dialog>
	);
}
