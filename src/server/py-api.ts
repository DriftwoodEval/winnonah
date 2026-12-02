import { env } from "~/env";

// Calls to the Python API give up after 60 seconds, so a stalled sidecar shows
// as a prompt error instead of waiting out undici's 5 minute headers timeout.
// A caller's own `signal` takes precedence.
const PY_API_TIMEOUT_MS = 60_000;

// For calls known to run for minutes (whole-Drive scans, rematching every
// client, waiting on a cron run): `signal: AbortSignal.timeout(PY_API_LONG_TIMEOUT_MS)`.
export const PY_API_LONG_TIMEOUT_MS = 5 * 60_000;

interface PyFetchInit extends RequestInit {
	// The incoming request's headers. Its session cookie is forwarded, since
	// the sidecar authenticates every call as the signed-in user.
	session?: Headers;
	// Sent as a JSON body with the matching Content-Type.
	json?: unknown;
}

// `path` starts with "/" and may carry a query string.
export function pyFetch(
	path: string,
	{ session, json, ...init }: PyFetchInit = {},
) {
	const headers = new Headers(init.headers);
	if (session) headers.set("Cookie", session.get("cookie") ?? "");
	if (json !== undefined) headers.set("Content-Type", "application/json");
	return fetch(`${env.PY_API}${path}`, {
		signal: AbortSignal.timeout(PY_API_TIMEOUT_MS),
		...init,
		headers,
		body: json !== undefined ? JSON.stringify(json) : init.body,
	});
}
