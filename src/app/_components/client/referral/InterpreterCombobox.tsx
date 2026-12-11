"use client";

import { InterpreterLanguageSelect } from "@components/settings/InterpreterLanguageSelect";
import { Button } from "@ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@ui/command";
import { Input } from "@ui/input";
import { Label } from "@ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/popover";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { cn, formatPhoneNumber } from "~/lib/utils";
import { api } from "~/trpc/react";

interface InterpreterComboboxProps {
	value: number | null | undefined;
	onChange: (interpreterId: number | null) => void;
	disabled?: boolean;
	/** The client's language: interpreters who cover it are listed first. */
	clientLanguage?: string | null;
}

export function InterpreterCombobox({
	value,
	onChange,
	disabled,
	clientLanguage,
}: InterpreterComboboxProps) {
	const utils = api.useUtils();
	const [open, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [newPhone, setNewPhone] = useState("");
	const [newLanguages, setNewLanguages] = useState<string[]>(
		clientLanguage ? [clientLanguage] : [],
	);

	const { data: allInterpreters } = api.interpreters.list.useQuery(undefined, {
		enabled: open,
	});
	const selected = allInterpreters?.find((c) => c.id === value);

	const coversClient = (languages: string[]) =>
		!!clientLanguage &&
		languages.some((l) => l.toLowerCase() === clientLanguage.toLowerCase());
	// Array.sort is stable, so the name order from the server is kept within
	// each group.
	const interpreters = allInterpreters
		? [...allInterpreters].sort(
				(a, b) =>
					Number(coversClient(b.languages)) - Number(coversClient(a.languages)),
			)
		: undefined;

	const createInterpreter = api.interpreters.upsert.useMutation({
		onSuccess: (result) => {
			void utils.interpreters.list.invalidate();
			onChange(result.id);
			setCreating(false);
			setNewName("");
			setNewPhone("");
			setNewLanguages(clientLanguage ? [clientLanguage] : []);
			setOpen(false);
		},
		onError: (error) => {
			toast.error("Failed to create interpreter", {
				description: error.message,
			});
		},
	});

	return (
		<Popover
			modal
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setCreating(false);
			}}
			open={open}
		>
			<PopoverTrigger asChild disabled={disabled}>
				<Button
					className={cn(
						"w-full justify-between",
						!selected && "text-muted-foreground",
					)}
					role="combobox"
					type="button"
					variant="outline"
				>
					{selected
						? `${selected.name} — ${formatPhoneNumber(selected.phoneNumber)}`
						: "Select interpreter"}
					<ChevronsUpDown className="opacity-50" />
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-[--radix-popover-trigger-width] p-0">
				{creating ? (
					<div className="space-y-3 p-3">
						<div className="space-y-1.5">
							<Label>Name</Label>
							<Input
								autoFocus
								onChange={(e) => setNewName(e.target.value)}
								placeholder="e.g., Jane Smith"
								value={newName}
							/>
						</div>
						<div className="space-y-1.5">
							<Label>Phone Number</Label>
							<Input
								onChange={(e) => setNewPhone(e.target.value)}
								placeholder="(555) 555-5555"
								type="tel"
								value={newPhone}
							/>
						</div>
						<div className="space-y-1.5">
							<Label>Languages</Label>
							<InterpreterLanguageSelect
								onChange={setNewLanguages}
								value={newLanguages}
							/>
						</div>
						<div className="flex justify-end gap-2">
							<Button
								onClick={() => setCreating(false)}
								size="sm"
								type="button"
								variant="ghost"
							>
								Cancel
							</Button>
							<Button
								disabled={
									!newName.trim() ||
									!newPhone.trim() ||
									newLanguages.length === 0 ||
									createInterpreter.isPending
								}
								onClick={() =>
									createInterpreter.mutate({
										name: newName.trim(),
										phoneNumber: newPhone,
										languages: newLanguages,
									})
								}
								size="sm"
								type="button"
							>
								{createInterpreter.isPending ? "Saving..." : "Save"}
							</Button>
						</div>
					</div>
				) : (
					<Command>
						<CommandInput
							className="h-9"
							onValueChange={setSearch}
							placeholder="Search name or phone..."
							value={search}
						/>
						<CommandList>
							<CommandEmpty>No interpreters found.</CommandEmpty>
							<CommandGroup>
								{interpreters?.map((interpreter) => (
									<CommandItem
										key={interpreter.id}
										onSelect={() => {
											onChange(interpreter.id);
											setOpen(false);
										}}
										value={`${interpreter.name} ${interpreter.phoneNumber}`}
									>
										{interpreter.name} &mdash;{" "}
										{formatPhoneNumber(interpreter.phoneNumber)}
										<span className="ml-2 text-xs text-muted-foreground">
											{interpreter.languages.join(", ")}
										</span>
										<Check
											className={cn(
												"ml-auto",
												interpreter.id === value ? "opacity-100" : "opacity-0",
											)}
										/>
									</CommandItem>
								))}
							</CommandGroup>
						</CommandList>
						<div className="border-t p-1">
							<Button
								className="w-full justify-start"
								onClick={() => {
									setNewName(search);
									setCreating(true);
								}}
								size="sm"
								type="button"
								variant="ghost"
							>
								<Plus className="h-4 w-4" />
								Add new interpreter
							</Button>
						</div>
					</Command>
				)}
			</PopoverContent>
		</Popover>
	);
}
