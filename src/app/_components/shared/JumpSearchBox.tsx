import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/tooltip";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { useJumpSearch } from "~/hooks/use-jump-search";
import { cn } from "~/lib/utils";

type JumpSearchBoxProps = ReturnType<typeof useJumpSearch>["boxProps"] & {
	// Drops the padding, ctrl+f hint, and fixed width, so this fits in a
	// single-row header next to other controls.
	compact?: boolean;
};

// Search input with match count and previous/next buttons. Enter jumps to the
// next match, Shift+Enter to the previous one.
export function JumpSearchBox({
	value,
	onChange,
	matchCount,
	matchIndex,
	minLength,
	isPending,
	onNext,
	onPrev,
	inputRef,
	compact,
}: JumpSearchBoxProps) {
	const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") {
			e.currentTarget.blur();
			return;
		}
		if (e.key !== "Enter") return;
		e.preventDefault();
		if (e.shiftKey) {
			onPrev();
		} else {
			onNext();
		}
	};

	const isTooShort = value.trim().length > 0 && value.trim().length < minLength;

	const input = (
		<Input
			className={compact ? "h-8 min-w-0 flex-1" : "h-7 w-48"}
			onChange={(e) => onChange(e.target.value)}
			onKeyDown={handleKeyDown}
			placeholder={compact ? "Find client..." : "Find client... (ctrl+f)"}
			ref={inputRef}
			value={value}
		/>
	);

	return (
		<div
			className={cn(
				"flex min-w-0 flex-1 items-center gap-1",
				!compact && "px-4 py-2",
			)}
		>
			<Search className="size-4 shrink-0 text-muted-foreground" />
			{compact ? (
				input
			) : (
				<Tooltip>
					<TooltipTrigger asChild>{input}</TooltipTrigger>
					<TooltipContent>
						Enter for next match, Shift+Enter for previous
					</TooltipContent>
				</Tooltip>
			)}
			{value && (
				<>
					<span className="text-sm whitespace-nowrap text-muted-foreground">
						{isTooShort
							? `${minLength}+ chars`
							: isPending
								? "Searching…"
								: matchCount > 0
									? `${matchIndex + 1} of ${matchCount}`
									: "No matches"}
					</span>
					<Button
						aria-label="Previous match"
						disabled={matchCount === 0 || isPending}
						onClick={onPrev}
						size="icon-sm"
						variant="ghost"
					>
						<ChevronUp className="size-4" />
					</Button>
					<Button
						aria-label="Next match"
						disabled={matchCount === 0 || isPending}
						onClick={onNext}
						size="icon-sm"
						variant="ghost"
					>
						<ChevronDown className="size-4" />
					</Button>
					<Button
						aria-label="Clear search"
						onClick={() => onChange("")}
						size="icon-sm"
						variant="ghost"
					>
						<X className="size-4" />
					</Button>
				</>
			)}
		</div>
	);
}
