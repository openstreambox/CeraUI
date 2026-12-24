import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Catalog, CatalogValue } from "../scripts/catalog-overlay.js";
import {
	CATALOG_LOCALES,
	readReplacements,
} from "../scripts/catalog-overlay.js";
import {
	applyReplacements,
	checkReplacementStructure,
	messageShapeDifference,
	patternArguments,
	replacementProblems,
	replacementStructureProblems,
} from "../scripts/catalog-replacements.js";
import {
	ALL_LOCALES,
	readReplacedOracle,
	readUpstreamOracle,
} from "./helpers/catalog.js";
import { withCatalogs } from "./helpers/scratch-package.js";

const LINKS: CatalogValue = [
	{
		declarations: ["input count", "local countPlural = count: plural"],
		selectors: ["countPlural"],
		match: {
			"countPlural=one": "{count} link",
			"countPlural=other": "{count} links",
		},
	},
];
const links = (change: Partial<(typeof LINKS)[0]>): CatalogValue => [
	{ ...LINKS[0], ...change },
];

const problems = (
	current: CatalogValue | undefined,
	upstream: CatalogValue,
	text: CatalogValue,
	overlay: Catalog = {},
) =>
	replacementProblems(
		{ "a.b": { de: { upstream, text } } },
		"de",
		current === undefined ? {} : { "a.b": current },
		overlay,
	).join("\n");

describe("a replacement that fits", () => {
	test("has no problems and keeps upstream's key order", () => {
		expect(problems("Old {name}", "Old {name}", "{name}, new")).toBe("");
		const replaced = applyReplacements(
			{ b: { de: { upstream: "2", text: "two" } } },
			"de",
			{ a: "1", b: "2", c: "3" },
		);
		expect(Object.entries(replaced)).toEqual([
			["a", "1"],
			["b", "two"],
			["c", "3"],
		]);
	});

	test("leaves a locale it does not list alone", () => {
		const one = { a: { de: { upstream: "1", text: "eins" } } };
		expect(replacementProblems(one, "fr", { a: "1 changed" }, {})).toEqual([]);
		expect(applyReplacements(one, "fr", { a: "1" })).toEqual({ a: "1" });
	});

	test("accepts a plural with new words and arguments in another place", () => {
		const ours = links({
			match: {
				"countPlural=one": "Link: {count}",
				"countPlural=other": "Links: {count}",
			},
		});
		expect(problems(LINKS, LINKS, ours)).toBe("");
		expect(
			problems("{a} and {b}", "{a} and {b}", "{b}, then {a}, then {b}"),
		).toBe("");
	});
});

describe("a replacement that no longer fits", () => {
	test("prints the line to change when upstream reworded the text", () => {
		const message = problems('Now "new"', "Old", "Ours");
		expect(message).toContain("a.b [de]: upstream changed this text");
		expect(message).toContain('recorded: "Old"');
		expect(message).toContain('ours:     "Ours"');
		expect(message).toContain('      "upstream": "Now \\"new\\"",');
	});

	test("compares plural records branch by branch", () => {
		const changed = links({
			match: {
				"countPlural=one": "{count} path",
				"countPlural=other": "{count} links",
			},
		});
		expect(problems(changed, LINKS, LINKS)).toContain(
			"upstream changed this text",
		);
	});

	test("refuses a key upstream no longer has", () => {
		expect(problems(undefined, "Old", "Ours")).toContain(
			"not in messages/de.json any more",
		);
	});

	test("refuses a text upstream has adopted", () => {
		expect(problems("Ours", "Old", "Ours")).toContain(
			"upstream now has our text",
		);
		expect(problems("Same", "Same", "Same")).toContain(
			"upstream now has our text",
		);
	});

	test("refuses upstream's text in another order or with its fields in another order", () => {
		const reversed = links({
			declarations: [...LINKS[0].declarations].reverse(),
		});
		expect(problems(LINKS, LINKS, reversed)).toContain(
			"upstream now has our text",
		);
		const [{ declarations, selectors, match }] = LINKS as [(typeof LINKS)[0]];
		const fieldsMoved: CatalogValue = [{ match, selectors, declarations }];
		expect(problems(LINKS, LINKS, fieldsMoved)).toContain(
			"upstream now has our text",
		);
		expect(problems(LINKS, fieldsMoved, "x")).not.toContain(
			"upstream changed this text",
		);
	});

	test("refuses a key that is also an overlay key, and the schema line", () => {
		expect(problems("Old", "Old", "Ours", { "a.b": "x" })).toContain(
			"also in messages-osb/de.json",
		);
		expect(
			replacementProblems(
				{ $schema: { de: { upstream: "a", text: "b" } } },
				"de",
				{ $schema: "a" },
				{},
			),
		).toEqual(["$schema [de]: not a message"]);
	});
});

describe("a replacement may change words only", () => {
	test.each<[string, CatalogValue, CatalogValue, string]>([
		[
			"placeholder dropped",
			"Hi {name}",
			"Hi",
			"placeholders missing in ours: name",
		],
		["placeholder added", "Hi", "Hi {name}", "placeholders only in ours: name"],
		[
			"placeholder renamed",
			"Hi {name}",
			"Hi {user}",
			"placeholders only in ours: user",
		],
		[
			"placeholder spaced",
			"Hi {name}",
			"Hi { name }",
			"placeholders only in ours:  name ",
		],
		[
			"placeholder escaped",
			"Hi {name}",
			"Hi {na\\Xme}",
			"placeholders only in ours: na\\Xme",
		],
		[
			"nested argument",
			"Hi {name}",
			"{count, plural, one {{name}} other {}}",
			"nested braces",
		],
		[
			"unbalanced brace",
			"Hi {name}",
			"Hi {name",
			"unbalanced or nested braces",
		],
		[
			"plain text became a plural",
			"{count} links",
			LINKS,
			"one is a plain text",
		],
		[
			"plural became a plain text",
			LINKS,
			"{count} links",
			"one is a plain text",
		],
		[
			"input dropped",
			LINKS,
			links({ declarations: ["input count"] }),
			"declarations missing in ours: local",
		],
		[
			"input added",
			LINKS,
			links({ declarations: [...LINKS[0].declarations, "input name"] }),
			"declarations only in ours: input name",
		],
		[
			"a branch named like an object member",
			links({ match: { ...LINKS[0].match, toString: "{count}" } }),
			LINKS,
			"branches missing in ours: toString",
		],
		[
			"selector dropped",
			LINKS,
			links({ selectors: [] }),
			"selectors missing in ours: countPlural",
		],
		[
			"selector added",
			LINKS,
			links({ selectors: ["countPlural", "kind"] }),
			"selectors only in ours: kind",
		],
		[
			"branch dropped",
			LINKS,
			links({ match: { "countPlural=other": "{count} links" } }),
			"branches missing in ours: countPlural=one",
		],
		[
			"branch added",
			LINKS,
			links({
				match: { ...LINKS[0].match, "countPlural=few": "{count} links" },
			}),
			"branches only in ours: countPlural=few",
		],
		[
			"argument dropped in one branch",
			LINKS,
			links({ match: { ...LINKS[0].match, "countPlural=other": "links" } }),
			"branch countPlural=other: placeholders missing in ours: count",
		],
		[
			"argument added in one branch",
			LINKS,
			links({
				match: {
					...LINKS[0].match,
					"countPlural=one": "{count} link of {total}",
				},
			}),
			"branch countPlural=one: placeholders only in ours: total",
		],
	])("%s", (_name, upstream, text, expected) => {
		expect(messageShapeDifference(upstream, text).join("\n")).toContain(
			expected,
		);
		expect(problems(upstream, upstream, text)).toContain(expected);
	});

	test("does not read an object member as our branch", () => {
		const upstream = links({
			match: { ...LINKS[0].match, toString: "{count}" },
		});
		expect(messageShapeDifference(upstream, LINKS)).toEqual([
			"branches missing in ours: toString",
		]);
	});

	test("compares declarations, selectors and branches as sets", () => {
		const reordered = links({
			declarations: [...LINKS[0].declarations].reverse(),
			match: {
				"countPlural=other": "{count} paths",
				"countPlural=one": "{count} path",
			},
		});
		expect(messageShapeDifference(LINKS, reordered)).toEqual([]);
		expect(problems(LINKS, LINKS, reordered)).toBe("");
		const twoSelectors = links({ selectors: ["countPlural", "kind"] });
		expect(
			messageShapeDifference(
				twoSelectors,
				links({ selectors: ["kind", "countPlural"] }),
			),
		).toEqual([]);
	});

	test("reads arguments as written, without regard to order or repeats", () => {
		expect(patternArguments("{b} {a} {b}")).toEqual(["a", "b"]);
		expect(patternArguments("{b} { b }")).toEqual([" b ", "b"]);
		expect(patternArguments("\\{not\\} {yes}")).toEqual(["yes"]);
		expect(patternArguments("{a\\}b}")).toBeNull();
	});

	test("allows dropping an orphan placeholder absent from en, while still requiring en placeholders", () => {
		const orphan = {
			"a.b": { de: { upstream: "Netze für {network}", text: "Netze" } },
		};
		expect(
			replacementProblems(
				orphan,
				"de",
				{ "a.b": "Netze für {network}" },
				{},
				{ "a.b": "Networks" },
			),
		).toEqual([]);
		expect(
			replacementProblems(
				orphan,
				"de",
				{ "a.b": "Netze für {network}" },
				{},
				{ "a.b": "Networks for {network}" },
			),
		).toEqual(["a.b [de]: placeholders missing in ours: network"]);
		expect(
			replacementProblems(
				{ "a.b": { en: { upstream: "Hi {name}", text: "Hi" } } },
				"en",
				{ "a.b": "Hi {name}" },
				{},
				{ "a.b": "Hi" },
			),
		).toEqual(["a.b [en]: placeholders missing in ours: name"]);
		expect(
			replacementProblems(
				{
					"a.b": {
						de: { upstream: "Netze für {network}", text: "Netze für {other}" },
					},
				},
				"de",
				{ "a.b": "Netze für {network}" },
				{},
				{ "a.b": "Networks" },
			),
		).toEqual(["a.b [de]: placeholders only in ours: other"]);
		expect(
			replacementProblems(
				{
					"a.b": {
						de: { upstream: "Hallo {name}", text: "Hallo" },
					},
				},
				"de",
				{ "a.b": "Hallo {name}" },
				{},
				{ "a.b": "Hi {user}" },
			),
		).toEqual(["a.b [de]: placeholders missing in ours: name"]);
	});
});

describe("the file itself", () => {
	const structure = (parsed: Record<string, unknown>) =>
		replacementStructureProblems(parsed, CATALOG_LOCALES).join("\n");

	test.each<[string, Record<string, unknown>, string]>([
		[
			"unknown locale",
			{ a: { xx: { upstream: "1", text: "2" } } },
			"a [xx]: unknown locale",
		],
		["no locale", { a: {} }, "a: expected an object with at least one locale"],
		["a bare text", { a: "x" }, "a: expected an object"],
		[
			"no record",
			{ a: { de: { text: "2" } } },
			'a [de]: expected exactly "upstream" and "text"',
		],
		[
			"an extra member",
			{ a: { de: { upstream: "1", text: "2", note: "" } } },
			"a [de]: expected exactly",
		],
		[
			"not a message",
			{ a: { de: { upstream: "1", text: 2 } } },
			"a [de]: expected exactly",
		],
	])("refuses %s", (_name, parsed, expected) => {
		expect(structure(parsed)).toContain(expected);
	});

	test("reads object member names as ordinary keys", () => {
		const parsed = JSON.parse(
			'{"toString":{"de":{"upstream":"1","text":"2"}},"__proto__":{"de":{"upstream":"3","text":"4"}}}',
		);
		const { replacements, problems: found } = checkReplacementStructure(
			parsed,
			CATALOG_LOCALES,
		);
		expect(found).toEqual([]);
		expect(Object.keys(replacements)).toEqual(["toString", "__proto__"]);
		expect(({} as Record<string, unknown>).de).toBeUndefined();
		expect(
			replacementProblems(replacements, "de", { toString: "1" }, {}),
		).toEqual([
			"__proto__ [de]: not in messages/de.json any more; delete the entry, or move its text to messages-osb/ if a screen still shows it",
		]);
		expect(
			replacementProblems(replacements, "de", {}, {}).map(
				(line) => line.split(":")[0],
			),
		).toEqual(["toString [de]", "__proto__ [de]"]);
	});

	test("accepts plain and plural entries", () => {
		expect(
			structure({
				a: { de: { upstream: "1", text: "2" } },
				b: { fr: { upstream: LINKS, text: LINKS } },
			}),
		).toBe("");
	});
});

describe("the frozen renders", () => {
	test.each([...ALL_LOCALES])(
		"%s: cover exactly the replaced keys of the upstream oracle",
		(locale) => {
			const upstream = readUpstreamOracle(locale);
			const replaced = Object.entries(readReplacements())
				.filter(
					([key, entry]) =>
						Object.hasOwn(entry, locale) && Object.hasOwn(upstream, key),
				)
				.map(([key]) => key)
				.sort();
			const ours = readReplacedOracle(locale);
			expect(Object.keys(ours).sort()).toEqual(replaced);
			for (const key of replaced)
				expect(ours[key], key).not.toEqual(upstream[key]);
		},
	);
});

describe("the compiler", () => {
	const write = (root: string, replacements: unknown) =>
		writeFileSync(
			join(root, "messages-osb", "replacements.json"),
			typeof replacements === "string"
				? replacements
				: JSON.stringify(replacements),
		);

	test("ships the replacement in the listed locale and upstream's text elsewhere", async () => {
		await withCatalogs(async (root, compile) => {
			write(root, {
				"base.label": { de: { upstream: "Base", text: "Basis" } },
			});
			const result = compile();
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			const registry = Bun.spawnSync(
				[process.execPath, "scripts/generate-registry.ts"],
				{ cwd: root },
			);
			expect(registry.exitCode).toBe(0);
			const { registerAllNamespaces } = await import(
				pathToFileURL(join(root, "generated/eager.js")).href
			);
			const { m } = await import(
				pathToFileURL(join(root, "generated/registry.js")).href
			);
			registerAllNamespaces();
			for (const locale of ALL_LOCALES) {
				expect(m["base.label"]({}, { locale })).toBe(
					locale === "de" ? "Basis" : "Base",
				);
			}
		});
	});

	test("reports the problems of every locale at once and compiles nothing", async () => {
		await withCatalogs((root, compile) => {
			write(root, {
				"base.label": {
					de: { upstream: "Older", text: "Basis" },
					fr: { upstream: "Base", text: "Base {name}" },
				},
				"gone.label": { es: { upstream: "x", text: "y" } },
			});
			const result = compile();
			const output = result.stderr.toString();
			expect(result.exitCode).not.toBe(0);
			expect(output).toContain("replacements.json: 3 problem(s)");
			expect(output).toContain('"upstream": "Base",');
			expect(output).toContain(
				"base.label [fr]: placeholders only in ours: name",
			);
			expect(output).toContain(
				"gone.label [es]: not in messages/es.json any more",
			);
			const checkout = join(root, "../..");
			expect(existsSync(join(root, "src/paraglide"))).toBe(false);
			expect(existsSync(join(checkout, ".build-cache"))).toBe(false);
		});
	});

	test("reports a malformed entry together with the problems of the others", async () => {
		await withCatalogs((root, compile) => {
			write(root, {
				"base.label": {
					xx: { upstream: "Base", text: "B" },
					de: { upstream: "Older", text: "Basis" },
				},
				"gone.label": { es: { upstream: "x", text: "y" } },
			});
			const output = compile().stderr.toString();
			expect(output).toContain("replacements.json: 3 problem(s)");
			expect(output).toContain("base.label [xx]: unknown locale");
			expect(output).toContain("base.label [de]: upstream changed this text");
			expect(output).toContain(
				"gone.label [es]: not in messages/es.json any more",
			);
		});
	});

	test("ships our words in upstream's order, so the same branch wins", async () => {
		const message = (
			selectors: string[],
			match: Record<string, string>,
		): CatalogValue => [
			{ declarations: ["input a", "input b"], selectors, match },
		];
		const upstream = message(["a", "b"], {
			"a=x, b=*": "A",
			"a=*, b=y": "B",
			"a=*, b=*": "none",
		});
		const ours = message(["b", "a"], {
			"a=*, b=y": "B2",
			"a=x, b=*": "A2",
			"a=*, b=*": "none2",
		});
		await withCatalogs(async (root, compile) => {
			for (const locale of ALL_LOCALES) {
				writeFileSync(
					join(root, "messages", `${locale}.json`),
					JSON.stringify({ "base.label": upstream }),
				);
			}
			write(root, { "base.label": { de: { upstream, text: ours } } });
			const result = compile();
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			const registry = Bun.spawnSync(
				[process.execPath, "scripts/generate-registry.ts"],
				{ cwd: root },
			);
			expect(registry.exitCode).toBe(0);
			const { registerAllNamespaces } = await import(
				pathToFileURL(join(root, "generated/eager.js")).href
			);
			const { m } = await import(
				pathToFileURL(join(root, "generated/registry.js")).href
			);
			registerAllNamespaces();
			expect(m["base.label"]({ a: "x", b: "y" }, { locale: "en" })).toBe("A");
			expect(m["base.label"]({ a: "x", b: "y" }, { locale: "de" })).toBe("A2");
			expect(m["base.label"]({ a: "z", b: "y" }, { locale: "de" })).toBe("B2");
		});
	});

	test("refuses an argument the compiler would not fill", async () => {
		await withCatalogs((root, compile) => {
			for (const locale of ALL_LOCALES) {
				writeFileSync(
					join(root, "messages", `${locale}.json`),
					'{"base.label":"Hi {name}"}',
				);
			}
			write(root, {
				"base.label": { de: { upstream: "Hi {name}", text: "Hallo { name }" } },
			});
			const result = compile();
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr.toString()).toContain(
				"base.label [de]: placeholders only in ours:  name ",
			);
		});
	});

	test.each<[string, string, RegExp]>([
		[
			"a key listed twice",
			'{"base.label":{},"base.label":{}}',
			/replacements\.json: duplicate keys: base\.label/,
		],
		["invalid JSON", "{", /replacements\.json: invalid JSON/],
		[
			"an unknown locale",
			'{"base.label":{"xx":{"upstream":"Base","text":"B"}}}',
			/unknown locale/,
		],
	])("refuses %s", async (_name, raw, expected) => {
		await withCatalogs((root, compile) => {
			write(root, raw);
			const result = compile();
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr.toString()).toMatch(expected);
		});
	});
});
