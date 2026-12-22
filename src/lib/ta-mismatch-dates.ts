import { groupBy } from "es-toolkit/array";
import { z } from "zod";
import type { ClientMismatches, TaMismatch } from "~/lib/ta-mismatches";

/** Staff cancelling an appointment in the EMR, from the scheduling helper. */
const CANCELLED_IN_EMR = "schedulingHelper.markAppointmentCancelled";

/**
 * Audit log actions that can make the two sides differ. What the import itself
 * writes to the EMR is not here, because that makes them match.
 */
export const TA_MISMATCH_ACTIONS = [
	"python.appointments.addedInTa",
	"python.appointments.changedInTa",
	"python.appointments.returnedInTa",
	"python.client.returnedInTa",
	CANCELLED_IN_EMR,
];

export type MismatchAuditRow = {
	action: string;
	clientId: number | null;
	detail: unknown;
	createdAt: Date;
};

const detailSchema = z.object({
	appointmentId: z.string().optional(),
	changes: z.record(z.string(), z.unknown()).default({}),
});

/** What an audit row did to one mismatch, or null when it isn't what made it differ. */
function describeCause(
	{ action, detail }: MismatchAuditRow,
	mismatch: TaMismatch,
): string | null {
	const changes = detailSchema.safeParse(detail).data?.changes ?? {};
	const isTaOnly = mismatch.category === "taOnly";
	if (action === CANCELLED_IN_EMR) {
		const statusDiffers = mismatch.fields.some((f) => f.name === "cancelled");
		return statusDiffers ? "Cancelled in the EMR" : null;
	}
	if (action.endsWith(".addedInTa")) return "Added in TA";
	if (action.endsWith(".returnedInTa")) return "Back in TA";
	// An appointment only in TherapyAppointment is a mismatch once it isn't cancelled there.
	if (isTaOnly) return "cancelled" in changes ? "Restored in TA" : null;
	const isCause = mismatch.fields.some((field) => field.name in changes);
	return isCause ? "Changed in TA" : null;
}

/**
 * Adds when each mismatch last changed, from audit rows in the order they were
 * logged. Removals already have their date from ta_record. A mismatch that is
 * older than the tracking of TherapyAppointment's changes stays without one.
 */
export function addMismatchDates(
	clients: ClientMismatches[],
	auditRows: MismatchAuditRow[],
): ClientMismatches[] {
	const rowsByKey = groupBy(auditRows, (row) => {
		const appointmentId = detailSchema.safeParse(row.detail).data
			?.appointmentId;
		return appointmentId ?? `client-${row.clientId}`;
	});
	return clients.map((client) => ({
		...client,
		mismatches: client.mismatches.map((mismatch) => {
			if (mismatch.category !== "taOnly" && mismatch.category !== "different") {
				return mismatch;
			}
			const key =
				mismatch.key === "client" ? `client-${client.clientId}` : mismatch.key;
			for (const row of (rowsByKey[key] ?? []).toReversed()) {
				const label = describeCause(row, mismatch);
				if (label) return { ...mismatch, change: { label, at: row.createdAt } };
			}
			return mismatch;
		}),
	}));
}
