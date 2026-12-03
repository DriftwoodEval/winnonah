"use client";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@ui/dropdown-menu";
import { type LucideIcon, MoreHorizontal } from "lucide-react";
import { cn } from "~/lib/utils";

export type BlockAction = {
	label: string;
	icon: LucideIcon;
	run: () => void;
	hoverClass: string;
};

/**
 * Action buttons pinned to the bottom right of a calendar block. Wide blocks
 * show one icon button per action; blocks narrower than 80px fold them into a
 * "..." menu. The block must be a `@container/appt` container. With
 * `hoverOnly`, the block must also be a `group`, and the buttons appear on
 * hover.
 */
export function BlockActions({
	actions,
	hoverOnly = false,
}: {
	actions: BlockAction[];
	hoverOnly?: boolean;
}) {
	if (actions.length === 0) return null;
	return (
		<div
			className={cn(
				"absolute right-0.5 bottom-0.5",
				hoverOnly && "hidden group-hover:block has-[[data-state=open]]:block",
			)}
			onPointerDown={(e) => e.stopPropagation()}
		>
			<div className="flex gap-0.5 @max-[80px]/appt:hidden">
				{actions.map((a) => (
					<button
						aria-label={a.label}
						className={cn(
							"rounded-sm bg-background/80 p-0.5 text-muted-foreground",
							a.hoverClass,
						)}
						key={a.label}
						onClick={(e) => {
							e.stopPropagation();
							a.run();
						}}
						type="button"
					>
						<a.icon className="h-3 w-3" />
					</button>
				))}
			</div>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						aria-label="Appointment actions"
						className="hidden rounded-sm bg-background/80 p-0.5 text-muted-foreground hover:text-foreground @max-[80px]/appt:block"
						onClick={(e) => e.stopPropagation()}
						type="button"
					>
						<MoreHorizontal className="h-3 w-3" />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
					{actions.map((a) => (
						<DropdownMenuItem key={a.label} onSelect={a.run}>
							<a.icon className="h-3.5 w-3.5" />
							{a.label}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
