"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * State kept in sessionStorage as JSON, so it survives switching tabs or pages
 * but not closing the browser tab. Reads after mount to avoid a hydration
 * mismatch. `loaded` is false until the saved value has been read, so a caller
 * can hold back anything that depends on it instead of flashing `initial`.
 */
export function useSessionState<T>(key: string, initial: T) {
	const [value, setValue] = useState(initial);
	const [loaded, setLoaded] = useState(false);

	useEffect(() => {
		try {
			const saved = sessionStorage.getItem(key);
			if (saved !== null) setValue(JSON.parse(saved) as T);
		} catch {
			// Storage can be blocked or hold unreadable text; keep `initial`.
		}
		setLoaded(true);
	}, [key]);

	const set = useCallback(
		(next: T) => {
			setValue(next);
			try {
				sessionStorage.setItem(key, JSON.stringify(next));
			} catch {
				// Storage can be blocked; the value then lasts until unmount.
			}
		},
		[key],
	);

	return [value, set, loaded] as const;
}
