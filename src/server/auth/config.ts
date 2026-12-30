import { DrizzleAdapter } from "@auth/drizzle-adapter";
import type {
	MySqlDatabase,
	MySqlQueryResultHKT,
	PreparedQueryHKTBase,
} from "drizzle-orm/mysql-core";
import { and, eq } from "drizzle-orm/sql";
import { cookies } from "next/headers";
import type { DefaultSession, NextAuthConfig } from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import { env } from "~/env";
import type { PermissionsObject } from "~/lib/types";
import { hasPermission } from "~/lib/utils";
import {
	getImpersonationCookieId,
	IMPERSONATION_COOKIE,
} from "~/server/auth/impersonation";

import { db } from "~/server/db";
import type * as schema from "~/server/db/schema";
import {
	accounts,
	auditLogs,
	evaluators,
	invitations,
	roles,
	sessions,
	users,
	verificationTokens,
} from "~/server/db/schema";

/**
 * Module augmentation for `next-auth` types. Allows us to add custom properties to the `session`
 * object and keep type safety.
 *
 * @see https://next-auth.js.org/getting-started/typescript#module-augmentation
 */
declare module "next-auth" {
	interface Session extends DefaultSession {
		accessToken?: string;
		user: {
			id: string;
			accessToken?: string;
			refreshToken?: string;
			permissions: PermissionsObject;
			roleId?: number | null;
			isEvaluator?: boolean;
			hasEvaluatorDashboard?: boolean;
			clientFilters?: string;
			archived?: boolean | null;
			claimedReportFolder?: { name: string; id: string }[] | null;
			maxClaimedReports?: number | null;
			/** True when a permitted user is viewing the app as this user via the impersonation cookie. */
			isImpersonating?: boolean;
			/** The real signed-in user's id, set only while `isImpersonating` is true. */
			impersonatorId?: string | null;
			/** The real signed-in user's email, set only while `isImpersonating` is true. */
			impersonatorEmail?: string | null;
			/** The real signed-in user's own permissions, regardless of any active impersonation. */
			realPermissions: PermissionsObject;
		} & DefaultSession["user"];
	}

	interface User {
		permissions: PermissionsObject;
		roleId?: number | null;
		savedPlaces: string;
		archived?: boolean | null;
		claimedReportFolder?: { name: string; id: string }[] | null;
		maxClaimedReports?: number | null;
	}
}

/**
 * The adapter's types only accept Drizzle's driver-agnostic MySQL database, and
 * TypeScript does not treat the mysql2 one as assignable to it because their
 * query result types differ. The adapter works with either at runtime.
 */
const adapterDb = db as MySqlDatabase<
	MySqlQueryResultHKT,
	PreparedQueryHKTBase,
	typeof schema
>;

/**
 * Options for NextAuth.js used to configure adapters, providers, callbacks, etc.
 *
 * @see https://next-auth.js.org/configuration/options
 */
export const authConfig = {
	trustHost: true,
	providers: [
		GoogleProvider({
			clientId: process.env.AUTH_GOOGLE_ID,
			clientSecret: process.env.AUTH_GOOGLE_SECRET,
			authorization: {
				params: {
					hd: env.AUTH_GOOGLE_WORKSPACE_DOMAIN,
					access_type: "offline",
					response_type: "code",
					include_granted_scopes: "true",
					scope:
						"openid email profile https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.send",
				},
			},
		}),
	],
	pages: {
		signIn: "/login",
		error: "/auth/error",
	},
	session: {
		maxAge: 60 * 60 * 5, // 5 hours
		updateAge: 60 * 10, // 10 minutes
	},
	adapter: DrizzleAdapter(adapterDb, {
		usersTable: users,
		accountsTable: accounts,
		sessionsTable: sessions,
		verificationTokensTable: verificationTokens,
	}),
	events: {
		/**
		 * The "view as" cookie is app-set, not part of the NextAuth session, so
		 * it survives sign-out on its own. On a shared browser that leaves it
		 * pointing at whatever user the previous person was impersonating, and
		 * the next person to sign in inherits it if they also hold
		 * settings:impersonate.
		 */
		async signOut() {
			const store = await cookies();
			store.delete(IMPERSONATION_COOKIE);
		},
		/**
		 * Runs after the adapter has persisted a new user, so `user.id` is
		 * populated here, unlike in the `signIn` callback where it isn't yet
		 * for a first-time sign-in.
		 */
		async signIn({ user, isNewUser }) {
			if (!isNewUser || !user.email || !user.id) return;

			const invitation = await db.query.invitations.findFirst({
				where: and(
					eq(invitations.email, user.email),
					eq(invitations.status, "accepted"),
				),
			});
			if (!invitation) return;

			await db.insert(auditLogs).values({
				userId: user.id,
				userEmail: user.email,
				action: "invitation.accepted",
				detail: { invitationId: invitation.id, roleId: user.roleId ?? null },
				success: true,
			});
		},
	},
	callbacks: {
		async signIn({ user, account, profile }) {
			if (!user.email) return false;

			if (account?.provider === "google") {
				const googleProfile = profile as
					| { hd?: string; email_verified?: boolean }
					| undefined;

				// `hd` in the authorization request is only a client-side hint; Google
				// does not enforce it, so the returned profile must be checked here too.
				if (
					googleProfile?.hd !== env.AUTH_GOOGLE_WORKSPACE_DOMAIN ||
					googleProfile.email_verified !== true
				) {
					return false;
				}
			}

			const userInDb = await db.query.users.findFirst({
				where: eq(users.email, user.email),
			});

			if (userInDb?.archived) {
				return false;
			}
			if (account?.provider === "google" && user.id) {
				const existingAccount = await db.query.accounts.findFirst({
					where: and(
						eq(accounts.userId, user.id),
						eq(accounts.provider, "google"),
						eq(accounts.providerAccountId, account.providerAccountId),
					),
				});

				if (existingAccount) {
					await db
						.update(accounts)
						.set({
							access_token: account.access_token,
							refresh_token:
								account.refresh_token ?? existingAccount.refresh_token,
							scope: account.scope,
							expires_at: account.expires_at,
							token_type: account.token_type,
							id_token: account.id_token,
						})
						.where(eq(accounts.userId, existingAccount.userId));
				}
			}

			if (userInDb) {
				return true;
			}

			const invitation = await db.query.invitations.findFirst({
				where: and(
					eq(invitations.email, user.email ?? ""),
					eq(invitations.status, "pending"),
				),
			});

			const defaultRole = await db.query.roles.findFirst({
				where: eq(roles.isDefault, true),
			});

			if (invitation) {
				user.permissions = invitation.permissions as PermissionsObject;
				user.savedPlaces = invitation.savedPlaces as string;
				user.roleId = invitation.roleId ?? defaultRole?.id ?? null;

				await db
					.update(invitations)
					.set({
						status: "accepted",
						usedAt: new Date(),
					})
					.where(eq(invitations.id, invitation.id));
			} else {
				user.permissions = {};
				user.roleId = defaultRole?.id ?? null;
			}

			return true;
		},

		async session({ session, user }) {
			const impersonationCookieId = await getImpersonationCookieId();

			let realUserPermissions = (user.permissions as PermissionsObject) ?? {};
			if (user.roleId) {
				const role = await db.query.roles.findFirst({
					where: eq(roles.id, user.roleId),
				});
				if (role) {
					realUserPermissions = {
						...role.permissions,
						...user.permissions,
					};
				}
			}

			let approvedImpersonationTargetId: string | null = null;
			if (
				impersonationCookieId &&
				impersonationCookieId !== user.id &&
				hasPermission(realUserPermissions, "settings:impersonate")
			) {
				approvedImpersonationTargetId = impersonationCookieId;
			}

			const isImpersonating = !!approvedImpersonationTargetId;
			const targetUser = approvedImpersonationTargetId
				? ((await db.query.users.findFirst({
						where: eq(users.id, approvedImpersonationTargetId),
					})) ?? user)
				: user;

			// Google tokens are left off: this session is also served to the browser
			// at /api/auth/session. createTRPCContext adds them on the server.
			session.user.realPermissions = realUserPermissions;

			if (targetUser) {
				session.user.id = targetUser.id;
				session.user.name = targetUser.name;
				session.user.email = targetUser.email;
				session.user.image = targetUser.image;

				let effectivePermissions = realUserPermissions;
				if (isImpersonating) {
					effectivePermissions =
						(targetUser.permissions as PermissionsObject) ?? {};
					if (targetUser.roleId) {
						const role = await db.query.roles.findFirst({
							where: eq(roles.id, targetUser.roleId),
						});
						if (role) {
							effectivePermissions = {
								...role.permissions,
								...targetUser.permissions,
							};
						}
					}
				}
				session.user.permissions = effectivePermissions;
				session.user.roleId = targetUser.roleId;

				session.user.archived = targetUser.archived;
				session.user.claimedReportFolder = targetUser.claimedReportFolder;
				session.user.maxClaimedReports = targetUser.maxClaimedReports;

				const evaluatorProfile = await db.query.evaluators.findFirst({
					where: eq(evaluators.email, targetUser.email ?? ""),
					columns: { npi: true, evaluatorDashboard: true },
				});
				session.user.isEvaluator = !!evaluatorProfile;
				session.user.hasEvaluatorDashboard =
					evaluatorProfile?.evaluatorDashboard ?? false;

				session.user.isImpersonating =
					isImpersonating && targetUser.id === approvedImpersonationTargetId;
				session.user.impersonatorId = session.user.isImpersonating
					? user.id
					: null;
				session.user.impersonatorEmail = session.user.isImpersonating
					? user.email
					: null;
			}
			return session;
		},
	},
} satisfies NextAuthConfig;
