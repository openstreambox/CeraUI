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

import { PACKAGE_ROOT, readMergedCatalogs } from "./catalog-overlay.js";

const buildRoot = join(PACKAGE_ROOT, "../../.build-cache/i18n-catalog");
export const SOURCE_PARAGLIDE_PROJECT = join(PACKAGE_ROOT, "project.inlang");
export const STAGED_PARAGLIDE_PROJECT = join(buildRoot, "project.inlang");

function writeIfChanged(path: string, content: string): void {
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

/** Stage the inlang input with the original relative layout and shared plugin cache. */
export function stageCatalogs(): string {
	const catalogs = readMergedCatalogs();
	const messages = join(buildRoot, "messages");
	mkdirSync(messages, { recursive: true });
	mkdirSync(STAGED_PARAGLIDE_PROJECT, { recursive: true });
	const cache = join(SOURCE_PARAGLIDE_PROJECT, "cache");
	mkdirSync(cache, { recursive: true });
	try {
		symlinkSync(
			relative(STAGED_PARAGLIDE_PROJECT, cache),
			join(STAGED_PARAGLIDE_PROJECT, "cache"),
			"dir",
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const settings = "settings.json";
	writeIfChanged(
		join(STAGED_PARAGLIDE_PROJECT, settings),
		readFileSync(join(SOURCE_PARAGLIDE_PROJECT, settings), "utf8"),
	);
	for (const [locale, catalog] of catalogs) {
		writeIfChanged(join(messages, `${locale}.json`), JSON.stringify(catalog));
	}
	return STAGED_PARAGLIDE_PROJECT;
}
