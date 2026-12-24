import { lazyDialog } from "$lib/components/dialogs/lazy-dialog.svelte";

// Live is what the page opens with and is part of it. The other destinations are
// files of their own, which would otherwise delay it by about 80 KiB.
export const networkView = lazyDialog(() => import("$main/NetworkView.svelte"));
export const settingsView = lazyDialog(
	() => import("$main/SettingsView.svelte"),
);

/** Fetch them ahead of the first tap, once Live has what it needs. */
export function fetchOtherViews(): void {
	networkView.request();
	settingsView.request();
}
