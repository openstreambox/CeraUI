// @vitest-environment jsdom
/**
 * A save that settles while the dialog is closing must not pull focus back into
 * it. The real sheet keeps its content mounted through the exit animation, so
 * the dialog body can still hold focus then; jsdom would unmount at once, so
 * AppDialog is replaced by a double that keeps the content.
 */
import type { ConfigMessage } from "@ceraui/rpc/schemas";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

import { publishConfig } from "../__fixtures__/settings-config-feed.svelte";
import PortalSetting from "./PortalSetting.svelte";

const state = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("$lib/rpc/client", () => ({ rpc: { wifi: { portal: state.portal } } }));
vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../__fixtures__/settings-config-feed.svelte");
	return { getConfig: feed.getConfigFeed };
});
vi.mock("$lib/components/dialogs/AppDialog.svelte", async () => ({
	default: (await import("../__fixtures__/AppDialogExitStub.svelte")).default,
}));

it("leaves focus alone when a save settles after the dialog closed", async () => {
	let resolve!: () => void;
	const reply = new Promise<void>((r) => {
		resolve = r;
	});
	state.portal.mockImplementation(async ({ enabled }: { enabled: boolean }) => {
		await reply;
		publishConfig({ captive_portal_enabled: enabled } as ConfigMessage);
		return { phase: "idle" };
	});
	const view = render(PortalSetting, { props: { open: true } });
	const control = view.getByRole("switch");
	const region = view.getByTestId("portal-setting");
	control.focus();
	await fireEvent.click(control);
	await waitFor(() => expect(state.portal).toHaveBeenCalledTimes(1));
	expect(document.activeElement).toBe(region);
	await view.rerender({ open: false });
	resolve();
	await waitFor(() => expect(control.getAttribute("aria-busy")).toBe("false"));
	await new Promise((r) => setTimeout(r, 20));
	expect(document.activeElement).toBe(region);
});
