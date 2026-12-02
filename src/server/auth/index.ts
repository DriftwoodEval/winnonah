import { eq } from "drizzle-orm";
import NextAuth, { type Session } from "next-auth";
import { cache } from "react";
import { db } from "~/server/db";
import { accounts } from "~/server/db/schema";

import { authConfig } from "./config";

const { auth: uncachedAuth, handlers, signIn, signOut } = NextAuth(authConfig);

const auth = cache(uncachedAuth);

/**
 * Adds the user's Google tokens to a server-side session, for code that calls
 * Google as the user. The session callback leaves them off, since that object
 * is also served to the browser at /api/auth/session. session.user.id is the
 * viewed-as user while impersonating, so Google calls act as that user.
 */
async function withGoogleTokens(session: Session) {
	const account = await db.query.accounts.findFirst({
		where: eq(accounts.userId, session.user.id),
		columns: { access_token: true, refresh_token: true },
	});
	session.user.accessToken = account?.access_token ?? undefined;
	session.user.refreshToken = account?.refresh_token ?? undefined;
	return session;
}

export { auth, handlers, signIn, signOut, withGoogleTokens };
