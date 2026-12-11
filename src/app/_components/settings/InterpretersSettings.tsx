"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@ui/alert-dialog";
import { Button } from "@ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@ui/dialog";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@ui/form";
import { Input } from "@ui/input";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@ui/table";
import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { formatPhoneNumber } from "~/lib/utils";
import { api, type RouterOutputs } from "~/trpc/react";
import { InterpreterLanguageSelect } from "./InterpreterLanguageSelect";

type Interpreter = RouterOutputs["interpreters"]["list"][number];

const formSchema = z.object({
	name: z.string().min(1, "Name is required"),
	phoneNumber: z.string().min(1, "Phone number is required"),
	languages: z.array(z.string()).min(1, "Add at least one language"),
});

function InterpreterDialog({
	isOpen,
	onClose,
	initialData,
}: {
	isOpen: boolean;
	onClose: () => void;
	initialData?: Interpreter;
}) {
	const utils = api.useUtils();
	const isEditing = !!initialData;

	const form = useForm<z.infer<typeof formSchema>>({
		resolver: zodResolver(formSchema),
		defaultValues: { name: "", phoneNumber: "", languages: [] },
	});

	useEffect(() => {
		if (isOpen) {
			form.reset({
				name: initialData?.name ?? "",
				phoneNumber: initialData
					? formatPhoneNumber(initialData.phoneNumber)
					: "",
				languages: initialData?.languages ?? [],
			});
		}
	}, [isOpen, initialData, form]);

	const upsert = api.interpreters.upsert.useMutation({
		onSuccess: () => {
			toast.success(isEditing ? "Interpreter updated" : "Interpreter created");
			void utils.interpreters.list.invalidate();
			onClose();
		},
		onError: (error) => toast.error(`Error: ${error.message}`),
	});

	return (
		<Dialog onOpenChange={onClose} open={isOpen}>
			<DialogContent className="overflow-visible">
				<DialogHeader>
					<DialogTitle>
						{isEditing ? "Edit Interpreter" : "Add Interpreter"}
					</DialogTitle>
				</DialogHeader>
				<Form {...form}>
					<form
						className="space-y-4"
						onSubmit={form.handleSubmit((values) =>
							upsert.mutate({ id: initialData?.id, ...values }),
						)}
					>
						<FormField
							control={form.control}
							name="name"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Name</FormLabel>
									<FormControl>
										<Input placeholder="e.g., Jane Smith" {...field} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="phoneNumber"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Phone Number</FormLabel>
									<FormControl>
										<Input placeholder="(555) 555-5555" type="tel" {...field} />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="languages"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Languages</FormLabel>
									<FormControl>
										<InterpreterLanguageSelect
											onChange={field.onChange}
											value={field.value}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<div className="flex justify-end gap-2 pt-2">
							<Button onClick={onClose} type="button" variant="ghost">
								Cancel
							</Button>
							<Button disabled={upsert.isPending} type="submit">
								{upsert.isPending ? "Saving..." : "Save"}
							</Button>
						</div>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
}

export default function InterpretersSettings() {
	const utils = api.useUtils();
	const { data: interpreters } = api.interpreters.list.useQuery();
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [editing, setEditing] = useState<Interpreter | null>(null);
	const [deleting, setDeleting] = useState<Interpreter | null>(null);

	const deleteInterpreter = api.interpreters.delete.useMutation({
		onSuccess: () => {
			toast.success("Interpreter deleted");
			void utils.interpreters.list.invalidate();
			setDeleting(null);
		},
		onError: (error) => toast.error(`Error: ${error.message}`),
	});

	return (
		<div className="space-y-4">
			<div className="flex justify-end">
				<Button
					onClick={() => {
						setEditing(null);
						setIsDialogOpen(true);
					}}
				>
					Add Interpreter
				</Button>
			</div>

			<Table>
				<TableHeader>
					<TableRow>
						<TableHead className="w-1/4">Name</TableHead>
						<TableHead className="w-1/4">Phone Number</TableHead>
						<TableHead>Languages</TableHead>
						<TableHead className="w-24" />
					</TableRow>
				</TableHeader>
				<TableBody>
					{!interpreters?.length ? (
						<TableRow>
							<TableCell
								className="text-center text-muted-foreground"
								colSpan={4}
							>
								No interpreters yet.
							</TableCell>
						</TableRow>
					) : (
						interpreters.map((interpreter) => (
							<TableRow key={interpreter.id}>
								<TableCell>{interpreter.name}</TableCell>
								<TableCell>
									{formatPhoneNumber(interpreter.phoneNumber)}
								</TableCell>
								<TableCell>{interpreter.languages.join(", ")}</TableCell>
								<TableCell className="flex gap-1">
									<Button
										onClick={() => {
											setEditing(interpreter);
											setIsDialogOpen(true);
										}}
										size="icon"
										variant="ghost"
									>
										<Pencil className="h-4 w-4" />
									</Button>
									<Button
										onClick={() => setDeleting(interpreter)}
										size="icon"
										variant="ghost"
									>
										<Trash2 className="h-4 w-4" />
									</Button>
								</TableCell>
							</TableRow>
						))
					)}
				</TableBody>
			</Table>

			<InterpreterDialog
				initialData={editing ?? undefined}
				isOpen={isDialogOpen}
				onClose={() => {
					setIsDialogOpen(false);
					setEditing(null);
				}}
			/>

			<AlertDialog
				onOpenChange={(o) => !o && setDeleting(null)}
				open={!!deleting}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Delete Interpreter?</AlertDialogTitle>
						<AlertDialogDescription>
							Any client with "{deleting?.name}" selected as their Interpreter
							will have it cleared. This cannot be undone.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={() =>
								deleting && deleteInterpreter.mutate({ id: deleting.id })
							}
						>
							Delete
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
