/**
 * Whether the device serves the page right now. When it does, a file that could
 * not be loaded was most likely removed by an update, and a reload gets the
 * current ones. When it does not, a reload would lose the page.
 */
export async function deviceAnswers(): Promise<boolean> {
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
