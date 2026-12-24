/**
 * `@ceraui/i18n/svelte` — the ONE facade every frontend call site imports.
 *
 * A thin Svelte 5 runes store over the paraglide runtime plus the generated
 * message registry. Four things are deliberate:
 *
 * 1. **`m` is a reactive proxy, but the calls stay synchronous.** Its `get` trap
 *    reads the locale rune, so `m["live.setup.title"]()` inside a template
 *    registers a dependency on the locale and re-renders on a switch — while
 *    still being a plain synchronous call with no await and no store subscription.
 *
 * 2. **`setLocale` owns the re-render AND the DOM.** Paraglide calls
 *    `setLocale(next, { reload: false })` a "narrow escape hatch": it updates the
 *    runtime's own locale and nothing else — no Svelte re-render, no
 *    `<html lang>`, no `<html dir>`. All three are this module's job.
 *
 * 3. **Direction comes from `RTL_LANGUAGES`, not `getTextDirection()`.**
 *    Paraglide ships a `getTextDirection(locale)` helper that would answer the
 *    same thing for `ar` today, but the e2e locale-parity spec is written against
 *    our own list and that list carries languages we have not shipped yet. The
 *    switch would be silent and is not made.
 *
 * 4. **A language is ONE file, loaded before it becomes active.** `initLocale()`
 *    and `switchLocale()` await it; until it is there the previous language stays
 *    on screen. A failed download therefore never leaves the page without text.
 *
 * PERSISTENCE IS NOT HERE. The saved preference lives in the frontend's existing
 * `$persist` store (`apps/frontend/src/lib/stores/locale.svelte.ts`, key
 * `"locale"`, shape unchanged) — a package under `packages/` may not reach into
 * an app. `initLocale({ saved })` takes the saved code as an argument instead.
 */

import {
	ensureLocale,
	getMessage,
	type MessageFn,
	type MessageKey,
	resolveMessageKey as registryResolveMessageKey,
	m as staticMessages,
} from "../generated/registry.js";
import {
	getLocale as paraglideGetLocale,
	setLocale as paraglideSetLocale,
} from "../generated/runtime.js";
import {
	BASE_LOCALE,
	directionFor,
	type LocaleCode,
	resolveInitialLocale,
} from "./locale-lifecycle.js";

export type {
	MessageFn,
	MessageKey,
	Namespace,
} from "../generated/registry.js";
export { isLocaleLoaded, NAMESPACES } from "../generated/registry.js";
export {
	BASE_LOCALE,
	directionFor,
	isSupportedLocale,
	LOCALES,
	type LocaleCode,
	RTL_LANGUAGES,
} from "./locale-lifecycle.js";

let localeState = $state<LocaleCode>(BASE_LOCALE);
let loadingState = $state(false);

/** The active locale. Reactive — reading it in a template tracks locale changes. */
export function getLocale(): LocaleCode {
	return localeState;
}

/** True while the file of a newly chosen language is being fetched. Reactive. */
export function isLocaleLoading(): boolean {
	return loadingState;
}

/** Mirror the active locale onto `<html lang>` / `<html dir>`. */
function syncDocumentLocale(locale: string): void {
	if (typeof document === "undefined") return;
	document.documentElement.lang = locale;
	document.documentElement.dir = directionFor(locale);
}

/**
 * Switch locale: paraglide runtime, the reactive store, and the DOM contract —
 * in that order, all synchronously. `reload: false` keeps the operator on the
 * current document; everything it declines to do is done here.
 *
 * It loads nothing. An app that loads one language at a time calls
 * {@link switchLocale}; this is the step after the load, and the whole switch for
 * a build that registered the catalog statically.
 */
export function setLocale(next: string): LocaleCode {
	const resolved = resolveInitialLocale(next, undefined);
	if (resolved.rejectedSaved !== undefined) {
		console.warn(
			`[i18n] Unknown locale ${JSON.stringify(next)}; falling back to ${BASE_LOCALE}.`,
		);
	}
	paraglideSetLocale(resolved.locale, { reload: false });
	localeState = resolved.locale;
	syncDocumentLocale(resolved.locale);
	return resolved.locale;
}

let latestSwitch = 0;

/**
 * Load a language, then switch to it. Resolves with the active locale.
 *
 * The page keeps its current language until the new one has arrived. Of several
 * overlapping calls the last one wins, whatever order the files arrive in. A
 * rejection means the file could not be loaded; the locale is then unchanged.
 */
export async function switchLocale(next: string): Promise<LocaleCode> {
	const request = ++latestSwitch;
	loadingState = true;
	try {
		await ensureLocale(resolveInitialLocale(next, undefined).locale);
	} finally {
		if (request === latestSwitch) loadingState = false;
	}
	return request === latestSwitch ? setLocale(next) : localeState;
}

export interface InitLocaleOptions {
	/** The persisted preference, read by the caller from its own `$persist` store. */
	saved?: string | undefined;
	/** Defaults to `navigator.language` when a browser is present. */
	navigatorLanguage?: string | undefined;
}

/**
 * Startup: saved preference -> `navigator.language` -> en, then load and apply it.
 * Await it before the first render: from then on every message is there, in the
 * right language, and there is no flash of the base locale.
 */
export async function initLocale(
	options: InitLocaleOptions = {},
): Promise<LocaleCode> {
	const navigatorLanguage =
		options.navigatorLanguage ??
		(typeof navigator === "undefined" ? undefined : navigator.language);
	const resolved = resolveInitialLocale(options.saved, navigatorLanguage);
	if (resolved.rejectedSaved !== undefined) {
		console.warn(
			`[i18n] Saved locale ${JSON.stringify(resolved.rejectedSaved)} is not supported; using ${resolved.locale}.`,
		);
	}
	return switchLocale(resolved.locale);
}

/** The paraglide runtime's own view of the locale — for assertions, not for rendering. */
export function getRuntimeLocale(): string {
	return paraglideGetLocale();
}

/**
 * Message accessor, keyed on the VERBATIM dotted key: `m["live.setup.title"]()`.
 * Reactive by construction — every access reads the locale rune first.
 */
export const m: Readonly<Record<MessageKey, MessageFn>> &
	Readonly<Record<string, MessageFn>> = new Proxy(
	Object.create(null) as Record<string, MessageFn>,
	{
		get(_target, key) {
			// Locale dependency: registers the template that reads any message as a
			// consumer of the locale, which is what makes a switch re-render.
			void localeState;
			if (typeof key !== "string") return undefined;
			return staticMessages[key];
		},
		has(_target, key) {
			return typeof key === "string" && getMessage(key) !== undefined;
		},
		ownKeys() {
			return Reflect.ownKeys(staticMessages);
		},
		getOwnPropertyDescriptor(_target, key) {
			if (typeof key !== "string" || getMessage(key) === undefined)
				return undefined;
			return {
				enumerable: true,
				configurable: true,
				value: staticMessages[key],
			};
		},
	},
) as Readonly<Record<MessageKey, MessageFn>> &
	Readonly<Record<string, MessageFn>>;

/**
 * Dynamic dotted-key resolution for the call sites that hold a key in a variable
 * (backend-emitted `labelKey`/`reasonKey`). Unknown key -> the key itself, which
 * is byte-identical to the legacy per-site resolvers' fallback.
 */
export function resolveMessageKey(
	key: string,
	params?: Record<string, unknown>,
): string {
	void localeState;
	return registryResolveMessageKey(key, params);
}

/** Alias for {@link resolveMessageKey} — the shape the per-site `t` helpers had. */
export const t = resolveMessageKey;
