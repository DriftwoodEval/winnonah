import { toast } from "sonner";
import { useSessionState } from "~/hooks/use-session-state";
import {
	DEFAULT_HOME_WIDGETS,
	MAIN_HOME_PAGE_ID,
	type WidgetConfig,
} from "~/lib/layout/home-widgets";
import type { HomePage } from "~/lib/preferences";
import { api } from "~/trpc/react";

/**
 * The user's home pages: the main "Home" page plus any extra pages they saved,
 * each with its own widgets. The open page is remembered for the browser tab,
 * so coming back to the home page returns to it. Edits show right away and
 * save in the background.
 */
export function useHomePages() {
	const utils = api.useUtils();
	const { data: mainWidgets, isLoading: isLoadingMain } =
		api.users.getHomeWidgets.useQuery();
	const { data: extraPages = [], isLoading: isLoadingExtra } =
		api.users.getHomePages.useQuery();
	const [activeId, setActiveId, activeLoaded] = useSessionState<string>(
		"home-page",
		MAIN_HOME_PAGE_ID,
	);

	const { mutate: saveMainWidgets } = api.users.updateHomeWidgets.useMutation({
		onError: () => {
			toast.error("Could not save your home page");
			utils.users.getHomeWidgets.invalidate();
		},
	});
	const { mutate: saveExtraPages } = api.users.updateHomePages.useMutation({
		onError: () => {
			toast.error("Could not save your home pages");
			utils.users.getHomePages.invalidate();
		},
	});

	const setExtraPages = async (change: (pages: HomePage[]) => HomePage[]) => {
		// Cancel any in-flight fetch so it can't land after this optimistic
		// write and revert the pages back to the old value.
		await utils.users.getHomePages.cancel();
		const next = change(utils.users.getHomePages.getData() ?? []);
		utils.users.getHomePages.setData(undefined, next);
		saveExtraPages({ pages: next });
	};

	const mainPage: HomePage = {
		id: MAIN_HOME_PAGE_ID,
		name: "Home",
		widgets: mainWidgets ?? DEFAULT_HOME_WIDGETS,
	};
	const pages = [mainPage, ...extraPages];
	const activePage = pages.find((p) => p.id === activeId) ?? mainPage;

	const updateActivePage = (patch: Partial<Omit<HomePage, "id">>) =>
		setExtraPages((current) =>
			current.map((p) => (p.id === activePage.id ? { ...p, ...patch } : p)),
		);

	return {
		pages,
		activePage,
		isMainPage: activePage.id === MAIN_HOME_PAGE_ID,
		// With extra pages, wait for the remembered page so the main one doesn't flash.
		isLoading:
			isLoadingMain ||
			isLoadingExtra ||
			(extraPages.length > 0 && !activeLoaded),
		openPage: setActiveId,
		setWidgets: async (widgets: WidgetConfig[]) => {
			if (activePage.id !== MAIN_HOME_PAGE_ID) {
				await updateActivePage({ widgets });
				return;
			}
			await utils.users.getHomeWidgets.cancel();
			utils.users.getHomeWidgets.setData(undefined, widgets);
			saveMainWidgets({ widgets });
		},
		/** Saves the open page's widgets as a new page and opens it. */
		addPage: async (name: string) => {
			const page = {
				id: crypto.randomUUID(),
				name,
				widgets: activePage.widgets,
			};
			await setExtraPages((current) => [...current, page]);
			setActiveId(page.id);
		},
		renameActivePage: (name: string) => updateActivePage({ name }),
		deleteActivePage: async () => {
			const index = extraPages.findIndex((p) => p.id === activePage.id);
			await setExtraPages((current) =>
				current.filter((p) => p.id !== activePage.id),
			);
			setActiveId(MAIN_HOME_PAGE_ID);
			toast(`Deleted the ${activePage.name} page`, {
				action: {
					label: "Undo",
					onClick: () =>
						setExtraPages((current) => current.toSpliced(index, 0, activePage)),
				},
			});
		},
	};
}

export type HomePages = ReturnType<typeof useHomePages>;
