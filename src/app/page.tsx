import { HomePageContent } from "@components/home/HomePageContent";
import type { Metadata } from "next";
import { env } from "~/env";
import { auth } from "~/server/auth";
import { api, HydrateClient } from "~/trpc/server";
import { Guard } from "./_components/layout/Guard";

export const metadata: Metadata = {
	title: `Clients | ${env.NEXT_PUBLIC_APP_TITLE}`,
};

export default async function Home() {
	// Start the widget layout fetch on the server so the grid doesn't wait for
	// the browser to ask. Signed-out visitors get the login prompt instead.
	if (await auth()) {
		void api.users.getHomeWidgets.prefetch();
		void api.users.getHomePages.prefetch();
	}

	return (
		<Guard>
			<HydrateClient>
				<div className="flex h-[calc(100dvh-2.5rem)] w-full flex-col overflow-hidden">
					<HomePageContent />
				</div>
			</HydrateClient>
		</Guard>
	);
}
