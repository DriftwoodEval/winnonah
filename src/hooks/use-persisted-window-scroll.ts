"use client";

import { useEffect, useState } from "react";

const STORAGE_PREFIX = "persisted-window-scroll:";

// Delays (ms) at which the saved offset is re-applied while layout settles.
const SCROLL_ATTEMPTS = [0, 100, 300, 600, 1000];

/**
 * Persists the page's vertical scroll position to sessionStorage and restores
 * it once `ready` is true (the content that sets the page height has loaded).
 * Scrolls made during restoration are not saved, so they can't overwrite the
 * saved offset. For a scrollable element use `usePersistedScroll` instead.
 */
export function usePersistedWindowScroll(key: string, ready: boolean) {
	const storageKey = STORAGE_PREFIX + key;
	const [isRestoring, setIsRestoring] = useState(true);

	useEffect(() => {
		if (isRestoring) return;
		const handleScroll = () => {
			sessionStorage.setItem(storageKey, window.scrollY.toString());
		};
		window.addEventListener("scroll", handleScroll);
		return () => window.removeEventListener("scroll", handleScroll);
	}, [isRestoring, storageKey]);

	useEffect(() => {
		if (!ready || !isRestoring) return;
		const saved = sessionStorage.getItem(storageKey);
		if (!saved) {
			setIsRestoring(false);
			return;
		}
		const target = Number.parseInt(saved, 10);
		const timeoutIds = SCROLL_ATTEMPTS.map((delay, index) =>
			setTimeout(() => {
				window.scrollTo(0, target);
				if (index === SCROLL_ATTEMPTS.length - 1) setIsRestoring(false);
			}, delay),
		);
		return () => {
			for (const id of timeoutIds) clearTimeout(id);
		};
	}, [ready, isRestoring, storageKey]);
}
