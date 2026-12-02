import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("~/env", () => ({ env: { PY_API: "http://py" } }));

const { pyFetch } = await import("./py-api");

const fetchMock = vi.fn(async () => new Response());
vi.stubGlobal("fetch", fetchMock);

function lastCall() {
	const [url, init] = fetchMock.mock.lastCall as unknown as [
		string,
		RequestInit,
	];
	return { url, init, headers: new Headers(init.headers) };
}

afterEach(() => fetchMock.mockClear());

describe("pyFetch", () => {
	it("prefixes the sidecar URL and forwards the session cookie", async () => {
		await pyFetch("/x?y=1", { session: new Headers({ cookie: "s=abc" }) });
		const { url, headers } = lastCall();
		expect(url).toBe("http://py/x?y=1");
		expect(headers.get("Cookie")).toBe("s=abc");
	});

	it("JSON-encodes `json` and sets the Content-Type", async () => {
		await pyFetch("/x", { method: "POST", json: { a: 1 } });
		const { init, headers } = lastCall();
		expect(init.body).toBe('{"a":1}');
		expect(init.method).toBe("POST");
		expect(headers.get("Content-Type")).toBe("application/json");
	});

	it("passes a raw body through and lets the caller's signal win", async () => {
		const signal = new AbortController().signal;
		await pyFetch("/x", { body: "raw", signal });
		const { init, headers } = lastCall();
		expect(init.body).toBe("raw");
		expect(init.signal).toBe(signal);
		expect(headers.has("Content-Type")).toBe(false);
	});

	it("sets a default timeout when the caller gives no signal", async () => {
		await pyFetch("/x");
		expect(lastCall().init.signal).toBeInstanceOf(AbortSignal);
	});
});
