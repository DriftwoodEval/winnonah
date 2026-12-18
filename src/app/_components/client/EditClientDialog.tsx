"use client";

import {
	ResponsiveDialog,
	useResponsiveDialog,
} from "@components/shared/ResponsiveDialog";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@ui/button";
import { Checkbox } from "@ui/checkbox";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@ui/command";
import { DatePicker } from "@ui/date-picker";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@ui/form";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@ui/select";
import { subYears } from "date-fns";
import { Check, ChevronsUpDown, Pencil } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { useCheckPermission } from "~/hooks/use-check-permission";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import { logger } from "~/lib/logger";
import type { Client } from "~/lib/models";
import {
	cn,
	dateOnlyToLocalDate,
	earliestReminderDate,
	hasPermission,
	localDateToDateOnly,
} from "~/lib/utils";
import { api } from "~/trpc/react";
import { EiContactCombobox } from "./referral/EiContactCombobox";
import { InterpreterCombobox } from "./referral/InterpreterCombobox";

const formSchema = z
	.object({
		schoolDistrict: z.string(),
		highPriority: z.boolean(),
		autismStop: z.boolean(),
		alreadyDx: z.boolean(),
		pause: z.boolean(),
		babyNet: z.boolean(),
		eiContactId: z.number().nullable(),
		eiRemindersEnabled: z.boolean(),
		interpreterId: z.number().nullable(),
		interpreterRemindersEnabled: z.boolean(),
		adminReviewEnabled: z.boolean(),
		adminReviewRemindOn: z.string().nullable(),
		adminReviewRemindUser: z.string().nullable(),
	})
	.refine((v) => !v.adminReviewRemindOn || v.adminReviewRemindUser, {
		message: "Choose who the reminder goes to.",
		path: ["adminReviewRemindUser"],
	});

type ClientFormValues = z.infer<typeof formSchema>;

interface ClientFormProps {
	initialData?: Client;
	onSubmit: (values: ClientFormValues) => void;
	isLoading: boolean;
	onClose: () => void;
	showBabyNetCheckbox?: boolean;
	showEICheckbox?: boolean;
	showInterpreterFields?: boolean;
	initialAdminReviewEnabled?: boolean;
	initialAdminReviewRemindOn?: string | null;
	initialAdminReviewRemindUser?: string | null;
}

const log = logger.child({ module: "EditClientDialog" });

function ClientForm({
	initialData,
	onSubmit,
	isLoading,
	onClose,
	showBabyNetCheckbox = false,
	showEICheckbox = false,
	showInterpreterFields = false,
	initialAdminReviewEnabled = false,
	initialAdminReviewRemindOn = null,
	initialAdminReviewRemindUser = null,
}: ClientFormProps) {
	const { data: allSchoolDistricts } =
		api.evaluators.getAllSchoolDistricts.useQuery();

	const can = useCheckPermission();
	const canDistrict = can("clients:schooldistrict");
	const canPriority = can("clients:priority");
	const canBabyNet = can("clients:babynet");
	const canSetEiReminders = can("clients:ei-reminders");
	const canAutismStopDisable = can("clients:autismstop:disable");
	const canAlreadyDx = can("clients:alreadydx");
	const canPause = can("clients:pause");
	const canAdminReview = can("clients:admin:review");

	const { data: allUsers } = api.users.getAll.useQuery(
		{ archived: false },
		{ enabled: canAdminReview },
	);
	const reviewableUsers = useMemo(
		() =>
			(allUsers ?? []).filter(
				(u) =>
					u.permissions && hasPermission(u.permissions, "clients:admin:review"),
			),
		[allUsers],
	);

	const defaultValues = useMemo(() => {
		if (initialData) {
			return {
				schoolDistrict: initialData.schoolDistrict ?? "",
				highPriority: initialData.highPriority ?? false,
				autismStop: initialData.autismStop ?? false,
				alreadyDx: initialData.alreadyDx ?? false,
				pause: initialData.pause ?? false,
				babyNet: initialData.babyNet ?? false,
				eiContactId: initialData.eiContactId ?? null,
				eiRemindersEnabled: initialData.eiRemindersEnabled ?? false,
				interpreterId: initialData.interpreterId ?? null,
				interpreterRemindersEnabled:
					initialData.interpreterRemindersEnabled ?? false,
				adminReviewEnabled: initialAdminReviewEnabled,
				adminReviewRemindOn: initialAdminReviewRemindOn,
				adminReviewRemindUser: initialAdminReviewRemindUser,
			};
		}
	}, [
		initialData,
		initialAdminReviewEnabled,
		initialAdminReviewRemindOn,
		initialAdminReviewRemindUser,
	]);

	const form = useForm<ClientFormValues>({
		resolver: zodResolver(formSchema),
		defaultValues,
	});

	const [districtsOpen, setDistrictsOpen] = useState(false);

	return (
		<Form {...form}>
			<form className="space-y-6" onSubmit={form.handleSubmit(onSubmit)}>
				<FormField
					control={form.control}
					name="schoolDistrict"
					render={({ field }) => (
						<FormItem className="flex flex-col">
							<FormLabel>School District</FormLabel>
							<Popover
								modal
								onOpenChange={setDistrictsOpen}
								open={districtsOpen}
							>
								<PopoverTrigger asChild disabled={!canDistrict}>
									<FormControl>
										<Button
											className={cn(
												"w-xs justify-between",
												!field.value && "text-muted-foreground",
											)}
											role="combobox"
											variant="outline"
										>
											{field.value && allSchoolDistricts
												? allSchoolDistricts.find(
														(district) => district.fullName === field.value,
													)?.shortName ||
													field.value.replace(/ (County )?School District/, "")
												: "Select district"}
											<ChevronsUpDown className="opacity-50" />
										</Button>
									</FormControl>
								</PopoverTrigger>
								<PopoverContent className="w-xs p-0">
									<Command>
										<CommandInput
											className="h-9"
											placeholder="Search districts..."
										/>
										<CommandList>
											<CommandEmpty>No district found.</CommandEmpty>
											<CommandGroup>
												<CommandItem
													onSelect={() => {
														form.setValue("schoolDistrict", "Unknown", {
															shouldDirty: true,
															shouldValidate: true,
														});
														setDistrictsOpen(false);
													}}
													value="Unknown"
												>
													Unknown
													<Check
														className={cn(
															"ml-auto",
															field.value === "Unknown"
																? "opacity-100"
																: "opacity-0",
														)}
													/>
												</CommandItem>
												{allSchoolDistricts
													?.filter((district) => !district.isCharter)
													.map((district) => (
														<CommandItem
															key={district.id}
															onSelect={() => {
																form.setValue(
																	"schoolDistrict",
																	district.fullName,
																	{ shouldDirty: true, shouldValidate: true },
																);
																setDistrictsOpen(false);
															}}
															value={district.fullName}
														>
															{district.shortName ||
																district.fullName.replace(
																	/ (County )?School District/,
																	"",
																)}
															<Check
																className={cn(
																	"ml-auto",
																	district.fullName === field.value
																		? "opacity-100"
																		: "opacity-0",
																)}
															/>
														</CommandItem>
													))}
											</CommandGroup>
										</CommandList>
									</Command>
								</PopoverContent>
							</Popover>
							<FormMessage />
						</FormItem>
					)}
				/>

				<div className="space-y-4">
					<FormField
						control={form.control}
						name="highPriority"
						render={({ field }) => (
							<FormItem className="flex flex-row">
								<FormControl>
									<Checkbox
										checked={field.value}
										disabled={!canPriority}
										onCheckedChange={field.onChange}
									/>
								</FormControl>
								<div className="space-y-1 leading-none">
									<FormLabel>High Priority</FormLabel>
								</div>
							</FormItem>
						)}
					/>

					<FormField
						control={form.control}
						name="pause"
						render={({ field }) => (
							<FormItem className="flex flex-row">
								<FormControl>
									<Checkbox
										checked={field.value}
										disabled={!canPause}
										onCheckedChange={field.onChange}
									/>
								</FormControl>
								<div className="space-y-1 leading-none">
									<FormLabel>Pause Client</FormLabel>
									<FormDescription>
										Don't send records requests, questionnaires, or automated
										reminders to login to the portal, sign documents, or
										complete questionnaires.
									</FormDescription>
								</div>
							</FormItem>
						)}
					/>

					<FormField
						control={form.control}
						name="autismStop"
						render={({ field }) => (
							<FormItem className="flex flex-row">
								<FormControl>
									<Checkbox
										checked={field.value}
										disabled={!canAutismStopDisable && field.value}
										onCheckedChange={field.onChange}
									/>
								</FormControl>
								<div className="space-y-1 leading-none">
									<FormLabel>"Autism" in Records</FormLabel>
									<FormDescription>
										Show a popup warning on everyone's first few visits to this
										page and a persistent banner.
									</FormDescription>
								</div>
							</FormItem>
						)}
					/>

					<FormField
						control={form.control}
						name="alreadyDx"
						render={({ field }) => (
							<FormItem className="flex flex-row">
								<FormControl>
									<Checkbox
										checked={field.value}
										disabled={!canAlreadyDx}
										onCheckedChange={field.onChange}
									/>
								</FormControl>
								<div className="space-y-1 leading-none">
									<FormLabel>Already Diagnosed</FormLabel>
									<FormDescription>
										Show a warning banner on the client's page. Doesn't stop
										records requests, questionnaires, or reminders.
									</FormDescription>
								</div>
							</FormItem>
						)}
					/>

					{showBabyNetCheckbox && (
						<FormField
							control={form.control}
							name="babyNet"
							render={({ field }) => (
								<FormItem className="flex flex-row">
									<FormControl>
										<Checkbox
											checked={field.value}
											disabled={!canBabyNet}
											onCheckedChange={field.onChange}
										/>
									</FormControl>
									<div className="space-y-1 leading-none">
										<FormLabel>BabyNet</FormLabel>
										<FormDescription>
											Treat client as BabyNet, regardless of insurance on file.
										</FormDescription>
									</div>
								</FormItem>
							)}
						/>
					)}

					{showEICheckbox && (
						<FormField
							control={form.control}
							name="eiContactId"
							render={({ field }) => (
								<FormItem>
									<FormLabel>EI Contact</FormLabel>
									<EiContactCombobox
										disabled={!canSetEiReminders}
										onChange={field.onChange}
										value={field.value}
									/>
									<FormDescription>
										Reminders enabled below go to this contact's number instead
										of the client's normal phone number.
									</FormDescription>
									<FormMessage />
								</FormItem>
							)}
						/>
					)}

					{showEICheckbox && (
						<FormField
							control={form.control}
							name="eiRemindersEnabled"
							render={({ field }) => (
								<FormItem className="flex flex-row">
									<FormControl>
										<Checkbox
											checked={field.value}
											disabled={
												!canSetEiReminders || !form.watch("eiContactId")
											}
											onCheckedChange={field.onChange}
										/>
									</FormControl>
									<div className="space-y-1 leading-none">
										<FormLabel>EI Reminders Enabled</FormLabel>
										<FormDescription>
											Send templates marked "EI Reminder" (Settings &gt; People)
											to the EI contact above.
										</FormDescription>
									</div>
								</FormItem>
							)}
						/>
					)}

					{showInterpreterFields && (
						<FormField
							control={form.control}
							name="interpreterId"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Interpreter</FormLabel>
									<InterpreterCombobox
										clientLanguage={initialData?.language}
										disabled={!canSetEiReminders}
										onChange={field.onChange}
										value={field.value}
									/>
									<FormDescription>
										Reminders enabled below go to this interpreter's number
										instead of the client's normal phone number.
									</FormDescription>
									<FormMessage />
								</FormItem>
							)}
						/>
					)}

					{showInterpreterFields && (
						<FormField
							control={form.control}
							name="interpreterRemindersEnabled"
							render={({ field }) => (
								<FormItem className="flex flex-row">
									<FormControl>
										<Checkbox
											checked={field.value}
											disabled={
												!canSetEiReminders || !form.watch("interpreterId")
											}
											onCheckedChange={field.onChange}
										/>
									</FormControl>
									<div className="space-y-1 leading-none">
										<FormLabel>Interpreter Reminders Enabled</FormLabel>
										<FormDescription>
											Send templates marked "Interpreter Reminder" (Settings
											&gt; Reminders) to the interpreter above.
										</FormDescription>
									</div>
								</FormItem>
							)}
						/>
					)}

					{canAdminReview && (
						<FormField
							control={form.control}
							name="adminReviewEnabled"
							render={({ field }) => (
								<FormItem className="flex flex-row">
									<FormControl>
										<Checkbox
											checked={field.value}
											onCheckedChange={(checked) => {
												field.onChange(checked);
												if (checked) {
													form.setValue("adminReviewRemindOn", null, {
														shouldDirty: true,
													});
												}
											}}
										/>
									</FormControl>
									<div className="space-y-1 leading-none">
										<FormLabel>Admin Review</FormLabel>
										<FormDescription>
											Show the Admin Review tab on this client.
										</FormDescription>
									</div>
								</FormItem>
							)}
						/>
					)}

					{canAdminReview && (
						<FormField
							control={form.control}
							name="adminReviewRemindOn"
							render={({ field }) => (
								<FormItem>
									<DatePicker
										allowClear
										date={dateOnlyToLocalDate(field.value)}
										flexDirection="flex-row"
										id="admin-review-remind-on"
										label="Remind me on"
										minDate={dateOnlyToLocalDate(earliestReminderDate())}
										placeholder="Pick date"
										setDate={(date) => {
											field.onChange(localDateToDateOnly(date) ?? null);
											// A reminder date means the review is off until that day.
											if (date) {
												form.setValue("adminReviewEnabled", false, {
													shouldDirty: true,
												});
											}
										}}
									/>
									<FormDescription>
										{form.watch("adminReviewEnabled")
											? "Picking a date turns Admin Review off until that day."
											: "Admin Review turns on that day."}
									</FormDescription>
								</FormItem>
							)}
						/>
					)}

					{canAdminReview && form.watch("adminReviewRemindOn") && (
						<FormField
							control={form.control}
							name="adminReviewRemindUser"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Send reminder to</FormLabel>
									<Select
										disabled={reviewableUsers.length === 0}
										onValueChange={field.onChange}
										value={field.value ?? ""}
									>
										<FormControl>
											<SelectTrigger className="w-[200px]">
												<SelectValue placeholder="Assign reviewer..." />
											</SelectTrigger>
										</FormControl>
										<SelectContent>
											{reviewableUsers.map((u) => (
												<SelectItem key={u.id} value={u.email ?? ""}>
													{u.name ?? u.email}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									<FormMessage />
								</FormItem>
							)}
						/>
					)}
				</div>

				<div className="flex justify-end gap-2 pt-4">
					<Button onClick={onClose} type="button" variant="ghost">
						Cancel
					</Button>
					<Button disabled={isLoading || !form.formState.isDirty} type="submit">
						{isLoading ? "Saving..." : "Save Changes"}
					</Button>
				</div>
			</form>
		</Form>
	);
}

export function ClientEditButton({ client }: { client: Client }) {
	const dialog = useResponsiveDialog();
	const utils = api.useUtils();
	const can = useCheckPermission();
	const canAdminReview = can("clients:admin:review");

	const { data: reviewData } = api.adminReview.getByClientId.useQuery(
		client.id,
		{ refetchInterval: POLL_INTERVAL_MS, enabled: canAdminReview },
	);

	const BNAgeOutDate = subYears(new Date(), 3);

	const underBNAge =
		client && client.dob > (localDateToDateOnly(BNAgeOutDate) as string);

	const showEICheckbox =
		underBNAge || client.eiRemindersEnabled || !!client.eiContactId;

	// Interpreters only matter for clients whose language isn't English, or ones
	// who already have one selected.
	const showInterpreterFields =
		(!!client.language && client.language !== "English") ||
		client.interpreterRemindersEnabled ||
		!!client.interpreterId;

	const showBabyNetCheckbox =
		underBNAge &&
		!client.primaryInsurance?.toLowerCase().includes("babynet") &&
		!(client.secondaryInsurance ?? []).some((s) =>
			s.toLowerCase().includes("babynet"),
		);

	const updateClient = api.clients.update.useMutation({
		onSuccess: () => {
			toast.success("Client updated successfully!");
			utils.clients.getOne.invalidate();
			dialog.closeDialog();
		},
		onError: (error) => {
			toast.error("Failed to update client", {
				description: error.message,
				duration: 10000,
			});
			log.error(error, "Failed to update client");
		},
	});

	const updateAutismStop = api.clients.autismStop.useMutation({
		onSuccess: () => {
			utils.clients.getOne.invalidate();
		},
		onError: (error) => {
			toast.error("Failed to update autism stop", {
				description: String(error.message),
				duration: 10000,
			});
			log.error(error, "Failed to update autism stop");
		},
	});

	const setAdminReviewEnabled = api.adminReview.setEnabled.useMutation({
		onSuccess: () => {
			utils.adminReview.getByClientId.invalidate(client.id);
			utils.adminReview.getClaimHistory.invalidate({ clientId: client.id });
		},
		onError: (error) => {
			toast.error("Failed to update admin review", {
				description: error.message,
			});
		},
	});

	function onEditSubmit(values: ClientFormValues) {
		const autismStopChanged = values.autismStop !== client.autismStop;

		const updatedValues = {
			clientId: client.id,
			schoolDistrict: values.schoolDistrict,
			pause: values.pause,
			alreadyDx: values.alreadyDx,
			highPriority: values.highPriority,
			babyNet: values.babyNet,
			eiContactId: values.eiContactId,
			eiRemindersEnabled: values.eiRemindersEnabled,
			interpreterId: values.interpreterId,
			interpreterRemindersEnabled: values.interpreterRemindersEnabled,
		};

		updateClient.mutate(updatedValues);

		if (autismStopChanged) {
			updateAutismStop.mutate({
				clientId: client.id,
				autismStop: values.autismStop,
			});
		}

		const remindOn = values.adminReviewEnabled
			? null
			: values.adminReviewRemindOn;
		const remindUserEmail = remindOn ? values.adminReviewRemindUser : null;
		const savedRemindUser =
			reviewData?.remindUserEmail ?? reviewData?.claimedUserEmail ?? null;
		if (
			canAdminReview &&
			(values.adminReviewEnabled !== (reviewData?.enabled ?? false) ||
				remindOn !== (reviewData?.remindOn ?? null) ||
				(remindOn && remindUserEmail !== savedRemindUser))
		) {
			setAdminReviewEnabled.mutate({
				clientId: client.id,
				enabled: values.adminReviewEnabled,
				remindOn,
				remindUserEmail,
			});
		}
	}

	const trigger = <Pencil className="cursor-pointer" size={16} />;

	return (
		<ResponsiveDialog
			open={dialog.open}
			setOpen={dialog.setOpen}
			title="Edit Client"
			trigger={trigger}
		>
			<ClientForm
				initialAdminReviewEnabled={reviewData?.enabled ?? false}
				initialAdminReviewRemindOn={reviewData?.remindOn ?? null}
				initialAdminReviewRemindUser={
					reviewData?.remindUserEmail ?? reviewData?.claimedUserEmail ?? null
				}
				initialData={client}
				isLoading={
					updateClient.isPending ||
					updateAutismStop.isPending ||
					setAdminReviewEnabled.isPending
				}
				onClose={dialog.closeDialog}
				onSubmit={onEditSubmit}
				showBabyNetCheckbox={showBabyNetCheckbox}
				showEICheckbox={showEICheckbox}
				showInterpreterFields={showInterpreterFields}
			/>
		</ResponsiveDialog>
	);
}
