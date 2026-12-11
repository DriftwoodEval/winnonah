"use client";

import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Fragment } from "react";
import {
	DATE_PRESET_ROWS,
	type DateRange,
	NO_RANGE,
	resolveRange,
} from "~/lib/date-range";

/**
 * Preset buttons plus from/to dates. A preset rolls with the calendar; editing
 * a date turns it into a fixed range that starts from the dates it showed.
 */
export function DateRangeFields({
	range,
	onChange,
}: {
	range: DateRange;
	onChange: (range: DateRange) => void;
}) {
	const shown = resolveRange(range);
	return (
		<div className="flex flex-col gap-2">
			<div className="grid grid-cols-[3rem_repeat(3,minmax(0,1fr))] items-center gap-1">
				{DATE_PRESET_ROWS.map((row) => (
					<Fragment key={row.label}>
						<span className="text-xs text-muted-foreground">{row.label}</span>
						{row.slots.map((slot, i) =>
							slot ? (
								<Button
									key={slot.id}
									onClick={() =>
										onChange(
											range.preset === slot.id
												? NO_RANGE
												: { from: "", to: "", preset: slot.id },
										)
									}
									size="xs"
									type="button"
									variant={range.preset === slot.id ? "default" : "outline"}
								>
									{slot.label}
								</Button>
							) : (
								// biome-ignore lint/suspicious/noArrayIndexKey: fixed empty slot
								<span key={i} />
							),
						)}
					</Fragment>
				))}
			</div>
			<Label className="flex flex-col items-start gap-1 text-xs font-normal text-muted-foreground">
				From
				<Input
					className="h-8"
					max={shown.to || undefined}
					onChange={(e) => onChange({ from: e.target.value, to: shown.to })}
					type="date"
					value={shown.from}
				/>
			</Label>
			<Label className="flex flex-col items-start gap-1 text-xs font-normal text-muted-foreground">
				To
				<Input
					className="h-8"
					min={shown.from || undefined}
					onChange={(e) => onChange({ from: shown.from, to: e.target.value })}
					type="date"
					value={shown.to}
				/>
			</Label>
		</div>
	);
}
