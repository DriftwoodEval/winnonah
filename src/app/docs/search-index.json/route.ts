import { NextResponse } from "next/server";
import {
	type DocNavCategory,
	getAllDocSlugs,
	getDocBySlug,
	getDocsNavTree,
} from "~/lib/docs/docs";
import type { PermissionId } from "~/lib/types";
import { hasPermission } from "~/lib/utils";
import { auth } from "~/server/auth";

export interface DocsSearchEntry {
	slug: string;
	title: string;
	content: string;
}

/** Maps each page slug to the permission its folder (or a parent folder) requires. */
function collectRequiredPermissions(
	categories: DocNavCategory[],
	inherited?: PermissionId,
	out = new Map<string, PermissionId>(),
) {
	for (const category of categories) {
		const required = category.permission ?? inherited;
		if (required) {
			for (const item of category.items) out.set(item.slug.join("/"), required);
		}
		collectRequiredPermissions(category.subcategories, required, out);
	}
	return out;
}

export async function GET() {
	const session = await auth();
	if (!session?.user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const userPerms = session.user.permissions ?? {};
	const required = collectRequiredPermissions(getDocsNavTree());

	const entries: DocsSearchEntry[] = getAllDocSlugs().flatMap((slug) => {
		const key = slug.join("/");
		const permission = required.get(key);
		if (permission && !hasPermission(userPerms, permission)) return [];

		const doc = getDocBySlug(slug);
		if (!doc) return [];
		return [{ slug: key, title: doc.frontmatter.title, content: doc.content }];
	});

	return NextResponse.json(entries);
}
