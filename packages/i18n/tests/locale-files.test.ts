import { beforeAll, describe, expect, it } from "bun:test";

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CATALOG_LOCALES,
	messageKeys,
	readMergedCatalogs,
} from "../scripts/catalog-overlay.js";
import { isPlainMessage, localeFileSource } from "../scripts/compile-locales.js";

// ---------------------------------------------------------------------------
// ONE FILE PER LANGUAGE.
//
// The app renders from `generated/locales/<locale>.js`, every other gate in this
// package from paraglide's per-message modules. The first block proves that both
// say the same, key by key; the second runs the real registry without the
// statically registered catalog, as the app does.
// ---------------------------------------------------------------------------

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED = join(PACKAGE_ROOT, "generated");

type Text = string | ((inputs: Record<string, unknown>) => string);
type Compiled = (
	inputs?: Record<string, unknown>,
	options?: { locale?: string },
) => string;

const catalogs = readMergedCatalogs();
const keys = messageKeys(catalogs.get("en") ?? {}).sort();

async function languageFile(locale: string): Promise<Record<string, Text>> {
	const file = await import(join(GENERATED, "locales", `${locale}.js`));
	return file.messages;
}

/** Every variable name used anywhere, so a message gets whatever it asks for. */
function inputsFor(count: number): Record<string, unknown> {
	return new Proxy(
		{},
		{
			get: (_target, name) =>
				typeof name !== "string" ? undefined : name === "count" ? count : `<${name}>`,
		},
	);
}

describe("language files", () => {
	it("exist for every language, and each holds the complete catalog", async () => {
		for (const locale of CATALOG_LOCALES) {
			expect(Object.keys(await languageFile(locale)).sort()).toEqual(keys);
		}
	});

	it("render every message exactly as its per-message module does", async () => {
		const compiled: Record<string, Compiled> = await import(
			join(PACKAGE_ROOT, "src/paraglide/messages.js")
		);
		for (const locale of CATALOG_LOCALES) {
			const messages = await languageFile(locale);
			const different = keys.filter((key) =>
				[0, 1, 2, 3, 5, 11, 100].some((count) => {
					const inputs = inputsFor(count);
					const text = messages[key] as Text;
					const rendered = typeof text === "function" ? text(inputs) : text;
					return rendered !== compiled[key]?.(inputs, { locale });
				}),
			);
			expect({ locale, different }).toEqual({ locale, different: [] });
		}
	});

	it("never name another language", () => {
		for (const locale of CATALOG_LOCALES) {
			const source = readFileSync(join(GENERATED, "locales", `${locale}.js`), "utf8");
			const imported = [...source.matchAll(/from "(.+?)"/g)].map(([, from]) => from);
			expect(imported).toEqual([`./compiled/messages/${locale}.js`]);
			expect(
				existsSync(join(GENERATED, "locales/compiled/messages", `${locale}.js`)),
			).toBe(true);
		}
	});
});

describe("localeFileSource", () => {
	it("compiles only what has variables, plural forms or escapes", () => {
		expect(isPlainMessage("Plain text")).toBe(true);
		expect(isPlainMessage("With {name}")).toBe(false);
		expect(isPlainMessage("Escaped \\{brace\\}")).toBe(false);
		expect(isPlainMessage([{ match: {} }] as never)).toBe(false);
	});

	it("writes one key per line", () => {
		const source = localeFileSource("en", { "b.two": "Two\nlines", "a.one": "One" });
		expect(source).toContain(
			'export const messages = {\n\t"a.one": "One",\n\t"b.two": "Two\\nlines",\n};\n',
		);
		expect(source).not.toContain("import");
	});
});

describe("registry with one language at a time", () => {
	// A second module instance: `setup.ts` filled the first one with everything.
	type Registry = typeof import("../generated/registry.js");
	type Runtime = typeof import("../generated/runtime.js");
	let registry: Registry;
	let runtime: Runtime;
	const title = (locale: string) =>
		(catalogs.get(locale) as Record<string, string>)["live.setup.title"] as string;

	beforeAll(async () => {
		registry = await import(join(GENERATED, "registry.js?one-language"));
		runtime = await import(join(GENERATED, "runtime.js"));
	});

	it("knows nothing before a language is loaded", () => {
		expect(registry.isLocaleLoaded("en")).toBe(false);
		expect(registry.getMessage("live.setup.title")).toBeUndefined();
		expect(registry.m["live.setup.title"]?.()).toBe("live.setup.title");
	});

	it("renders the only loaded language even while another one is active", async () => {
		await registry.ensureLocale("de");
		expect(registry.isLocaleLoaded("de")).toBe(true);
		expect(runtime.getLocale()).toBe("en");
		expect(registry.m["live.setup.title"]?.()).toBe(title("de"));
	});

	it("follows the active language, also through a function read earlier", async () => {
		const read = registry.getMessage("live.setup.title");
		await registry.ensureLocale("en");
		expect(read?.()).toBe(title("en"));
		runtime.setLocale("de", { reload: false });
		try {
			expect(read?.()).toBe(title("de"));
			expect(registry.m["live.setup.linksReady"]?.({ count: 1 })).not.toBe(
				registry.m["live.setup.linksReady"]?.({ count: 5 }),
			);
			expect(read?.(undefined, { locale: "en" })).toBe(title("en"));
			// Not loaded: the text of the active language, never the key
			expect(read?.(undefined, { locale: "ar" })).toBe(title("de"));
		} finally {
			runtime.setLocale("en", { reload: false });
		}
	});

	it("lists every key and echoes an unknown one", () => {
		expect(Object.keys(registry.m).sort()).toEqual(keys);
		expect("live.setup.title" in registry.m).toBe(true);
		expect("no.such.key" in registry.m).toBe(false);
		expect(registry.resolveMessageKey("no.such.key")).toBe("no.such.key");
		expect(registry.resolveMessageKey("constructor")).toBe("constructor");
	});

	it("rejects a language the catalog does not have", async () => {
		await expect(registry.ensureLocale("tlh")).rejects.toThrow(/Unknown locale/);
		await expect(registry.ensureLocale("constructor")).rejects.toThrow(/Unknown locale/);
	});
});
