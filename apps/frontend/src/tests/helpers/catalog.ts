/**
 * Nested views of the inlang catalogs, for copy-asserting tests.
 *
 * These tests used to import the legacy TypeScript dictionaries
 * (`packages/i18n/src/<locale>/index.ts`) purely to read exact strings. Those
 * files are deleted (plan todo 24), so these assertions use the same
 * merged catalogs as the compiler.
 *
 * The catalogs are FLAT (keyed by the verbatim dotted key) while every existing
 * assertion reads a NESTED path (`en.live.startStream`). Re-nesting here keeps
 * all of those assertions byte-identical instead of rewriting hundreds of exact
 * -string call sites — the migration must not disturb what they assert.
 *
 * A plural entry re-nests as an object of its variant patterns keyed by CLDR
 * category, so a deep string sweep visits every branch rather than the single
 * legacy `{{a|b}}` template it used to see.
 */

import type { CatalogValue } from "../../../../../packages/i18n/scripts/catalog-overlay.js";
import { readMergedCatalog } from "../../../../../packages/i18n/scripts/catalog-overlay.js";

// biome-ignore lint/suspicious/noExplicitAny: the re-nested tree is read by path in tests, exactly as the legacy dictionaries were.
type NestedCatalog = any;

function entryToNode(entry: CatalogValue): unknown {
	if (typeof entry === "string") return entry;
	const variants = entry[0];
	if (variants === undefined) return "";
	const node: Record<string, string> = {};
	for (const [match, pattern] of Object.entries(variants.match)) {
		node[match.split("=").at(-1) ?? match] = pattern;
	}
	return node;
}

function nest(catalog: Record<string, unknown>): NestedCatalog {
	const root: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(catalog)) {
		if (key === "$schema") continue;
		const segments = key.split(".");
		let cursor = root;
		for (const segment of segments.slice(0, -1)) {
			if (typeof cursor[segment] !== "object" || cursor[segment] === null) {
				cursor[segment] = {};
			}
			cursor = cursor[segment] as Record<string, unknown>;
		}
		const leaf = segments.at(-1);
		if (leaf !== undefined) cursor[leaf] = entryToNode(entry as CatalogValue);
	}
	return root;
}

export const ar: NestedCatalog = nest(readMergedCatalog("ar"));
export const de: NestedCatalog = nest(readMergedCatalog("de"));
export const en: NestedCatalog = nest(readMergedCatalog("en"));
export const es: NestedCatalog = nest(readMergedCatalog("es"));
export const fr: NestedCatalog = nest(readMergedCatalog("fr"));
export const hi: NestedCatalog = nest(readMergedCatalog("hi"));
export const ja: NestedCatalog = nest(readMergedCatalog("ja"));
export const ko: NestedCatalog = nest(readMergedCatalog("ko"));
export const ptBR: NestedCatalog = nest(readMergedCatalog("pt-BR"));
export const zh: NestedCatalog = nest(readMergedCatalog("zh"));

/** Every shipped locale, keyed by its locale code. */
export const CATALOGS: Record<string, NestedCatalog> = {
	ar,
	de,
	en,
	es,
	fr,
	hi,
	ja,
	ko,
	"pt-BR": ptBR,
	zh,
};
