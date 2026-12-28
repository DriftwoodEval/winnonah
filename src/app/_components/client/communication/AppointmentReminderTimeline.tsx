"use client";

import { Skeleton } from "@ui/skeleton";
import { formatDistanceToNow } from "date-fns";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import { formatInBusinessTime } from "~/lib/utils";
import { api } from "~/trpc/react";

function formatPreview(
	template: string,
	appointmentTime: Date,
	officeName: string | null,
	clientPreferredName: string,
	officeLocationPhrase: string | null,
): string {
	return template
		.replace(/\$START_TIME/g, formatInBusinessTime(appointmentTime, "h:mm a"))
		.replace(/\$DATE/g, formatInBusinessTime(appointmentTime, "EEEE, MMMM d"))
		.replace(/\$CLIENT_FNAME/g, clientPreferredName)
		.replace(/\$OFFICE_NAME/g, officeName ?? "")
		.replace(/\$LOCATION/g, officeLocationPhrase ?? "");
}

function MessageSnippet({
	messageTemplate,
	appointmentTime,
	officeName,
	clientPreferredName,
	officeLocationPhrase,
}: {
	messageTemplate: string;
	appointmentTime: Date;
	officeName: string | null;
	clientPreferredName: string;
	officeLocationPhrase: string | null;
}) {
	const preview = formatPreview(
		messageTemplate,
		appointmentTime,
		officeName,
		clientPreferredName,
		officeLocationPhrase,
	);
	return (
		<p className="mt-0.5 line-clamp-3 font-mono text-[9px] leading-tight whitespace-pre-wrap text-muted-foreground/70">
			{preview}
		</p>
	);
}

export function AppointmentReminderTimeline({
	appointmentId,
}: {
	appointmentId: string;
}) {
	const { data, isLoading } = api.appointments.getReminderTimeline.useQuery(
		{
			appointmentId,
		},
		{ refetchInterval: POLL_INTERVAL_MS },
	);

	if (isLoading)
		return (
			<div className="space-y-1.5 px-1">
				<Skeleton className="h-3 w-3/4" />
				<Skeleton className="h-3 w-1/2" />
			</div>
		);

	const isEmpty = !data?.sent.length && !data?.pending.length;

	if (isEmpty)
		return (
			<p className="px-1 text-[10px] text-muted-foreground italic">
				No reminders sent or scheduled.
			</p>
		);

	const appointmentTime = data.appointmentTime;
	const officeName = data.officeName ?? null;
	const clientPreferredName = data.clientPreferredName ?? "";
	const officeLocationPhrase = data.officeLocationPhrase ?? null;

	return (
		<div className="relative ml-1 space-y-2 border-l border-border pl-3">
			{data.sent.map((item) => (
				<div
					className="relative"
					key={`sent-${item.templateId}-${item.sentAt.getTime()}`}
				>
					<span className="absolute top-1 -left-[17px] h-2 w-2 rounded-full bg-primary" />
					<p
						className="text-[10px] leading-tight font-medium"
						title={formatInBusinessTime(item.sentAt, "PPpp")}
					>
						Sent {formatDistanceToNow(item.sentAt, { addSuffix: true })}
					</p>
					<p className="text-[10px] leading-tight text-muted-foreground">
						{item.templateName}
					</p>
					<MessageSnippet
						appointmentTime={appointmentTime}
						clientPreferredName={clientPreferredName}
						messageTemplate={item.messageTemplate}
						officeLocationPhrase={officeLocationPhrase}
						officeName={officeName}
					/>
				</div>
			))}
			{data.pending.map((item) => {
				return (
					<div
						className="relative"
						key={`pending-${item.templateName}-${item.scheduledFor.getTime()}`}
					>
						<span
							className={`absolute top-1 -left-[17px] h-2 w-2 rounded-full border-2 bg-background ${item.condition ? "border-muted-foreground" : item.isOverdue ? "border-destructive" : "border-primary"}`}
						/>
						<p className="text-[10px] leading-tight font-medium">
							{item.isOverdue && appointmentTime > new Date() ? (
								<>
									<span
										className={`italic ${item.condition ? "text-muted-foreground" : "text-destructive"}`}
									>
										sending on next cycle
									</span>
									{item.condition && (
										<span className="ml-1 font-normal">({item.condition})</span>
									)}
								</>
							) : (
								<>
									{formatInBusinessTime(item.scheduledFor, "MMM d 'at' p")}
									{item.condition && (
										<span className="ml-1 font-normal">({item.condition})</span>
									)}
									{(item.holidayAdjusted || item.quietAdjusted) && (
										<span className="ml-1 font-normal italic">
											{item.holidayAdjusted
												? "(adj. for holiday)"
												: "(adj. for quiet hours)"}
										</span>
									)}
								</>
							)}
						</p>
						<p className={`text-[10px] leading-tight text-muted-foreground`}>
							{item.templateName}
						</p>
						<MessageSnippet
							appointmentTime={appointmentTime}
							clientPreferredName={clientPreferredName}
							messageTemplate={item.messageTemplate}
							officeLocationPhrase={officeLocationPhrase}
							officeName={officeName}
						/>
					</div>
				);
			})}
		</div>
	);
}
