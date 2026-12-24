/**
 * Loading the app's language: before the first render, and when the operator
 * picks another one.
 *
 * Every language is a file of its own and only the active one is fetched. Both
 * paths therefore need an answer for a file that does not arrive, and in neither
 * may the page lose its text.
 */
import { initLocale, LOCALES, m, switchLocale } from "@ceraui/i18n/svelte";
import { toast } from "svelte-sonner";

import { getLocale, setLocale } from "$lib/stores/locale.svelte";

import { reloadOnceAfterFetchFailure } from "./reload-once";

const FALLBACK = "en";

/**
 * Load the saved language. `main.ts` awaits this before it mounts, so no string
 * can render as its own key and no other language flashes first.
 *
 * A failed fetch gets one reload. If the file is still missing after that, this
 * visit runs in English and the saved choice stays for the next one. A rejection
 * leaves the page to the boot watchdog in index.html.
 */
export async function loadBootLanguage(): Promise<void> {
	const saved = getLocale()?.code;
	try {
		await initLocale({ saved });
	} catch (error) {
		if (reloadOnceAfterFetchFailure(error) || saved === FALLBACK) throw error;
		console.error(`Language file "${saved}" could not be loaded:`, error);
		await switchLocale(FALLBACK);
	}
}

let latestChoice = 0;

/**
 * Switch to the language the operator picked and remember it. Only the last
 * choice counts: a file that fails late does not undo a newer one.
 *
 * When its file cannot be fetched, the page keeps its language and says why. If
 * the device answers, the page is older than the device's software and needs a
 * reload. That is left to the operator: without "Remember me" it ends at the
 * sign-in page, which nobody may be sent to in the middle of a stream.
 */
export async function chooseLanguage(code: string): Promise<void> {
	const choice = ++latestChoice;
	try {
		remember(await switchLocale(code));
	} catch (error) {
		console.error(`Language file "${code}" could not be loaded:`, error);
		const answers = await deviceAnswers();
		if (choice !== latestChoice) return;
		toast.error(
			answers
				? m["notifications.uiOutOfDate"]()
				: m["offline.unreachableTitle"](),
		);
	}
}

function remember(code: string): void {
	const locale = LOCALES.find((entry) => entry.code === code);
	if (locale) setLocale(locale);
}

async function deviceAnswers(): Promise<boolean> {
	try {
		// The query keeps the service worker from answering out of its own cache.
		const { ok } = await fetch("/?reachable", {
			cache: "no-store",
			signal: AbortSignal.timeout(5000),
		});
		return ok;
	} catch {
		return false;
	}
}
