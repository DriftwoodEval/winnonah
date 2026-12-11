import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNotNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { parseUsPhoneDigits } from "~/lib/utils";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { clients, interpreters } from "~/server/db/schema";

// Trims, drops blanks, and removes repeats ignoring case ("spanish" vs "Spanish").
function cleanLanguages(languages: string[]) {
	const seen = new Set<string>();
	return languages
		.map((l) => l.trim())
		.filter((l) => {
			const key = l.toLowerCase();
			if (!l || seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}

export const interpretersRouter = createTRPCRouter({
	list: protectedProcedure.query(({ ctx }) => {
		return ctx.db.select().from(interpreters).orderBy(asc(interpreters.name));
	}),

	// Every language already on a client or an interpreter, for suggestions
	// when adding an interpreter.
	languageOptions: protectedProcedure.query(async ({ ctx }) => {
		const [clientRows, interpreterRows] = await Promise.all([
			ctx.db
				.selectDistinct({ language: clients.language })
				.from(clients)
				.where(isNotNull(clients.language)),
			ctx.db.select({ languages: interpreters.languages }).from(interpreters),
		]);
		const all = [
			...clientRows.map((r) => r.language ?? ""),
			...interpreterRows.flatMap((r) => r.languages),
		];
		return cleanLanguages(all).sort((a, b) => a.localeCompare(b));
	}),

	upsert: protectedProcedure
		.input(
			z.object({
				id: z.number().optional(),
				name: z.string().min(1, "Name is required"),
				phoneNumber: z.string(),
				languages: z.array(z.string()),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const digits = parseUsPhoneDigits(input.phoneNumber);
			if (!digits) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Phone number must be a valid 10-digit US number.",
				});
			}
			const languages = cleanLanguages(input.languages);
			if (languages.length === 0) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Add at least one language.",
				});
			}
			const data = { name: input.name.trim(), phoneNumber: digits, languages };

			// The name column collation is case-insensitive, so this also catches
			// "jane doe" vs "Jane Doe". A shared phone number is blocked too:
			// reminder replies are matched to a contact by phone number.
			const duplicate = await ctx.db.query.interpreters.findFirst({
				where: and(
					or(
						eq(interpreters.name, data.name),
						eq(interpreters.phoneNumber, data.phoneNumber),
					),
					input.id ? ne(interpreters.id, input.id) : undefined,
				),
			});
			if (duplicate) {
				throw new TRPCError({
					code: "CONFLICT",
					message:
						duplicate.name.toLowerCase() === data.name.toLowerCase()
							? `An interpreter named "${duplicate.name}" already exists.`
							: `"${duplicate.name}" already uses that phone number.`,
				});
			}

			if (input.id) {
				const existing = await ctx.db.query.interpreters.findFirst({
					where: eq(interpreters.id, input.id),
				});
				setAuditDetail(ctx, diffValues(existing ?? {}, data));

				ctx.logger.info(
					{ ...input, updatedBy: ctx.session.user.email },
					"Updating interpreter",
				);
				await ctx.db
					.update(interpreters)
					.set(data)
					.where(eq(interpreters.id, input.id));
				return { id: input.id, ...data };
			}

			ctx.logger.info(
				{ ...input, createdBy: ctx.session.user.email },
				"Creating interpreter",
			);
			const result = await ctx.db.insert(interpreters).values(data);
			return { id: result[0].insertId, ...data };
		}),

	delete: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.interpreters.findFirst({
				where: eq(interpreters.id, input.id),
			});
			const linked = await ctx.db
				.select({ id: clients.id })
				.from(clients)
				.where(eq(clients.interpreterId, input.id));
			setAuditDetail(ctx, {
				deleted: existing ?? null,
				unlinkedClientIds: linked.map((c) => c.id),
			});

			ctx.logger.info(
				{ ...input, deletedBy: ctx.session.user.email },
				"Deleting interpreter",
			);
			// clients.interpreterId is ON DELETE SET NULL, so this just unlinks
			// any client that had this interpreter selected.
			await ctx.db.delete(interpreters).where(eq(interpreters.id, input.id));
		}),
});
