"use client";

import { Redact } from "@components/redaction/Redact";
import Link from "next/link";
import { POLL_INTERVAL_MS } from "~/lib/constants";
import { formatInBusinessTime } from "~/lib/utils";
import { api } from "~/trpc/react";
import { GoToSavedButton, PinDivider, useSavedPlace } from "./SavedPlace";

const TITLE = "DDS Records Sent";

/**
 * DDS replies faxed in the last 30 days, newest first, shown below the
 * requests waiting for approval so staff can check what went out. Rows can be
 * pinned like the rows of any issue list.
 */
export function DdsSentList() {
	const { data } = api.ddsQueue.listSent.useQuery(undefined, {
		refetchInterval: POLL_INTERVAL_MS,
	});
	const rows = data ?? [];
	const place = useSavedPlace(
		TITLE,
		rows.map((row) => ({ id: row.clientId, hash: row.clientHash })),
	);

	return (
		<div className="mt-4 border-t pt-4">
			<div className="mb-2 flex items-center justify-between gap-4">
				<h2 className="text-sm font-bold">
					Sent{" "}
					<span className="font-medium text-muted-foreground">
						({rows.length})
					</span>
				</h2>
				<GoToSavedButton place={place} />
			</div>
			{data && rows.length === 0 && (
				<p className="text-xs text-muted-foreground">
					Nothing sent in the last 30 days.
				</p>
			)}
			{rows.map((row, index) => (
				<div
					className="scroll-mt-12"
					key={row.id}
					ref={place.isSaved(row.clientHash) ? place.ref : null}
				>
					<div className="text-sm">
						<Link className="break-words" href={`/clients/${row.clientHash}`}>
							<Redact>{row.fullName}</Redact>{" "}
							<span className="text-muted-foreground">
								<Redact>{row.fileName ?? "Cover page only"}</Redact>
							</span>
						</Link>
						{row.sentAt && (
							<div className="text-xs text-muted-foreground">
								Sent {formatInBusinessTime(row.sentAt, "MM/dd/yy h:mm a")}
							</div>
						)}
					</div>
					<PinDivider
						index={index}
						isLast={index === rows.length - 1}
						name={row.fullName}
						place={place}
						row={{ id: row.clientId, hash: row.clientHash }}
						title={TITLE}
					/>
				</div>
			))}
		</div>
	);
}
