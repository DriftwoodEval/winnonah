"use client";

import MultipleSelector from "@ui/multiple-selector";
import { api } from "~/trpc/react";

// Multi-select for an interpreter's languages. Suggests every language already
// on a client or an interpreter, and lets the user type a new one.
export function InterpreterLanguageSelect({
	value,
	onChange,
}: {
	value: string[];
	onChange: (languages: string[]) => void;
}) {
	const { data: options } = api.interpreters.languageOptions.useQuery();

	return (
		<MultipleSelector
			badgeClassName="bg-primary text-primary-foreground"
			creatable
			emptyIndicator={
				<p className="text-center text-sm text-muted-foreground">
					Type a language and press enter to add.
				</p>
			}
			onChange={(selected) => onChange(selected.map((o) => o.value))}
			options={(options ?? []).map((l) => ({ value: l, label: l }))}
			placeholder="Select languages..."
			value={value.map((l) => ({ value: l, label: l }))}
		/>
	);
}
