import { LOCALES } from "@ceraui/i18n";
import { initLocale } from "@ceraui/i18n/svelte";
import { describe, expect, it, vi } from "vitest";

import {
	languagePreloadPlugin,
	languagePreloadScript,
} from "../../vite.language-preload";

const files = {
	de: "/assets/language-de-11111111.js",
	en: "/assets/language-en-22222222.js",
};

/** Runs the script as the page would and returns what it asked for. */
function preloaded(
	getItem: () => string | null,
	language: string | undefined = "en-US",
	shipped: Record<string, string> = files,
): Record<string, unknown> {
	const links: Record<string, unknown>[] = [];
	new Function(
		"document",
		"localStorage",
		"navigator",
		languagePreloadScript(shipped),
	)(
		{
			createElement: () => ({}),
			head: {
				appendChild: (link: Record<string, unknown>) => links.push(link),
			},
		},
		{ getItem },
		{ language },
	);
	expect(links).toHaveLength(1);
	return links[0] ?? {};
}

describe("language preload script", () => {
	it("asks for the saved language", () => {
		expect(
			preloaded(() => '{"code":"de","name":"Deutsch","flag":"🇩🇪"}'),
		).toEqual({ rel: "modulepreload", href: files.de });
	});

	it.each([
		["nothing saved", () => null],
		["a damaged value", () => "{"],
		["a language that is not shipped", () => '{"code":"xx"}'],
		[
			"storage that is blocked",
			() => {
				throw new Error("denied");
			},
		],
	])("asks for English with %s", (_case, getItem) => {
		expect(preloaded(getItem)).toEqual({
			rel: "modulepreload",
			href: files.en,
		});
	});
});

describe("language preload script and the app", () => {
	const shipped = Object.fromEntries(
		LOCALES.map(({ code }) => [code, `/assets/language-${code}-11111111.js`]),
	);

	it.each([
		[undefined, "de-DE", "de"],
		[undefined, "de", "de"],
		[undefined, "pt-BR", "pt-BR"],
		[undefined, "pt-PT", "en"],
		[undefined, "es-US", "es"],
		[undefined, "sv-SE", "en"],
		[undefined, undefined, "en"],
		["en", "de-DE", "en"],
		["fr", "de-DE", "fr"],
		["xx", "de-DE", "de"],
	])(
		"pick the same file: saved %s on a phone set to %s is %s",
		async (saved, language, code) => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const stored =
				saved === undefined ? null : JSON.stringify({ code: saved });
			expect(preloaded(() => stored, language ?? "", shipped).href).toBe(
				shipped[code],
			);
			expect(
				await initLocale({ saved, navigatorLanguage: language ?? "" }),
			).toBe(code);
			vi.restoreAllMocks();
		},
	);
});

describe("language preload plugin", () => {
	const hook = languagePreloadPlugin().transformIndexHtml as unknown as {
		handler(html: string, context: { bundle?: unknown }): string | undefined;
	};
	const locale = (code: string) => ({
		type: "chunk",
		facadeModuleId: `/repo/packages/i18n/generated/locales/${code}.js`,
		fileName: `assets/language-${code}-11111111.js`,
	});
	const page =
		'<head><script type="module" src="/a.js"></script><link rel="stylesheet" href="/a.css"></head>';

	it("stands before the page's own files and names each language file", () => {
		const html = hook.handler(page, {
			bundle: {
				a: locale("en"),
				b: locale("pt-BR"),
				c: { type: "asset", fileName: "assets/a.css" },
			},
		});
		expect(html).toBe(
			page.replace(
				"<head>",
				`<head><script>${languagePreloadScript({
					en: "/assets/language-en-11111111.js",
					"pt-BR": "/assets/language-pt-BR-11111111.js",
				})}</script>\n    `,
			),
		);
	});

	it("leaves the dev server's page alone", () => {
		expect(hook.handler(page, {})).toBeUndefined();
	});

	it("fails a build whose English file it cannot find", () => {
		expect(() => hook.handler(page, { bundle: { b: locale("de") } })).toThrow(
			"no English file",
		);
	});
});
