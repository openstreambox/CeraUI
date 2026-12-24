import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

import { type Catalog, PACKAGE_ROOT, readMergedCatalogs } from "./catalog-overlay.js";

const buildRoot = join(PACKAGE_ROOT, "../../.build-cache/i18n-catalog");
export const SOURCE_PARAGLIDE_PROJECT = join(PACKAGE_ROOT, "project.inlang");
export const STAGED_PARAGLIDE_PROJECT = join(buildRoot, "project.inlang");

export function writeIfChanged(path: string, content: string): void {
	if (lstatSync(path, { throwIfNoEntry: false }) && readFileSync(path, "utf8") === content) {
		return;
	}
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, content);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Stage an inlang project with the original relative layout and shared plugin cache. */
export function stageProject(root: string, catalogs: ReadonlyMap<string, Catalog>): string {
	const project = join(root, "project.inlang");
	const messages = join(root, "messages");
	mkdirSync(messages, { recursive: true });
	mkdirSync(project, { recursive: true });
	const cache = join(SOURCE_PARAGLIDE_PROJECT, "cache");
	mkdirSync(cache, { recursive: true });
	try {
		symlinkSync(relative(project, cache), join(project, "cache"), "dir");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const settings = "settings.json";
	writeIfChanged(
		join(project, settings),
		readFileSync(join(SOURCE_PARAGLIDE_PROJECT, settings), "utf8"),
	);
	for (const [locale, catalog] of catalogs) {
		writeIfChanged(join(messages, `${locale}.json`), JSON.stringify(catalog));
	}
	return project;
}

/** Stage every message of the merged catalogs. */
export function stageCatalogs(): string {
	return stageProject(buildRoot, readMergedCatalogs());
}
