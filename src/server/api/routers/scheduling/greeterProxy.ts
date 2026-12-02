import { z } from "zod";
import { env } from "~/env";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { pyFetch } from "~/server/py-api";

export const greeterProxyRouter = createTRPCRouter({
	getSchedule: protectedProcedure
		.input(z.object({ date: z.string() }).optional())
		.query(async ({ input }) => {
			const url = new URL(`${env.PY_API}/pyapi/greeter-proxy/schedule`);
			if (input?.date) url.searchParams.set("date", input.date);

			const response = await pyFetch(url);
			if (!response.ok) {
				const detail = (await response.text()).slice(0, 200);
				throw new Error(
					`Failed to fetch greeter schedule: ${response.status} ${detail}`.trim(),
				);
			}
			const data = (await response.json()) as {
				entries: { location: string; name: string; phone: string | null }[];
			};
			return data.entries;
		}),
});
