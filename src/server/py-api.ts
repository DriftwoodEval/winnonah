// Calls to the Python API give up after 60 seconds, so a stalled sidecar shows
// as a prompt error instead of waiting out undici's 5 minute headers timeout.
// A caller's own `signal` takes precedence.
const PY_API_TIMEOUT_MS = 60_000;

// For calls known to run for minutes (whole-Drive scans, rematching every
// client, waiting on a cron run): `signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS)`.
export const PY_API_LONG_TIMEOUT_MS = 5 * 60_000;

export const pyFetch = (url: string | URL, init?: RequestInit) =>
	fetch(url, { signal: AbortSignal.timeout(PY_API_TIMEOUT_MS), ...init });
