const RELOAD_KEY = "ceraui:boot-language-reload";
const MODULE_FETCH_FAILURE =
	/^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/i;

/**
 * Reload the document after a file it needs to start could not be fetched, once
 * per tab. A browser may remember a failed import for the life of the document,
 * so asking again needs a new one. Returns whether the reload is on its way.
 */
export function reloadOnceAfterFetchFailure(error: unknown): boolean {
	if (
		!(error instanceof TypeError) ||
		!MODULE_FETCH_FAILURE.test(error.message)
	)
		return false;

	try {
		if (sessionStorage.getItem(RELOAD_KEY) !== null) return false;
		sessionStorage.setItem(RELOAD_KEY, "1");
	} catch (storageError) {
		// Without a reservation that survives navigation, do not risk a loop.
		if (storageError instanceof DOMException) return false;
		throw storageError;
	}

	// The boot watchdog in index.html must not report the failure this reload answers.
	window.__ceraReloadPending = true;
	// Let brief interface churn settle, then start with a fresh module map.
	setTimeout(() => location.reload(), 500);
	return true;
}
