import { EvaluatorDashboard } from "@components/evaluator-dashboard/EvaluatorDashboard";
import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import { evaluatorFirstName } from "~/lib/utils";
import { db } from "~/server/db";
import { evaluators } from "~/server/db/schema";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
	// The title is cosmetic, so a failed lookup falls back to the plain title instead of erroring the page.
	const evaluator = await db.query.evaluators
		.findFirst({
			where: eq(evaluators.evaluatorDashboard, true),
			columns: { providerName: true },
		})
		.catch(() => null);
	const firstName = evaluator
		? evaluatorFirstName(evaluator.providerName)
		: null;
	return {
		title: firstName ? `${firstName}'s Report Dashboard` : "Report Dashboard",
	};
}

export default async function Page() {
	return (
		<div className="flex grow flex-col items-center justify-start gap-4 px-4 py-6">
			<EvaluatorDashboard />
		</div>
	);
}
