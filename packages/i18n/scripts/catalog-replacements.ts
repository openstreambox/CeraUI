/**
 * Fork texts that replace an upstream text without editing `messages/`.
 *
 * `messages-osb/replacements.json` records, per key and locale, the upstream
 * text it was written against and the text to ship instead. A replacement whose
 * record no longer matches `messages/` fails generation, so an upstream change
 * is seen and decided on before it can be hidden.
 *
 * Everything here compares the files of one checkout. An older release line
 * keeps its own catalog and its own records, and is not affected by later
 * upstream changes.
 */

import { isDeepStrictEqual } from "node:util";

import type { Catalog, CatalogValue, ComplexMessage } from "./catalog-overlay.js";

export const REPLACEMENTS_FILE = "messages-osb/replacements.json";

export interface Replacement {
	upstream: CatalogValue;
	text: CatalogValue;
}

/** key -> locale -> replacement */
export type Replacements = Record<string, Record<string, Replacement>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

function isCatalogValue(value: unknown): value is CatalogValue {
	if (typeof value === "string") return true;
	if (!Array.isArray(value) || value.length !== 1) return false;
	const message: unknown = value[0];
	return (
		isRecord(message) &&
		isStringList(message.declarations) &&
		isStringList(message.selectors) &&
		isRecord(message.match) &&
		Object.values(message.match).every((pattern) => typeof pattern === "string")
	);
}

/** Every problem of the file's own structure, before any catalog is compared. */
export function replacementStructureProblems(
	parsed: Record<string, unknown>,
	locales: readonly string[],
): string[] {
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(parsed)) {
		if (!isRecord(entry) || Object.keys(entry).length === 0) {
			problems.push(`${key}: expected an object with at least one locale`);
			continue;
		}
		for (const [locale, replacement] of Object.entries(entry)) {
			if (!locales.includes(locale)) {
				problems.push(`${key} [${locale}]: unknown locale`);
			} else if (
				!isRecord(replacement) ||
				Object.keys(replacement).sort().join() !== "text,upstream" ||
				!isCatalogValue(replacement.upstream) ||
				!isCatalogValue(replacement.text)
			) {
				problems.push(
					`${key} [${locale}]: expected exactly "upstream" and "text", each a message`,
				);
			}
		}
	}
	return problems;
}

/**
 * The arguments a pattern uses, sorted and without repeats. The message format
 * has no nested arguments (plurals and selects are `match` branches), so an
 * argument that contains another brace is returned as `null`.
 */
export function patternArguments(pattern: string): string[] | null {
	const bare = pattern.replace(/\\./gs, "");
	const names = [...bare.matchAll(/\{([^{}]*)\}/g)].map(([, name = ""]) =>
		name.trim().replace(/\s+/g, " "),
	);
	if (/[{}]/.test(bare.replace(/\{[^{}]*\}/g, ""))) return null;
	return [...new Set(names)].sort();
}

function listDifference(
	what: string,
	upstream: readonly string[],
	text: readonly string[],
): string[] {
	const missing = upstream.filter((item) => !text.includes(item));
	const added = text.filter((item) => !upstream.includes(item));
	return [
		...(missing.length > 0 ? [`${what} missing in ours: ${missing.join(", ")}`] : []),
		...(added.length > 0 ? [`${what} only in ours: ${added.join(", ")}`] : []),
	];
}

function patternDifference(where: string, upstream: string, text: string): string[] {
	const before = patternArguments(upstream);
	const after = patternArguments(text);
	if (before === null || after === null) {
		return [`${where}unbalanced or nested braces`];
	}
	return listDifference(`${where}placeholders`, before, after);
}

/** How our message differs from upstream's in anything but its words. */
export function messageShapeDifference(
	upstream: CatalogValue,
	text: CatalogValue,
): string[] {
	if (typeof upstream === "string" && typeof text === "string") {
		return patternDifference("", upstream, text);
	}
	if (typeof upstream === "string" || typeof text === "string") {
		return ["one is a plain text and the other has plural or select branches"];
	}
	const [before]: [ComplexMessage] = upstream;
	const [after]: [ComplexMessage] = text;
	const problems = [
		...listDifference("declarations", before.declarations, after.declarations),
		...listDifference("selectors", before.selectors, after.selectors),
		...listDifference("branches", Object.keys(before.match), Object.keys(after.match)),
	];
	for (const [branch, pattern] of Object.entries(before.match)) {
		const ours = after.match[branch];
		if (ours !== undefined) {
			problems.push(...patternDifference(`branch ${branch}: `, pattern, ours));
		}
	}
	return problems;
}

/** Every reason the replacements of one locale do not fit that locale's catalogs. */
export function replacementProblems(
	replacements: Replacements,
	locale: string,
	base: Catalog,
	overlay: Catalog,
): string[] {
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(replacements)) {
		if (!Object.hasOwn(entry, locale)) continue;
		const { upstream, text } = entry[locale] as Replacement;
		const at = `${key} [${locale}]`;
		const current = Object.hasOwn(base, key) ? base[key] : undefined;
		if (Object.hasOwn(overlay, key)) {
			problems.push(`${at}: also in messages-osb/${locale}.json; keep one of the two`);
		}
		if (key === "$schema") {
			problems.push(`${at}: not a message`);
			continue;
		}
		if (current === undefined) {
			problems.push(
				`${at}: not in messages/${locale}.json any more; delete the entry, or move its text to messages-osb/ if a screen still shows it`,
			);
			continue;
		}
		if (!isDeepStrictEqual(current, upstream)) {
			problems.push(
				[
					`${at}: upstream changed this text`,
					`    recorded: ${JSON.stringify(upstream)}`,
					`    now:      ${JSON.stringify(current)}`,
					`    ours:     ${JSON.stringify(text)}`,
					"    to keep ours, change the entry's line to:",
					`      "upstream": ${JSON.stringify(current)},`,
					"    to take upstream's, delete the entry",
				].join("\n"),
			);
		}
		if (isDeepStrictEqual(current, text)) {
			problems.push(`${at}: upstream now has our text; delete the entry`);
			continue;
		}
		for (const difference of messageShapeDifference(current, text)) {
			problems.push(`${at}: ${difference}`);
		}
	}
	return problems;
}

/** The base catalog with one locale's replacements swapped in place. */
export function applyReplacements(
	replacements: Replacements,
	locale: string,
	base: Catalog,
): Catalog {
	const result: Catalog = { ...base };
	for (const [key, entry] of Object.entries(replacements)) {
		if (Object.hasOwn(entry, locale)) result[key] = (entry[locale] as Replacement).text;
	}
	return result;
}
