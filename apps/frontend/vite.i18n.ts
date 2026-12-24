import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const I18N_PACKAGE = path.resolve(__dirname, "../../packages/i18n");

/**
 * Paraglide compile inputs, shared by the SPA config and the federation lib
 * config — the federated dialogs render i18n strings too, so their bundles must
 * carry compiled messages, and both builds must agree on where they come from.
 * Each config still spells out its own compiler options at the call site.
 */
export const PARAGLIDE_PROJECT = path.join(I18N_PACKAGE, "project.inlang");
export const PARAGLIDE_OUTDIR = path.join(I18N_PACKAGE, "src", "paraglide");

/**
 * Locale resolution is the in-memory global ONLY. The default strategy set also
 * writes a `PARAGLIDE_LOCALE` cookie on every switch, and CeraUI's preference is
 * owned by the existing `$persist` store under its own unchanged key — a second
 * persistence mechanism would be a silent third source of truth.
 */
export const PARAGLIDE_STRATEGY = ["globalVariable", "baseLocale"] as const;

const NAMESPACE_BARREL =
	/packages[/\\]i18n[/\\]generated[/\\]namespaces[/\\]([^/\\]+)\.js$/;
const LOCALE_FILE =
	/packages[/\\]i18n[/\\]generated[/\\]locales[/\\]([\w-]+)\.js$/;
const MESSAGE_RUNTIME =
	/packages[/\\]i18n[/\\](?:src[/\\]paraglide|generated[/\\]locales[/\\]compiled)[/\\](runtime|registry)\.js$/;

/**
 * What the language files import, and nothing else. A chunk's hash covers the
 * names of the chunks it imports, so anything added here changes the file name of
 * every language with it. The generated registry stays out: it holds the names of
 * the language files and would tie them all to each other.
 */
export const MESSAGE_RUNTIME_CHUNK = "i18n-runtime";

/** Whether the module belongs in that chunk. */
export function isMessageRuntime(id: string): boolean {
	return MESSAGE_RUNTIME.test(id);
}

/** The language a chunk carries, or `null` for any other chunk. */
export function languageOfChunk(chunk: {
	facadeModuleId?: string | null;
}): string | null {
	return LOCALE_FILE.exec(chunk.facadeModuleId ?? "")?.[1] ?? null;
}

/**
 * File name pattern for a chunk. A language file, a chunk of its own because it
 * is imported dynamically, is called `language-<locale>`: the service worker's
 * rules in `pwa.config.ts` recognise it by that. A chunk group could name it as
 * well, but then the bundler adds a second small file that re-exports it.
 */
export function chunkFileName(chunk: {
	facadeModuleId?: string | null;
}): string {
	return languageOfChunk(chunk)
		? "assets/language-[name]-[hash].js"
		: "assets/[name]-[hash].js";
}

/**
 * Namespaces whose ONLY consumers are dev-gated.
 *
 * `devtools.*` is read exclusively by `main/tabs/DevTools.svelte` and the
 * `lib/components/dev-tools/` tree, which `lib/config/index.ts` registers behind
 * a literal `import.meta.env.DEV`. Vite const-folds that to `false` for a
 * production build and prunes the whole subtree. The messages have no such gate:
 * they are data in every language file.
 */
export const DEV_ONLY_NAMESPACES: readonly string[] = ["devtools"];

/**
 * Drops the dev-only messages from the language files of a production build.
 * `compile-locales.ts` writes one key per line, which is what this relies on.
 * Development and test builds are untouched.
 */
export function devOnlyI18nNamespacePlugin(isProduction: boolean): {
	name: string;
	load(id: string): string | null;
} {
	const prefixes = DEV_ONLY_NAMESPACES.map((namespace) => `\t"${namespace}.`);
	return {
		name: "ceraui:dev-only-i18n-namespaces",
		load(id: string): string | null {
			if (!isProduction || !LOCALE_FILE.test(id)) return null;
			return readFileSync(id, "utf8")
				.split("\n")
				.filter((line) => !prefixes.some((prefix) => line.startsWith(prefix)))
				.join("\n");
		},
	};
}

const EMPTY_BARREL = "export const messages = {};\n";

/**
 * Namespaces no federated dialog (encoder, audio, server) reads.
 *
 * The federation build carries its catalog statically. These namespaces belong
 * to the device-only System Logs view; emptying their barrels keeps that copy out
 * of the federation graph. Every other barrel is narrowed key by key in
 * `vite.federation-catalog.ts`.
 */
export const FEDERATION_EXCLUDED_NAMESPACES: readonly string[] = [
	"systemLogs",
	"timeline",
];

/** Whether a module id is a barrel for a namespace the federation build omits. */
export function isFederationExcludedNamespaceBarrel(id: string): boolean {
	const barrel = NAMESPACE_BARREL.exec(id);
	return (
		barrel !== null && FEDERATION_EXCLUDED_NAMESPACES.includes(barrel[1] ?? "")
	);
}

/** Replaces the federation-excluded barrels with an empty one. Federation config only. */
export function federationExcludedI18nNamespacePlugin(): {
	name: string;
	load(id: string): string | null;
} {
	return {
		name: "ceraui:federation-excluded-i18n-namespaces",
		load(id: string): string | null {
			return isFederationExcludedNamespaceBarrel(id) ? EMPTY_BARREL : null;
		},
	};
}
