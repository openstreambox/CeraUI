import { vi } from "vitest";

/**
 * Chromium's close request, which jsdom does not have: the back gesture goes to
 * the newest open watcher only, and leaves the page when there is none. Undo it
 * with `vi.unstubAllGlobals()`.
 */
export function installBackGesture(): { back(): "closed" | "left" } {
	const open: FakeCloseWatcher[] = [];
	class FakeCloseWatcher {
		onclose: (() => void) | null = null;
		constructor() {
			open.push(this);
		}
		destroy(): void {
			const index = open.indexOf(this);
			if (index >= 0) open.splice(index, 1);
		}
	}
	vi.stubGlobal("CloseWatcher", FakeCloseWatcher);
	return {
		back() {
			const top = open.pop();
			if (!top) return "left";
			top.onclose?.();
			return "closed";
		},
	};
}
