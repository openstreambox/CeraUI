import { messageKeys, readMergedCatalog } from "../scripts/catalog-overlay.js";
import { describe, expect, it } from "bun:test";

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { namespaceOf } from "../scripts/generate-registry.js";
import { toSafeModuleId } from "../scripts/module-id.js";

// ---------------------------------------------------------------------------
// FACADE REGISTRY GATE.
//
// The registry is what makes `m["a.b.c"]` work: paraglide's own exports resolve
// bracket access against nothing unless every per-message module has been
// imported, and importing its umbrella `messages.js` to achieve that would put
// every language into whatever chunk touches i18n. These tests pin the barrels
// against the files paraglide really emitted, and pin `resolveMessageKey`'s
// fallback against the legacy per-site resolvers it replaces.
//
// `setup.ts` registers the barrels for this process, so every read here goes
// through them. `locale-files.test.ts` covers the one-file-per-language route.
// ---------------------------------------------------------------------------

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED = join(PACKAGE_ROOT, "generated");

const registry = (await import(
	join(GENERATED, "registry.js")
)) as typeof import("../generated/registry.js");

const catalogKeys = messageKeys(readMergedCatalog("en"));

describe("generated namespace barrels", () => {
	const namespaces = [...new Set(catalogKeys.map(namespaceOf))].sort();
	const barrel = (namespace: string) =>
		readFileSync(join(GENERATED, "namespaces", `${namespace}.js`), "utf8");

	it("imports message functions directly rather than materializing namespace objects", () => {
		for (const namespace of namespaces) {
			// One export-getter object per key would bloat a standalone bundle
			expect(barrel(namespace)).not.toMatch(/import\s+\*\s+as/);
			expect(barrel(namespace)).toMatch(/import\s*\{/);
		}
	});

	it("covers every catalog key exactly once, in the namespace of its first segment", () => {
		const covered = namespaces.flatMap((namespace) =>
			[...barrel(namespace).matchAll(/^\t\["(.+)"\]: _\d+,$/gm)].map(([, key]) => {
				expect(namespaceOf(key as string)).toBe(namespace);
				return key as string;
			}),
		);
		expect(covered.sort()).toEqual([...catalogKeys].sort());
	});

	it("names a module paraglide actually emitted, for every key", () => {
		const missing = catalogKeys.filter(
			(key) =>
				!existsSync(
					join(PACKAGE_ROOT, "src", "paraglide", "messages", `${toSafeModuleId(key)}.js`),
				),
		);
		expect(missing).toEqual([]);
	});

	it("lists every namespace, all of them registered statically here", () => {
		expect([...registry.NAMESPACES].sort()).toEqual(namespaces as never);
		for (const namespace of registry.NAMESPACES) {
			expect(registry.isNamespaceLoaded(namespace)).toBe(true);
		}
	});
});

describe("registry bracket access", () => {
	it("preserves the exact compiled function for every catalog key", async () => {
		// Given Paraglide's complete export map, independently of the barrels
		const compiled: Readonly<Record<string, unknown>> = await import(
			join(PACKAGE_ROOT, "src/paraglide/messages.js")
		);
		// When reading every registered function
		for (const key of catalogKeys) {
			// Then locale dispatch, interpolation and metadata remain the same function
			expect(typeof compiled[key]).toBe("function");
			expect(registry.getMessage(key)).toBe(compiled[key]);
		}
	});

	it("resolves a verbatim dotted key", () => {
		expect(registry.m["live.setup.title"]?.()).toBe("Stream setup");
	});

	it("renders an explicit locale without touching global state", () => {
		expect(registry.m["live.setup.title"]?.(undefined, { locale: "ar" })).toBe(
			"إعداد البث",
		);
	});

	it("exposes every catalog key once every namespace is registered", () => {
		expect(Object.keys(registry.m).length).toBe(catalogKeys.length);
	});
});

describe("resolveMessageKey", () => {
	it("renders a known key", () => {
		expect(registry.resolveMessageKey("live.setup.title")).toBe("Stream setup");
	});

	it("returns an unknown key AS ITSELF — the legacy per-site fallback, verbatim", () => {
		expect(registry.resolveMessageKey("no.such.key")).toBe("no.such.key");
		expect(registry.resolveMessageKey("")).toBe("");
	});

	it("passes params through to the message", () => {
		expect(
			registry.resolveMessageKey("live.setup.linksReady", { count: 5 }),
		).toBe("5 links ready");
		expect(
			registry.resolveMessageKey("live.setup.linksReady", { count: 1 }),
		).toBe("1 link ready");
	});

	it("does not throw when an unknown key is given params", () => {
		expect(registry.resolveMessageKey("no.such.key", { count: 3 })).toBe(
			"no.such.key",
		);
	});
});

describe("no-umbrella-import rule", () => {
	it("keeps paraglide's all-message umbrella out of the generated facade", () => {
		const generatedSources = [
			join(GENERATED, "registry.js"),
			join(GENERATED, "runtime.js"),
			join(GENERATED, "namespaces", "live.js"),
		];
		for (const file of generatedSources) {
			expect(readFileSync(file, "utf8")).not.toContain("paraglide/messages.js");
		}
	});
});
