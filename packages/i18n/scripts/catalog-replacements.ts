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

import type {
	Catalog,
	CatalogValue,
	ComplexMessage,
} from "./catalog-overlay.js";

const sameList = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((item, i) => item === b[i]);

/**
 * Equal as the compiler sees it: the same declarations, selectors and branches
 * in the same order with the same patterns. The order of a message's named
 * fields does not count.
 */
export function sameMessage(a: CatalogValue, b: CatalogValue): boolean {
	if (typeof a === "string" || typeof b === "string") return a === b;
	const [x]: [ComplexMessage] = a;
	const [y]: [ComplexMessage] = b;
	const branches = Object.keys(x.match);
	return (
		sameList(x.declarations, y.declarations) &&
		sameList(x.selectors, y.selectors) &&
		sameList(branches, Object.keys(y.match)) &&
		branches.every((branch) => x.match[branch] === y.match[branch])
	);
}

/**
 * Our text laid out like upstream's message: upstream's declarations,
 * selectors and branch order, our pattern in each branch. Only for a text whose
 * shape matches upstream's (`messageShapeDifference` is empty), so the shipped
 * message picks its branch as upstream's does and only the words change.
 */
export function inUpstreamOrder(
	upstream: CatalogValue,
	text: CatalogValue,
): CatalogValue {
	if (typeof upstream === "string" || typeof text === "string") return text;
	const [before]: [ComplexMessage] = upstream;
	const [after]: [ComplexMessage] = text;
	return [
		{
			declarations: [...before.declarations],
			selectors: [...before.selectors],
			match: Object.fromEntries(
				Object.keys(before.match).map((branch) => [
					branch,
					after.match[branch] as string,
				]),
			),
		},
	];
}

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
	return checkReplacementStructure(parsed, locales).problems;
}

/**
 * The well-formed entries of the file and the problems of the others, so the
 * catalog checks still run on what is well formed.
 */
export function checkReplacementStructure(
	parsed: Record<string, unknown>,
	locales: readonly string[],
): { replacements: Replacements; problems: string[] } {
	// Null prototypes: a key such as `toString` or `__proto__` is an ordinary entry.
	const replacements: Replacements = Object.create(null);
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
			} else {
				replacements[key] ??= Object.create(null);
				(replacements[key] as Record<string, Replacement>)[locale] = {
					upstream: replacement.upstream,
					text: replacement.text,
				};
			}
		}
	}
	return { replacements, problems };
}

/**
 * The arguments a pattern uses, as written, sorted and without repeats. The
 * compiler reads an argument verbatim, so `{ name }` is not `{name}`. The
 * message format has no nested arguments (plurals and selects are `match`
 * branches), so an unbalanced or nested brace returns `null`.
 */
export function patternArguments(pattern: string): string[] | null {
	const names = new Set<string>();
	let argument: string | null = null;
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (argument !== null) {
			if (c === "{") return null;
			if (c === "}") {
				names.add(argument);
				argument = null;
			} else argument += c;
		} else if (c === "\\") i++;
		else if (c === "{") argument = "";
		else if (c === "}") return null;
	}
	return argument === null ? [...names].sort() : null;
}

function listDifference(
	what: string,
	upstream: readonly string[],
	text: readonly string[],
): string[] {
	const missing = upstream.filter((item) => !text.includes(item));
	const added = text.filter((item) => !upstream.includes(item));
	return [
		...(missing.length > 0
			? [`${what} missing in ours: ${missing.join(", ")}`]
			: []),
		...(added.length > 0 ? [`${what} only in ours: ${added.join(", ")}`] : []),
	];
}

function patternDifference(
	where: string,
	upstream: string,
	text: string,
	basePattern?: string,
): string[] {
	const before = patternArguments(upstream);
	const after = patternArguments(text);
	if (before === null || after === null) {
		return [`${where}unbalanced or nested braces`];
	}
	const baseArgs =
		basePattern !== undefined ? patternArguments(basePattern) : null;
	const required =
		baseArgs !== null && baseArgs.every((arg) => before.includes(arg))
			? baseArgs
			: before;
	const missing = required.filter((item) => !after.includes(item));
	const added = after.filter((item) => !before.includes(item));
	return [
		...(missing.length > 0
			? [`${where}placeholders missing in ours: ${missing.join(", ")}`]
			: []),
		...(added.length > 0
			? [`${where}placeholders only in ours: ${added.join(", ")}`]
			: []),
	];
}

/**
 * How our message differs from upstream's in anything but its words. Order
 * does not count: the shipped message takes upstream's (`inUpstreamOrder`).
 * When `baseEn` is supplied for a non-base locale, an orphan placeholder that
 * `messages/en.json` does not use may be dropped so the replacement matches `en`.
 */
export function messageShapeDifference(
	upstream: CatalogValue,
	text: CatalogValue,
	baseEn?: CatalogValue,
): string[] {
	if (typeof upstream === "string" && typeof text === "string") {
		return patternDifference(
			"",
			upstream,
			text,
			typeof baseEn === "string" ? baseEn : undefined,
		);
	}
	if (typeof upstream === "string" || typeof text === "string") {
		return ["one is a plain text and the other has plural or select branches"];
	}
	const [before]: [ComplexMessage] = upstream;
	const [after]: [ComplexMessage] = text;
	const problems = [
		...listDifference("declarations", before.declarations, after.declarations),
		...listDifference("selectors", before.selectors, after.selectors),
		...listDifference(
			"branches",
			Object.keys(before.match),
			Object.keys(after.match),
		),
	];
	for (const [branch, pattern] of Object.entries(before.match)) {
		const ours = Object.hasOwn(after.match, branch)
			? after.match[branch]
			: undefined;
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
	baseEn?: Catalog,
): string[] {
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(replacements)) {
		if (!Object.hasOwn(entry, locale)) continue;
		const { upstream, text } = entry[locale] as Replacement;
		const at = `${key} [${locale}]`;
		const current = Object.hasOwn(base, key) ? base[key] : undefined;
		if (Object.hasOwn(overlay, key)) {
			problems.push(
				`${at}: also in messages-osb/${locale}.json; keep one of the two`,
			);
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
		if (!sameMessage(current, upstream)) {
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
		const enValue =
			locale !== "en" && baseEn && Object.hasOwn(baseEn, key)
				? baseEn[key]
				: undefined;
		const shape = messageShapeDifference(current, text, enValue);
		if (
			shape.length === 0 &&
			sameMessage(current, inUpstreamOrder(current, text))
		) {
			problems.push(`${at}: upstream now has our text; delete the entry`);
			continue;
		}
		for (const difference of shape) {
			problems.push(`${at}: ${difference}`);
		}
	}
	return problems;
}

/** The base catalog with one locale's replacements swapped in place, in upstream's order. */
export function applyReplacements(
	replacements: Replacements,
	locale: string,
	base: Catalog,
): Catalog {
	const result: Catalog = { ...base };
	for (const [key, entry] of Object.entries(replacements)) {
		if (!Object.hasOwn(entry, locale)) continue;
		const { text } = entry[locale] as Replacement;
		result[key] = Object.hasOwn(base, key)
			? inUpstreamOrder(base[key] as CatalogValue, text)
			: text;
	}
	return result;
}
