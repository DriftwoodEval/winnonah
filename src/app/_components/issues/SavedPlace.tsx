"use client";

import { Button } from "@ui/button";
import { Separator } from "@ui/separator";
import { MapIcon, Pin, PinOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { api } from "~/trpc/react";

interface PlaceRow {
	id: number;
	hash: string;
}

/**
 * The user's pinned row ("saved place") in a list. The saved place is stored
 * per user under a key made from the list title ("DDS Records Sent" becomes
 * "ddsRecordsSent"). When the pinned client leaves the list, the pin moves to
 * the row now at its old position.
 */
export function useSavedPlace(title: string, rows: PlaceRow[]) {
	const utils = api.useUtils();
	const ref = useRef<HTMLDivElement>(null);
	const key = title
		.split(" ")
		.map((word, index) =>
			index === 0
				? word.toLowerCase()
				: word.replace(/^[a-z]/, (letter) => letter.toUpperCase()),
		)
		.join("");

	const { data: savedPlaces } = api.users.getSavedPlaces.useQuery();
	const saved = savedPlaces?.[key];
	const savedHash = saved?.hash;
	const savedIndex =
		typeof saved === "object" && saved !== null ? saved.index : undefined;

	const { mutate: update } = api.users.updateSavedPlaces.useMutation({
		onSuccess: () => utils.users.getSavedPlaces.invalidate(),
	});
	const { mutate: remove } = api.users.deleteSavedPlace.useMutation({
		onSuccess: () => utils.users.getSavedPlaces.invalidate(),
	});

	useEffect(() => {
		if (!key || !savedHash || rows.length === 0) return;
		if (rows.some((row) => row.hash === savedHash)) return;

		const fallbackIndex =
			savedIndex !== undefined ? Math.min(savedIndex - 1, rows.length - 1) : 0;
		const fallback = rows[fallbackIndex];
		if (fallback) {
			update({
				key,
				clientId: fallback.id,
				hash: fallback.hash,
				index: fallbackIndex,
			});
		}
	}, [rows, key, savedHash, savedIndex, update]);

	return {
		key,
		savedHash,
		/** Attach to the saved row so "Go to saved" can scroll to it. */
		ref,
		isSaved: (hash: string) => Boolean(key && savedHash === hash),
		scrollToSaved: () => ref.current?.scrollIntoView({ behavior: "smooth" }),
		save: (row: PlaceRow, index: number) =>
			update({ key, clientId: row.id, hash: row.hash, index }),
		clear: () => remove({ key }),
	};
}

export type SavedPlace = ReturnType<typeof useSavedPlace>;

export function GoToSavedButton({ place }: { place: SavedPlace }) {
	if (!place.key || !place.savedHash) return null;
	return (
		<Button
			aria-label="Scroll to saved client"
			className="text-xs font-medium text-muted-foreground"
			onClick={place.scrollToSaved}
			size="sm"
			type="button"
			variant="ghost"
		>
			<MapIcon className="h-3 w-3" />
			<span className="hidden sm:block">Go to saved</span>
		</Button>
	);
}

/**
 * The line under a row. On the saved row it is the pin marker (click to
 * unpin); on any other row except the last it is a divider you click to pin
 * the row above.
 */
export function PinDivider({
	place,
	title,
	row,
	name,
	index,
	isLast,
}: {
	place: SavedPlace;
	title: string;
	row: PlaceRow;
	name: string;
	index: number;
	isLast: boolean;
}) {
	if (place.isSaved(row.hash)) {
		return (
			<button
				aria-label={`Remove ${name} as saved client for ${title}`}
				className="group relative flex w-full cursor-pointer items-center py-2"
				onClick={place.clear}
				type="button"
			>
				<Separator className="my-2 flex-1 rounded bg-secondary data-[orientation=horizontal]:h-1" />
				<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-secondary px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
					<PinOff className="h-4 w-4" />
				</div>
			</button>
		);
	}
	if (isLast) return null;
	return (
		<button
			aria-label={`Set ${name} as saved client for ${title}`}
			className="group relative flex w-full cursor-pointer items-center py-2"
			onClick={() => place.save(row, index)}
			type="button"
		>
			<Separator className="flex-1" />
			<div className="pointer-events-none absolute top-1/2 right-0 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted px-2 py-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus:opacity-100">
				<Pin className="h-4 w-4" />
			</div>
		</button>
	);
}
