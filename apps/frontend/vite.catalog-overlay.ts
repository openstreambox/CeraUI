import { dirname, join } from "node:path";
import type { Plugin } from "vite";

import {
	CATALOG_LAYERS,
	PACKAGE_ROOT,
} from "../../packages/i18n/scripts/catalog-overlay.js";
import {
	SOURCE_PARAGLIDE_PROJECT,
	stageCatalogs,
} from "../../packages/i18n/scripts/stage-catalogs.js";

export { STAGED_PARAGLIDE_PROJECT } from "../../packages/i18n/scripts/stage-catalogs.js";

/** Refresh staged inputs before Paraglide starts and when source files change. */
export function catalogOverlayPlugin(): Plugin {
	const directories = CATALOG_LAYERS.map((layer) => join(PACKAGE_ROOT, layer));
	const settings = join(SOURCE_PARAGLIDE_PROJECT, "settings.json");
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
				if (
					id === settings ||
					(id.endsWith(".json") && directories.includes(dirname(id)))
				) {
					stageCatalogs();
				}
			},
		},
	};
}
