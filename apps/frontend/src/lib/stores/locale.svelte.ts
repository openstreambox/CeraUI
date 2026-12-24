// Locale store using Svelte 5 runes with persistence
import "svelte-persistent-runes";

import type { existingLocales } from "@ceraui/i18n";

export type LocaleInfo = (typeof existingLocales)[number];

// No default: whatever stands here is saved at once and from then on looks like a
// choice, so a phone would never get to start in its own language.
let locale = $persist<LocaleInfo | undefined>(undefined, "locale");

/** The language somebody picked in this browser; undefined until then. */
export function getLocale(): LocaleInfo | undefined {
	return locale;
}

export function setLocale(newLocale: LocaleInfo): void {
	locale = newLocale;
}

// Legacy-compatible store-like object for easier migration
export const localeStore = {
	get value() {
		return locale;
	},
	set: setLocale,
};
