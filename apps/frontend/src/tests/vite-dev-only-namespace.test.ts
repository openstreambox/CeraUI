import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	DEV_ONLY_NAMESPACES,
	devOnlyI18nNamespacePlugin,
} from "../../vite.i18n";

const SOURCE = `export const messages = {
	"devtools.title": "Developer tools",
	"live.devtools.": "kept",
	"live.setup.title": "Stream setup",
};
`;

describe("dev-only messages in the language files", () => {
	let root = "";
	let languageFile = "";

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "ceraui-dev-only-"));
		const locales = join(root, "packages/i18n/generated/locales");
		mkdirSync(locales, { recursive: true });
		languageFile = join(locales, "pt-BR.js");
		writeFileSync(languageFile, SOURCE);
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it("names devtools, whose only consumers are import.meta.env.DEV-gated", () => {
		expect(DEV_ONLY_NAMESPACES).toEqual(["devtools"]);
	});

	it("are dropped in production and nothing else is", () => {
		const { load } = devOnlyI18nNamespacePlugin(true);
		expect(load(languageFile)).toBe(
			SOURCE.replace('\t"devtools.title": "Developer tools",\n', ""),
		);
	});

	it("leaves every other module alone", () => {
		const { load } = devOnlyI18nNamespacePlugin(true);
		const generated = "/repo/packages/i18n/generated";
		expect(load(`${generated}/namespaces/devtools.js`)).toBeNull();
		expect(load(`${generated}/registry.js`)).toBeNull();
		expect(load(`${generated}/locales/compiled/messages/en.js`)).toBeNull();
	});

	it("is inert in development, where DevTools is reachable", () => {
		expect(devOnlyI18nNamespacePlugin(false).load(languageFile)).toBeNull();
	});
});
