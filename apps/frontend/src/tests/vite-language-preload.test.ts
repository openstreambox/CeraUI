import { describe, expect, it } from "vitest";

import {
	languagePreloadPlugin,
	languagePreloadScript,
} from "../../vite.language-preload";

const files = {
	de: "/assets/language-de-11111111.js",
	en: "/assets/language-en-22222222.js",
};

/** Runs the script as the page would and returns what it asked for. */
function preloaded(getItem: () => string | null): Record<string, unknown> {
	const links: Record<string, unknown>[] = [];
	new Function("document", "localStorage", languagePreloadScript(files))(
		{
			createElement: () => ({}),
			head: {
				appendChild: (link: Record<string, unknown>) => links.push(link),
			},
		},
		{ getItem },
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
