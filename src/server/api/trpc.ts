/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import { initTRPC, TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import superjson from "superjson";
import { ZodError } from "zod";
import { invalidateIssueLists } from "~/lib/cache";
import { redis } from "~/lib/integrations/redis";
import { logger } from "~/lib/logger";
import type { PermissionId, PermissionsObject } from "~/lib/types";
import {
	formatError,
	hasPermission,
	hasPermissionOrBabyNetLimited,
} from "~/lib/utils";
import {
	type AuditDetailBox,
	extractClientId,
	serializeAuditInput,
} from "~/server/api/audit";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { accounts, auditLogs } from "~/server/db/schema";

export type Context = Awaited<ReturnType<typeof createTRPCContext>>;
/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 *
 * This helper generates the "internals" for a tRPC context. The API handler and RSC clients each
 * wrap this and provides the required context.
 *
 * @see https://trpc.io/docs/server/context
 */
export const createTRPCContext = async (opts: { headers: Headers }) => {
	const session = await auth();
	// The Google tokens stay server-side, so they are attached here instead of
	// in the session callback. session.user.id is the viewed-as user while
	// impersonating, so Google calls act as that user.
	if (session) {
		const account = await db.query.accounts.findFirst({
			where: eq(accounts.userId, session.user.id),
			columns: { access_token: true, refresh_token: true },
		});
		session.user.accessToken = account?.access_token ?? undefined;
		session.user.refreshToken = account?.refresh_token ?? undefined;
	}

	return {
		db,
		session,
		redis,
		logger: logger.child({ module: "api" }),
		...opts,
	};
};

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get typesafety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */
const t = initTRPC.context<typeof createTRPCContext>().create({
	transformer: superjson,
	sse: {
		ping: {
			enabled: true,
			intervalMs: 20_000,
		},
	},
	errorFormatter({ shape, error }) {
		return {
			...shape,
			message: formatError(shape.message),
			data: {
				...shape.data,
				zodError:
					error.cause instanceof ZodError ? error.cause.flatten() : null,
			},
		};
	},
});

/**
 * Create a server-side caller.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

const SLOW_PROCEDURE_MS = 500;

/**
 * Middleware for logging and timing procedure execution.
 * Also adds an artificial delay in development to catch unwanted waterfalls.
 */
const loggerMiddleware = t.middleware(async ({ next, path, ctx }) => {
	const start = Date.now();

	if (t._config.isDev) {
		// artificial delay in dev
		const waitMs = Math.floor(Math.random() * 400) + 100;
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}

	const procedureLogger = ctx.logger.child({
		path,
		user: ctx.session?.user?.email ?? ctx.session?.user?.id ?? "anonymous",
		...(ctx.session?.user?.isImpersonating && {
			impersonatedBy:
				ctx.session.user.impersonatorEmail ?? ctx.session.user.impersonatorId,
		}),
	});

	const result = await next({
		ctx: {
			logger: procedureLogger,
			elapsed: () => Date.now() - start,
		},
	});

	const durationMs = Date.now() - start;
	if (!result.ok) {
		procedureLogger.error(
			{ error: result.error, duration_ms: durationMs },
			"query failed",
		);
	} else if (durationMs > SLOW_PROCEDURE_MS) {
		procedureLogger.warn({ duration_ms: durationMs }, "slow procedure");
	}

	return result;
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = t.procedure.use(loggerMiddleware);

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = t.procedure
	.use(loggerMiddleware)
	.use(({ ctx, next }) => {
		if (!ctx.session?.user) {
			throw new TRPCError({ code: "UNAUTHORIZED" });
		}
		return next({
			ctx: {
				// infers the `session` as non-nullable
				session: { ...ctx.session, user: ctx.session.user },
			},
		});
	})
	.use(async ({ ctx, next, path, type, getRawInput }) => {
		// A mutation that replaces a whole stored object can call
		// `setAuditDetail` with a computed diff (see `diffValues`); this box is
		// the same object reference throughout the call, so the assignment is
		// visible here after `next()` resolves.
		const auditDetail: AuditDetailBox = { value: undefined, set: false };

		// Resolved before the mutation runs, since a delete removes the related
		// row that some paths look the client up through.
		let rawInput: unknown;
		let clientId: number | null = null;
		if (type === "mutation") {
			try {
				rawInput = await getRawInput().catch(() => undefined);
				clientId = await extractClientId(ctx.db, path, rawInput);
			} catch (err) {
				ctx.logger.error({ err }, "Failed to resolve audit client");
			}
		}

		const result = await next({ ctx: { auditDetail } });

		if (type !== "mutation") return result;

		// Any write can change what an /issues list shows.
		if (result.ok) await invalidateIssueLists(ctx);

		try {
			await ctx.db.insert(auditLogs).values({
				userId: ctx.session.user.id,
				userEmail: ctx.session.user.email ?? "",
				impersonatedBy: ctx.session.user.isImpersonating
					? (ctx.session.user.impersonatorEmail ??
						ctx.session.user.impersonatorId ??
						null)
					: null,
				action: path,
				clientId,
				detail: auditDetail.set
					? (auditDetail.value ?? null)
					: serializeAuditInput(rawInput),
				success: result.ok,
				errorMessage: result.ok ? null : result.error.message,
			});
		} catch (err) {
			ctx.logger.error({ err }, "Failed to write audit log");
		}

		return result;
	});

/**
 * Helper to check if a user has a specific permission or set of permissions.
 * Throws a TRPCError with code "UNAUTHORIZED" if any permissions are missing.
 */
export function assertPermission(
	user: { permissions: PermissionsObject },
	permission: PermissionId | PermissionId[],
) {
	const permissions = Array.isArray(permission) ? permission : [permission];
	const missingPermissions = permissions.filter(
		(p) => !hasPermission(user.permissions, p),
	);

	if (missingPermissions.length > 0) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: `You don't have permission to ${missingPermissions.join(", ")}`,
		});
	}
}

/**
 * A protectedProcedure that also requires one or more permissions, checked before
 * the input is parsed and the handler runs. Prefer this to calling assertPermission
 * in the handler; use assertPermission only when the requirement depends on the
 * input or on what the handler loads.
 */
export const permissionProcedure = (
	permission: PermissionId | PermissionId[],
) =>
	protectedProcedure.use(({ ctx, next }) => {
		assertPermission(ctx.session.user, permission);
		return next();
	});

/**
 * Like assertPermission, but also passes for clients:referral:babynet-limited
 * holders when the client is BabyNet (see isBabyNetInsurance in ~/lib/utils).
 */
export function assertPermissionOrBabyNetLimited(
	user: { permissions: PermissionsObject },
	permission: PermissionId,
	client: Parameters<typeof hasPermissionOrBabyNetLimited>[2],
) {
	if (!hasPermissionOrBabyNetLimited(user.permissions, permission, client)) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: `You don't have permission to ${permission}`,
		});
	}
}
