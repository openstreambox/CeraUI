import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCALES } from "../src/locale-lifecycle.js";
import {
	applyReplacements,
	REPLACEMENTS_FILE,
	replacementProblems,
	checkReplacementStructure,
	type Replacements,
} from "./catalog-replacements.js";

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_LOCALES = LOCALES.map(({ code }) => code);
export const CATALOG_LAYERS = ["messages", "messages-osb"] as const;

// Fork messages explicitly shipping with English copy until translated. All
// other keys are still subject to the full merged-catalog parity check.
const ENGLISH_FALLBACK_KEYS = [
	"live.preview.audioChecking",
	"live.source.audioAutoCaptureUnavailable",
	"live.source.audioAutoCaptureUnavailableHint",
];

export interface ComplexMessage {
	declarations: string[];
	selectors: string[];
	match: Record<string, string>;
}

export type CatalogValue = string | [ComplexMessage];
export type Catalog = Record<string, CatalogValue>;

/** The JSON `number` production and the three literals, anchored at a position. */
const PRIMITIVE_RE =
	/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/**
 * Parse `raw` and return a dotted path for every key that appears more than once
 * IN THE SAME OBJECT. Throws on malformed input so a truncated or corrupt
 * catalog fails loudly rather than reporting an empty (passing) duplicate set.
 *
 * Strict on purpose: the whole document must be valid JSON (the standard parser
 * accepts it before any duplicate is counted), every member name is decoded by
 * the standard JSON string decoder, so `"\u0061"` IS `"a"`, and a primitive must
 * match the JSON grammar exactly.
 */
export function duplicateKeysIn(raw: string, source: string): string[] {
	JSON.parse(raw);
	return scanDuplicateKeys(raw, source);
}

function scanDuplicateKeys(raw: string, source: string): string[] {
	const duplicates: string[] = [];
	let i = 0;
	const at = () => raw[i];
	const isWs = (c: string | undefined) =>
		c === " " || c === "\t" || c === "\n" || c === "\r";
	const skipWs = () => {
		while (i < raw.length && isWs(raw[i])) i++;
	};
	function parseString(): string {
		if (at() !== '"') throw new Error(`${source}: expected '"' at byte ${i}`);
		const start = i++;
		while (i < raw.length) {
			const c = raw[i++];
			if (c === '"') return JSON.parse(raw.slice(start, i)) as string;
			// Skip the escaped character; the decoder above validates the escape.
			if (c === "\\") i++;
		}
		throw new Error(`${source}: unterminated string at byte ${i}`);
	}
	function parsePrimitive(): void {
		PRIMITIVE_RE.lastIndex = i;
		const match = PRIMITIVE_RE.exec(raw);
		const end = i + (match?.[0].length ?? 0);
		if (
			match === null ||
			(end < raw.length && !/[\s,}\]]/.test(raw[end] ?? ""))
		)
			throw new Error(`${source}: invalid value at byte ${i}`);
		i = end;
	}
	function parseValue(path: string): void {
		skipWs();
		const c = at();
		if (c === "{") {
			parseObject(path);
			return;
		}
		if (c === "[") {
			parseArray(path);
			return;
		}
		if (c === '"') {
			parseString();
			return;
		}
		// number | true | false | null: no key semantics, grammar only.
		parsePrimitive();
	}
	function parseObject(path: string): void {
		i++; // consume {
		skipWs();
		const seen = new Set<string>();
		if (at() === "}") {
			i++;
			return;
		}
		for (;;) {
			skipWs();
			const key = parseString();
			if (seen.has(key)) duplicates.push(path ? `${path}.${key}` : key);
			seen.add(key);
			skipWs();
			if (at() !== ":") throw new Error(`${source}: expected ':' at byte ${i}`);
			i++;
			parseValue(path ? `${path}.${key}` : key);
			skipWs();
			const next = at();
			if (next === ",") {
				i++;
				continue;
			}
			if (next === "}") {
				i++;
				return;
			}
			throw new Error(`${source}: expected ',' or '}' at byte ${i}`);
		}
	}
	function parseArray(path: string): void {
		i++; // consume [
		skipWs();
		if (at() === "]") {
			i++;
			return;
		}
		let index = 0;
		for (;;) {
			parseValue(`${path}[${index++}]`);
			skipWs();
			const next = at();
			if (next === ",") {
				i++;
				continue;
			}
			if (next === "]") {
				i++;
				return;
			}
			throw new Error(`${source}: expected ',' or ']' at byte ${i}`);
		}
	}
	parseValue("");
	skipWs();
	if (i !== raw.length)
		throw new Error(`${source}: trailing content at byte ${i}`);
	return duplicates;
}

/** Read one JSON object file, refusing invalid JSON and repeated members. */
function readObject(path: string, optional: boolean): Record<string, unknown> {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}

	let duplicates: string[];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
		duplicates = scanDuplicateKeys(raw, path);
	} catch (error) {
		throw new Error(`${path}: invalid JSON`, { cause: error });
	}
	if (duplicates.length > 0) {
		throw new Error(`${path}: duplicate keys: ${duplicates.join(", ")}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${path}: expected a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

function readLayer(layer: (typeof CATALOG_LAYERS)[number], locale: string): Catalog {
	const path = join(PACKAGE_ROOT, layer, `${locale}.json`);
	return readObject(path, layer === "messages-osb") as Catalog;
}

function failReplacements(problems: string[]): void {
	if (problems.length === 0) return;
	throw new Error(
		`${REPLACEMENTS_FILE}: ${problems.length} problem(s)\n  ${problems.join("\n  ")}`,
	);
}

function checkReplacements(): { replacements: Replacements; problems: string[] } {
	const parsed = readObject(join(PACKAGE_ROOT, REPLACEMENTS_FILE), true);
	return checkReplacementStructure(parsed, CATALOG_LOCALES);
}

/** The fork's recorded texts for upstream keys. */
export function readReplacements(): Replacements {
	const { replacements, problems } = checkReplacements();
	failReplacements(problems);
	return replacements;
}

/** Read the base catalog with its fork texts and optional fork additions, including schema metadata. */
export function readMergedCatalog(locale: string): Catalog {
	const base = readLayer("messages", locale);
	const overlay = readLayer("messages-osb", locale);
	const { replacements, problems } = checkReplacements();
	failReplacements([...problems, ...replacementProblems(replacements, locale, base, overlay)]);
	const collisions = Object.keys(overlay).filter((key) => Object.hasOwn(base, key));
	if (collisions.length > 0) {
		throw new Error(
			`messages-osb/${locale}.json: keys already in base (${collisions.join(", ")}) in messages/${locale}.json`,
		);
	}
	const merged = { ...applyReplacements(replacements, locale, base), ...overlay };
	if (locale !== "en") {
		const englishOverlay = readLayer("messages-osb", "en");
		for (const key of ENGLISH_FALLBACK_KEYS) {
			const english = englishOverlay[key];
			if (english !== undefined && !Object.hasOwn(merged, key)) merged[key] = english;
		}
	}
	return merged;
}

export function messageKeys(catalog: Catalog): string[] {
	return Object.keys(catalog).filter((key) => key !== "$schema");
}

/** Validate the full merged key set before giving any catalog to the compiler. */
export function readMergedCatalogs(): Map<string, Catalog> {
	const { replacements, problems } = checkReplacements();
	failReplacements([
		...problems,
		...CATALOG_LOCALES.flatMap((locale) =>
			replacementProblems(
				replacements,
				locale,
				readLayer("messages", locale),
				readLayer("messages-osb", locale),
			),
		),
	]);
	const base = readMergedCatalog("en");
	const baseKeys = new Set(messageKeys(base));
	const catalogs = new Map<string, Catalog>([["en", base]]);
	for (const locale of CATALOG_LOCALES) {
		if (locale === "en") continue;
		const catalog = readMergedCatalog(locale);
		const keys = new Set(messageKeys(catalog));
		const missing = [...baseKeys].filter((key) => !keys.has(key));
		const extra = [...keys].filter((key) => !baseKeys.has(key));
		if (missing.length > 0 || extra.length > 0) {
			throw new Error(
				`${locale} catalog differs from en: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`,
			);
		}
		catalogs.set(locale, catalog);
	}
	return catalogs;
}
