import { logger } from "~/lib/logger";
import { getNoTextHoliday } from "~/lib/no-text-holidays";

const MAX_RATE_LIMIT_RETRIES = 3;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(response: Response, attempt: number): number {
	const retryAfter = response.headers.get("Retry-After");
	if (retryAfter) {
		const seconds = Number(retryAfter);
		if (!Number.isNaN(seconds)) return seconds * 1000;
	}
	// Exponential backoff with jitter as a fallback: ~500ms, ~1s, ~2s.
	return 500 * 2 ** attempt + Math.random() * 250;
}

// Quo allows about 10 requests per second per API key. Request starts are
// spaced this far apart so bursts (e.g. many day-ahead clients at once) queue
// instead of hitting 429s. The spacing is per server process.
const MIN_REQUEST_SPACING_MS = 120;
let nextSlot = 0;

async function waitForSlot(): Promise<void> {
	const now = Date.now();
	const slot = Math.max(now, nextSlot);
	nextSlot = slot + MIN_REQUEST_SPACING_MS;
	if (slot > now) await sleep(slot - now);
}

async function timedFetch(
	url: string,
	message: string,
	options?: RequestInit,
): Promise<Response> {
	const start = Date.now();
	const endpoint = new URL(url).pathname;
	try {
		for (let attempt = 0; ; attempt++) {
			await waitForSlot();
			const response = await fetch(url, options);
			if (response.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) {
				return response;
			}
			const delay = retryDelayMs(response, attempt);
			logger.warn(
				{ external_api: "quo", endpoint, attempt, delay_ms: delay },
				"Quo API rate limited, retrying",
			);
			await sleep(delay);
		}
	} finally {
		logger.debug(
			{ duration_ms: Date.now() - start, external_api: "quo", endpoint },
			message,
		);
	}
}

export async function getQuoUsers(apiKey: string) {
	const response = await timedFetch(
		"https://api.quo.com/v1/users",
		"Fetch Quo users",
		{
			headers: {
				Authorization: apiKey,
			},
		},
	);

	if (!response.ok) {
		const errorData = (await response.json()) as { message?: string };
		throw new Error(errorData.message || "Failed to fetch users");
	}

	const data = (await response.json()) as {
		data: {
			id: string;
			firstName?: string;
			lastName?: string;
			email?: string;
		}[];
	};

	const numbersResponse = await timedFetch(
		"https://api.quo.com/v1/phone-numbers",
		"Fetch Quo numbers",
		{
			headers: {
				Authorization: apiKey,
			},
		},
	);

	if (!numbersResponse.ok) {
		throw new Error("Failed to fetch phone numbers");
	}

	const numbersData = (await numbersResponse.json()) as {
		data: {
			id: string;
			number: string;
			userId?: string;
			sharedWith?: { userId: string }[];
		}[];
	};

	return data.data.map((user) => {
		const userNumber = numbersData.data.find(
			(n) =>
				n.userId === user.id || n.sharedWith?.some((s) => s.userId === user.id),
		);
		return {
			id: user.id,
			name:
				`${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() ||
				user.email ||
				user.id,
			phone: userNumber?.number ?? "",
		};
	});
}

export type TimelineEvent = {
	id: string;
	type: "message" | "call";
	direction: "incoming" | "outgoing";
	text?: string;
	duration?: number;
	status: string;
	createdAt: string;
	userId?: string;
};

export async function getMessages(
	apiKey: string,
	phoneNumberId: string,
	participantPhone: string,
): Promise<TimelineEvent[]> {
	const params = new URLSearchParams();
	params.append("phoneNumberId", phoneNumberId);
	params.append("participants", participantPhone);

	const response = await timedFetch(
		`https://api.quo.com/v1/messages?${params}`,
		"Fetch Quo messages",
		{
			headers: { Authorization: apiKey },
		},
	);

	if (!response.ok) {
		const errorData = (await response.json()) as { message?: string };
		throw new Error(errorData.message || "Failed to fetch messages");
	}

	const data = (await response.json()) as {
		data: {
			id: string;
			text?: string;
			direction: "incoming" | "outgoing";
			status: string;
			createdAt: string;
			userId?: string;
		}[];
	};

	return data.data.map((m) => ({
		id: m.id,
		type: "message",
		direction: m.direction,
		text: m.text,
		status: m.status,
		createdAt: m.createdAt,
		userId: m.userId,
	}));
}

export async function getRecentMessages(
	apiKey: string,
	phoneNumberId: string,
	participantPhone: string,
	limit = 3,
): Promise<TimelineEvent[]> {
	const params = new URLSearchParams();
	params.append("phoneNumberId", phoneNumberId);
	params.append("participants", participantPhone);
	params.append("maxResults", String(limit));

	const response = await timedFetch(
		`https://api.quo.com/v1/messages?${params}`,
		"Fetch recent Quo messages",
		{
			headers: { Authorization: apiKey },
		},
	);

	if (!response.ok) {
		const errorData = (await response.json()) as { message?: string };
		throw new Error(errorData.message || "Failed to fetch recent messages");
	}

	const data = (await response.json()) as {
		data: {
			id: string;
			text?: string;
			direction: "incoming" | "outgoing";
			status: string;
			createdAt: string;
			userId?: string;
		}[];
	};

	// Quo returns messages newest-first; reverse to chronological order.
	return data.data
		.map((m) => ({
			id: m.id,
			type: "message" as const,
			direction: m.direction,
			text: m.text,
			status: m.status,
			createdAt: m.createdAt,
			userId: m.userId,
		}))
		.toReversed();
}

export async function getCalls(
	apiKey: string,
	phoneNumberId: string,
	participantPhone: string,
): Promise<TimelineEvent[]> {
	const params = new URLSearchParams();
	params.append("phoneNumberId", phoneNumberId);
	params.append("participants", participantPhone);

	const response = await timedFetch(
		`https://api.quo.com/v1/calls?${params}`,
		"Fetch Quo calls",
		{
			headers: { Authorization: apiKey },
		},
	);

	if (!response.ok) {
		const errorData = (await response.json()) as { message?: string };
		throw new Error(errorData.message || "Failed to fetch calls");
	}

	const data = (await response.json()) as {
		data: {
			id: string;
			direction: "incoming" | "outgoing";
			status: string;
			createdAt: string;
			duration?: number;
			userId?: string;
		}[];
	};

	return data.data.map((c) => ({
		id: c.id,
		type: "call",
		direction: c.direction,
		duration: c.duration,
		status: c.status,
		createdAt: c.createdAt,
		userId: c.userId,
	}));
}

export async function getContactTimeline(
	apiKey: string,
	phoneNumberId: string,
	participantPhone: string,
): Promise<TimelineEvent[]> {
	const [messages, calls] = await Promise.all([
		getMessages(apiKey, phoneNumberId, participantPhone),
		getCalls(apiKey, phoneNumberId, participantPhone),
	]);

	return [...messages, ...calls].sort(
		(a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
	);
}

export async function sendMessage(
	apiKey: string,
	phoneNumberId: string,
	to: string,
	message: string,
	userId?: string,
) {
	const holiday = getNoTextHoliday();
	if (holiday) {
		throw new Error(`Texts are not sent on ${holiday}.`);
	}

	const response = await timedFetch(
		"https://api.quo.com/v1/messages",
		"Send Quo message",
		{
			method: "POST",
			headers: {
				Authorization: apiKey,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				content: message,
				from: phoneNumberId,
				to: [to],
				userId: userId,
			}),
		},
	);

	if (!response.ok) {
		const errorData = (await response.json()) as { message?: string };
		throw new Error(errorData.message || "Failed to send message");
	}

	return response.json();
}
