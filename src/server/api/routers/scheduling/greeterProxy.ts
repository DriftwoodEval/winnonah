import { z } from "zod";
import { fetchWithCache } from "~/lib/cache";
import { formatInBusinessTime } from "~/lib/utils";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { pyFetch } from "~/server/py-api";

const SCHEDULE_CACHE_TTL_SECONDS = 60;

export const greeterProxyRouter = createTRPCRouter({
	getSchedule: protectedProcedure
		.input(z.object({ date: z.string() }).optional())
		.query(async ({ ctx, input }) => {
			// Reading the Google Sheet takes about 2 seconds, so a shared copy is
			// served while a fresh one loads in the background. A missing date means
			// today, so the key uses today's business date to avoid serving
			// yesterday's entries after midnight.
			const date =
				input?.date ?? formatInBusinessTime(new Date(), "yyyy-MM-dd");

			return fetchWithCache(
				ctx,
				`greeter:schedule:${date}`,
				async () => {
					const params = new URLSearchParams();
					if (input?.date) params.set("date", input.date);

					const response = await pyFetch(
						`/pyapi/greeter-proxy/schedule?${params}`,
					);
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
				},
				SCHEDULE_CACHE_TTL_SECONDS,
			);
		}),
});
