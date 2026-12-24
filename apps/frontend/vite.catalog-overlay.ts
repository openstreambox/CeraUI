import { dirname, join } from "node:path";
import type { Plugin } from "vite";

import {
	CATALOG_LAYERS,
	PACKAGE_ROOT,
} from "../../packages/i18n/scripts/catalog-overlay.js";
import { compileLocales } from "../../packages/i18n/scripts/compile-locales.js";
import {
	SOURCE_PARAGLIDE_PROJECT,
	stageCatalogs,
} from "../../packages/i18n/scripts/stage-catalogs.js";

export { STAGED_PARAGLIDE_PROJECT } from "../../packages/i18n/scripts/stage-catalogs.js";

const directories = CATALOG_LAYERS.map((layer) => join(PACKAGE_ROOT, layer));
const settings = join(SOURCE_PARAGLIDE_PROJECT, "settings.json");

function isCatalogSource(id: string): boolean {
	return (
		id === settings ||
		(id.endsWith(".json") && directories.includes(dirname(id)))
	);
}

/** Refresh staged inputs before Paraglide starts and when source files change. */
export function catalogOverlayPlugin(): Plugin {
	return {
		name: "ceraui:catalog-overlay",
		buildStart: {
			order: "pre",
			handler() {
				stageCatalogs();
				for (const source of [...directories, settings]) this.addWatchFile(source);
			},
		},
		watchChange: {
			order: "pre",
			handler(id) {
				if (isCatalogSource(id)) stageCatalogs();
			},
		},
	};
}

/** Rewrite the language files when a catalog changes under a running dev server. */
export function localeFilesPlugin(): Plugin {
	return {
		name: "ceraui:locale-files",
		apply: "serve",
		async watchChange(id) {
			if (isCatalogSource(id)) await compileLocales();
		},
	};
}
