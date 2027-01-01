"use client";

import { Tabs, TabsList, TabsTrigger } from "@ui/tabs";
import type { HomePages } from "~/hooks/use-home-pages";

/** Switches between the user's home pages. Hidden until they save a second one. */
export function HomePageTabs({ homePages }: { homePages: HomePages }) {
	const { pages, activePage, openPage } = homePages;
	if (pages.length < 2) return null;

	return (
		<Tabs onValueChange={openPage} value={activePage.id}>
			<TabsList
				aria-label="Home pages"
				className="justify-start overflow-x-auto"
			>
				{pages.map((page) => (
					<TabsTrigger className="flex-none px-3" key={page.id} value={page.id}>
						{page.name}
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	);
}
