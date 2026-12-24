/** Chromium's close request. TypeScript's DOM types do not have it yet, and Safari not at all. */
interface CloseWatcher {
	onclose: (() => void) | null;
	destroy(): void;
}

/**
 * Android's back gesture closes a surface while `isOpen()`, as it does in every
 * app. Without this it leaves the tab, or the page: what was typed is gone, and
 * without "Remember me" the sign-in too. No history entry to keep in step with
 * the tabs. Elsewhere, and for Escape (bits-ui takes that key), nothing changes.
 */
export function closeOnBack(isOpen: () => boolean, close: () => void): void {
	$effect(() => {
		const { CloseWatcher } = globalThis as {
			CloseWatcher?: new () => CloseWatcher;
		};
		if (!CloseWatcher || !isOpen()) return;
		const watcher = new CloseWatcher();
		watcher.onclose = close;
		return () => watcher.destroy();
	});
}
