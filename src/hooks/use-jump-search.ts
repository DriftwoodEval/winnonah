import { debounce } from "es-toolkit/function";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	fuzzyNameRowMatches,
	nameSearchWords,
} from "~/lib/clients/name-search";

const MIN_LENGTH = 3;
const DEBOUNCE_MS = 300;

// Client-name search that jumps between matches instead of filtering the list.
// Pair it with JumpSearchBox (props come from `boxProps`) and scroll to
// `currentIndex` (an index into `items`) when it changes.
export function useJumpSearch<T>(items: T[], getName: (item: T) => string) {
	const [term, setTerm] = useState("");
	const [debouncedTerm, setDebouncedTerm] = useState("");
	const [matchIndex, setMatchIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);

	// Callers pass an inline getName; reading it through a ref keeps the match
	// list stable between renders.
	const getNameRef = useRef(getName);
	getNameRef.current = getName;

	// Debounced so intermediate text like "sm" doesn't scroll somewhere
	// unrelated to where "smith" ends up.
	const debouncedSet = useMemo(
		() => debounce((value: string) => setDebouncedTerm(value), DEBOUNCE_MS),
		[],
	);

	const onChange = (value: string) => {
		setTerm(value);
		setMatchIndex(0);
		if (value.trim().length < MIN_LENGTH) {
			debouncedSet.cancel();
			setDebouncedTerm("");
		} else {
			debouncedSet(value);
		}
	};

	const isPending =
		term.trim().length >= MIN_LENGTH &&
		term.trim().toLowerCase() !== debouncedTerm.trim().toLowerCase();

	// Item indices whose name matches, in list order.
	const matches = useMemo(() => {
		const words = nameSearchWords(debouncedTerm.trim());
		if (debouncedTerm.trim().length < MIN_LENGTH || words.length === 0) {
			return [];
		}
		const indices: number[] = [];
		items.forEach((item, index) => {
			if (fuzzyNameRowMatches(words, getNameRef.current(item))) {
				indices.push(index);
			}
		});
		return indices;
	}, [items, debouncedTerm]);

	// A new term starts over at the first match.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the debounced term changes
	useEffect(() => {
		setMatchIndex(0);
	}, [debouncedTerm]);

	// Clamp so a list that shrinks under the cursor still lands on a match.
	const safeMatchIndex = Math.min(matchIndex, Math.max(matches.length - 1, 0));
	const step = (delta: number) => {
		if (matches.length === 0) return;
		setMatchIndex((safeMatchIndex + delta + matches.length) % matches.length);
	};

	return {
		inputRef,
		currentIndex: matches[safeMatchIndex] as number | undefined,
		boxProps: {
			value: term,
			onChange,
			matchCount: matches.length,
			matchIndex: safeMatchIndex,
			minLength: MIN_LENGTH,
			isPending,
			onNext: () => step(1),
			onPrev: () => step(-1),
			inputRef,
		},
	};
}
