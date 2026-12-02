import type { Session, User } from "next-auth";
import { describe, expect, it, vi } from "vitest";

// Every lookup the session callback could make. The account row carries
// tokens, so the test fails if the callback ever starts reading it again.
const SECRET = "secret-google-token";
const findFirst = vi.fn(async () => ({
	id: "u2",
	email: "target@example.com",
	permissions: {},
	roleId: null,
	access_token: SECRET,
	refresh_token: SECRET,
}));
const query = new Proxy({}, { get: () => ({ findFirst }) });

vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/db", () => ({ db: { query } }));
vi.mock("@auth/drizzle-adapter", () => ({ DrizzleAdapter: () => ({}) }));
vi.mock("next-auth/providers/google", () => ({ default: () => ({}) }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
const impersonation = vi.hoisted(() => ({ cookieId: null as string | null }));
vi.mock("~/server/auth/impersonation", () => ({
	IMPERSONATION_COOKIE: "view-as",
	getImpersonationCookieId: async () => impersonation.cookieId,
}));

const { authConfig } = await import("./config");

async function sessionFor(user: Partial<User>) {
	const session = await authConfig.callbacks.session({
		session: { user: {}, expires: "" },
		user: { id: "u1", email: "me@example.com", permissions: {}, ...user },
	} as unknown as Parameters<typeof authConfig.callbacks.session>[0]);
	return session as Session;
}

function expectNoTokens(session: Session) {
	expect(session.accessToken).toBeUndefined();
	expect(session.user.accessToken).toBeUndefined();
	expect(session.user.refreshToken).toBeUndefined();
	expect(JSON.stringify(session)).not.toContain(SECRET);
}

// The session object is served to the browser at /api/auth/session.
describe("session callback", () => {
	it("leaves Google tokens out of the session", async () => {
		impersonation.cookieId = null;
		expectNoTokens(await sessionFor({}));
	});

	it("leaves Google tokens out while impersonating", async () => {
		impersonation.cookieId = "u2";
		const session = await sessionFor({
			permissions: { "settings:impersonate": true },
		});
		expect(session.user.isImpersonating).toBe(true);
		expectNoTokens(session);
	});
});
