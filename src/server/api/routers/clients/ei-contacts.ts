import { TRPCError } from "@trpc/server";
import { and, asc, eq, ne, or } from "drizzle-orm";
import { z } from "zod";
import { parseUsPhoneDigits } from "~/lib/utils";
import { diffValues, setAuditDetail } from "~/server/api/audit";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { clients, eiContacts } from "~/server/db/schema";

export const eiContactsRouter = createTRPCRouter({
	list: protectedProcedure.query(({ ctx }) => {
		return ctx.db.select().from(eiContacts).orderBy(asc(eiContacts.name));
	}),

	upsert: protectedProcedure
		.input(
			z.object({
				id: z.number().optional(),
				name: z.string().min(1, "Name is required"),
				phoneNumber: z.string(),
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
			const data = { name: input.name.trim(), phoneNumber: digits };

			// The name column collation is case-insensitive, so this also catches
			// "jane doe" vs "Jane Doe". A shared phone number is blocked too:
			// reminder replies are matched to a contact by phone number.
			const duplicate = await ctx.db.query.eiContacts.findFirst({
				where: and(
					or(
						eq(eiContacts.name, data.name),
						eq(eiContacts.phoneNumber, data.phoneNumber),
					),
					input.id ? ne(eiContacts.id, input.id) : undefined,
				),
			});
			if (duplicate) {
				throw new TRPCError({
					code: "CONFLICT",
					message:
						duplicate.name.toLowerCase() === data.name.toLowerCase()
							? `An EI contact named "${duplicate.name}" already exists.`
							: `"${duplicate.name}" already uses that phone number.`,
				});
			}

			if (input.id) {
				const existing = await ctx.db.query.eiContacts.findFirst({
					where: eq(eiContacts.id, input.id),
				});
				setAuditDetail(ctx, diffValues(existing ?? {}, data));

				ctx.logger.info(
					{ ...input, updatedBy: ctx.session.user.email },
					"Updating EI contact",
				);
				await ctx.db
					.update(eiContacts)
					.set(data)
					.where(eq(eiContacts.id, input.id));
				return { id: input.id, ...data };
			}

			ctx.logger.info(
				{ ...input, createdBy: ctx.session.user.email },
				"Creating EI contact",
			);
			const result = await ctx.db.insert(eiContacts).values(data);
			return { id: result[0].insertId, ...data };
		}),

	delete: protectedProcedure
		.input(z.object({ id: z.number() }))
		.mutation(async ({ ctx, input }) => {
			const existing = await ctx.db.query.eiContacts.findFirst({
				where: eq(eiContacts.id, input.id),
			});
			const linked = await ctx.db
				.select({ id: clients.id })
				.from(clients)
				.where(eq(clients.eiContactId, input.id));
			setAuditDetail(ctx, {
				deleted: existing ?? null,
				unlinkedClientIds: linked.map((c) => c.id),
			});

			ctx.logger.info(
				{ ...input, deletedBy: ctx.session.user.email },
				"Deleting EI contact",
			);
			// clients.eiContactId is ON DELETE SET NULL, so this just unlinks
			// any client that had this contact selected.
			await ctx.db.delete(eiContacts).where(eq(eiContacts.id, input.id));
		}),
});
