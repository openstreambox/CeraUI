import type { IndexHtmlTransformContext, Plugin } from "vite";

import { languageOfChunk } from "./vite.i18n.ts";

/**
 * Inline script that asks for the active language's file together with the other
 * files of the page. Only the app's code knows the language, so without this the
 * request waits until all of that code has arrived: one more round trip before
 * anything shows. It goes by the same order as `resolveInitialLocale`: what
 * `src/lib/stores/locale.svelte.ts` saved, then the browser's language, then
 * English. A wrong guess costs a download, never the text: the app still imports
 * the file itself.
 */
export function languagePreloadScript(files: Record<string, string>): string {
	return [
		"(function(){",
		`var files=${JSON.stringify(files)},code,own=navigator.language||"";`,
		'try{code=JSON.parse(localStorage.getItem("locale")).code}catch(e){}',
		'var link=document.createElement("link");',
		'link.rel="modulepreload";',
		'link.href=files[code]||files[own]||files[own.split("-")[0]]||files.en;',
		"document.head.appendChild(link)",
		"})()",
	].join("");
}

/**
 * Puts that script ahead of the page's own files. It has to stand before the
 * stylesheets: a script after one waits for it. Nothing to do on the dev server.
 */
export function languagePreloadPlugin(): Plugin {
	return {
		name: "ceraui:language-preload",
		transformIndexHtml: {
			order: "post",
			handler(html: string, { bundle }: IndexHtmlTransformContext) {
				if (!bundle) return;
				const files: Record<string, string> = {};
				for (const chunk of Object.values(bundle)) {
					if (chunk.type !== "chunk") continue;
					const language = languageOfChunk(chunk);
					if (language) files[language] = `/${chunk.fileName}`;
				}
				const entry = html.indexOf('<script type="module"');
				if (!files.en || entry === -1) {
					throw new Error(
						"language preload: no English file or no entry script in the build",
					);
				}
				return `${html.slice(0, entry)}<script>${languagePreloadScript(files)}</script>\n    ${html.slice(entry)}`;
			},
		},
	};
}
