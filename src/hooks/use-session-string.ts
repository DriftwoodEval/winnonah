"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * A string kept in sessionStorage, so it survives switching tabs or pages but
 * not closing the browser tab. Reads after mount to avoid a hydration mismatch.
 */
export function useSessionString(key: string, initial: string) {
	const [value, setValue] = useState(initial);
	const [loaded, setLoaded] = useState(false);

	useEffect(() => {
		try {
			const saved = sessionStorage.getItem(key);
			if (saved !== null) setValue(saved);
		} catch {
			// Storage can be blocked; the value then lasts until the page unmounts.
		}
		setLoaded(true);
	}, [key]);

	const set = useCallback(
		(next: string) => {
			setValue(next);
			try {
				sessionStorage.setItem(key, next);
			} catch {
				// See above.
			}
		},
		[key],
	);

	// `loaded` is false until the saved value has been read, so a caller can hold
	// back anything that depends on it instead of flashing the initial value.
	return [value, set, loaded] as const;
}
