"use client";

import { Button } from "@ui/button";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { Separator } from "@ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/tooltip";
import { ArrowDown, ArrowUp, Settings, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useCheckPermission } from "~/hooks/use-check-permission";
import type { HomePages } from "~/hooks/use-home-pages";
import {
	getWidgetDefaults,
	HOME_WIDGET_DEFS,
	WIDGET_CATEGORY_LABELS,
	type WidgetCategory,
	type WidgetConfig,
} from "~/lib/layout/home-widgets";
import { HOME_PAGE_NAME_MAX, MAX_HOME_PAGES } from "~/lib/preferences";

interface HomeWidgetsEditorProps {
	/** The main page keeps its non-removable widgets; extra pages can drop any. */
	isMainPage: boolean;
	widgets: WidgetConfig[];
	onChange: (widgets: WidgetConfig[]) => void;
}

function HomeWidgetsEditor({
	isMainPage,
	widgets,
	onChange,
}: HomeWidgetsEditorProps) {
	const can = useCheckPermission();

	const availableToAdd = HOME_WIDGET_DEFS.filter(
		(def) =>
			!widgets.some((w) => w.id === def.id) &&
			(def.permission === null || can(def.permission)),
	);

	const addWidget = (id: string) => {
		onChange([...widgets, { id, ...getWidgetDefaults(id) }]);
	};

	const canRemove = (id: string) =>
		!isMainPage || defFor(id)?.removable !== false;

	const removeWidget = (id: string) => {
		onChange(widgets.filter((w) => w.id !== id));
	};

	const moveWidget = (id: string, dir: -1 | 1) => {
		const idx = widgets.findIndex((w) => w.id === id);
		if (idx === -1) return;
		const next = idx + dir;
		if (next < 0 || next >= widgets.length) return;
		const updated = [...widgets];
		const tmp = updated[idx];
		updated[idx] = updated[next] as WidgetConfig;
		updated[next] = tmp as WidgetConfig;
		onChange(updated);
	};

	const updateWidget = (
		id: string,
		patch: Partial<Pick<WidgetConfig, "cols" | "rows">>,
	) => {
		onChange(widgets.map((w) => (w.id === id ? { ...w, ...patch } : w)));
	};

	const labelFor = (id: string) =>
		HOME_WIDGET_DEFS.find((d) => d.id === id)?.label ?? id;

	const defFor = (id: string) => HOME_WIDGET_DEFS.find((d) => d.id === id);

	return (
		<div className="space-y-3">
			<p className="text-sm font-medium">Widgets</p>

			<div className="space-y-2">
				{widgets.map((w, idx) => (
					<div className="rounded-md border bg-muted/40 p-2" key={w.id}>
						<div className="mb-2 flex items-center justify-between gap-2">
							<span className="flex-1 text-sm font-medium">
								{labelFor(w.id)}
							</span>
							<div className="flex items-center gap-0.5">
								<Button
									disabled={idx === 0}
									onClick={() => moveWidget(w.id, -1)}
									size="icon-sm"
									variant="ghost"
								>
									<ArrowUp className="h-3 w-3" />
								</Button>
								<Button
									disabled={idx === widgets.length - 1}
									onClick={() => moveWidget(w.id, 1)}
									size="icon-sm"
									variant="ghost"
								>
									<ArrowDown className="h-3 w-3" />
								</Button>
								{canRemove(w.id) && (
									<Button
										onClick={() => removeWidget(w.id)}
										size="icon-sm"
										variant="ghost"
									>
										<X className="h-3 w-3" />
									</Button>
								)}
							</div>
						</div>
						<div className="flex items-center gap-4 text-xs text-muted-foreground">
							<div className="flex items-center gap-1">
								<span>W:</span>
								<Button
									className="h-5 w-5"
									disabled={w.cols <= 1}
									onClick={() => updateWidget(w.id, { cols: w.cols - 1 })}
									size="icon-sm"
									variant="outline"
								>
									−
								</Button>
								<span className="w-3 text-center text-foreground">
									{w.cols}
								</span>
								<Button
									className="h-5 w-5"
									disabled={w.cols >= 4}
									onClick={() => updateWidget(w.id, { cols: w.cols + 1 })}
									size="icon-sm"
									variant="outline"
								>
									+
								</Button>
							</div>
							{defFor(w.id)?.sizing !== "content" && (
								<div className="flex items-center gap-1">
									<span>H:</span>
									<Button
										className="h-5 w-5"
										disabled={w.rows <= 1}
										onClick={() => updateWidget(w.id, { rows: w.rows - 1 })}
										size="icon-sm"
										variant="outline"
									>
										−
									</Button>
									<span className="w-3 text-center text-foreground">
										{w.rows}
									</span>
									<Button
										className="h-5 w-5"
										disabled={w.rows >= 4}
										onClick={() => updateWidget(w.id, { rows: w.rows + 1 })}
										size="icon-sm"
										variant="outline"
									>
										+
									</Button>
								</div>
							)}
						</div>
					</div>
				))}
			</div>

			{availableToAdd.length > 0 && (
				<>
					<Separator />
					<p className="text-xs text-muted-foreground">Add widgets</p>
					{(Object.keys(WIDGET_CATEGORY_LABELS) as WidgetCategory[]).map(
						(cat) => {
							const defs = availableToAdd.filter((d) => d.category === cat);
							if (defs.length === 0) return null;
							return (
								<div className="space-y-1" key={cat}>
									<p className="px-2 text-xs font-medium text-muted-foreground">
										{WIDGET_CATEGORY_LABELS[cat]}
									</p>
									{defs.map((def) => (
										<Button
											className="w-full justify-start font-normal"
											key={def.id}
											onClick={() => addWidget(def.id)}
											type="button"
											variant="ghost"
										>
											<span className="text-muted-foreground">+</span>
											{def.label}
										</Button>
									))}
								</div>
							);
						},
					)}
				</>
			)}
		</div>
	);
}

/** Save, rename and delete pages, then edit the widgets of the open page. */
export function HomePagesEditor({ homePages }: { homePages: HomePages }) {
	const {
		pages,
		activePage,
		isMainPage,
		setWidgets,
		addPage,
		renameActivePage,
		deleteActivePage,
	} = homePages;
	const [newName, setNewName] = useState("");
	// The main page is stored separately and doesn't count toward the limit.
	const atLimit = pages.length - 1 >= MAX_HOME_PAGES;

	const handleAdd = (event: React.FormEvent) => {
		event.preventDefault();
		const name = newName.trim();
		if (!name) return;
		addPage(name);
		setNewName("");
	};

	const handleRename = (input: HTMLInputElement) => {
		const name = input.value.trim();
		if (!name) {
			input.value = activePage.name;
			return;
		}
		if (name !== activePage.name) renameActivePage(name);
	};

	return (
		<div className="space-y-3">
			{!isMainPage && (
				<div className="space-y-1.5">
					<Label htmlFor="home-page-name">Page name</Label>
					<div className="flex items-center gap-2">
						<Input
							defaultValue={activePage.name}
							id="home-page-name"
							key={activePage.id}
							maxLength={HOME_PAGE_NAME_MAX}
							onBlur={(e) => handleRename(e.currentTarget)}
							onKeyDown={(e) => {
								if (e.key === "Enter") e.currentTarget.blur();
							}}
						/>
						<Button
							aria-label={`Delete the ${activePage.name} page`}
							onClick={deleteActivePage}
							size="icon"
							type="button"
							variant="ghost"
						>
							<Trash2 className="h-4 w-4" />
						</Button>
					</div>
				</div>
			)}
			<form className="space-y-1.5" onSubmit={handleAdd}>
				<Label htmlFor="home-page-new">Save as a new page</Label>
				<div className="flex items-center gap-2">
					<Input
						disabled={atLimit}
						id="home-page-new"
						maxLength={HOME_PAGE_NAME_MAX}
						onChange={(e) => setNewName(e.target.value)}
						placeholder="e.g. Billing"
						value={newName}
					/>
					<Button
						disabled={atLimit || !newName.trim()}
						type="submit"
						variant="outline"
					>
						Save
					</Button>
				</div>
				<p className="text-xs text-muted-foreground">
					{atLimit
						? `You can save up to ${MAX_HOME_PAGES} pages. Delete one to add another.`
						: `Starts with the widgets on ${activePage.name}. Changing one page doesn't change the others.`}
				</p>
			</form>
			<Separator />
			<HomeWidgetsEditor
				isMainPage={isMainPage}
				onChange={setWidgets}
				widgets={activePage.widgets}
			/>
		</div>
	);
}

export function HomeCustomizer({ homePages }: { homePages: HomePages }) {
	return (
		<Popover>
			<Tooltip>
				<TooltipTrigger asChild>
					<PopoverTrigger asChild>
						<Button
							aria-label="Customize Home Page"
							size="icon"
							variant="outline"
						>
							<Settings className="h-4 w-4" />
						</Button>
					</PopoverTrigger>
				</TooltipTrigger>
				<TooltipContent>
					<p>Customize Home Page</p>
				</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				className="w-80"
				// Opening the menu shouldn't select the page name or raise a phone keyboard.
				onOpenAutoFocus={(event) => event.preventDefault()}
			>
				<div className="max-h-[70vh] overflow-y-auto p-1">
					<HomePagesEditor homePages={homePages} />
				</div>
			</PopoverContent>
		</Popover>
	);
}
