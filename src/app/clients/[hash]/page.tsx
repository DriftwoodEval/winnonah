import { Client } from "@components/client/Client";
import type { Metadata } from "next";
import { Suspense } from "react";
import { Guard } from "~/app/_components/layout/Guard";
import { logger } from "~/lib/logger";
import { auth } from "~/server/auth";
import { api, HydrateClient } from "~/trpc/server";

const log = logger.child({ module: "ClientPage" });

export const metadata: Metadata = {
	title: "Client Details",
};

export default async function Page({
	params,
}: {
	params: Promise<{ hash: string }>;
}) {
	const session = await auth();
	const parameters = await params;
	const hash = parameters.hash;

	log.info({ user: session?.user.email, hash }, "Viewing client");

	// Start the client's main queries on the server so the page doesn't wait
	// for the browser to ask. The inputs must match Client.tsx exactly.
	if (session) {
		void api.clients.getOne.prefetch({ column: "hash", value: hash });
		void api.insurances.getAll.prefetch();
	}

	return (
		<Guard>
			<HydrateClient>
				<div className="my-4 flex grow justify-center">
					<Suspense>
						<Client hash={hash} />
					</Suspense>
				</div>
			</HydrateClient>
		</Guard>
	);
}
