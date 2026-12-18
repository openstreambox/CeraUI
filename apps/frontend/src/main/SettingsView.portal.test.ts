// @vitest-environment jsdom
/**
 * SettingsView: the experimental Wi-Fi sign-in opt-in is one System row that
 * reads its state, not a card on the page. The switch opens in its own dialog.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import SettingsView from "./SettingsView.svelte";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("./dialogs/CloudRemoteDialog.svelte", noop);
vi.mock("./dialogs/NetworkIngestDialog.svelte", noop);
vi.mock("./dialogs/LogsDialog.svelte", noop);
vi.mock("./dialogs/PasswordDialog.svelte", noop);
vi.mock("./dialogs/PowerDialog.svelte", noop);
vi.mock("./dialogs/SshDialog.svelte", noop);
vi.mock("./dialogs/RemoteAccessDialog.svelte", noop);
vi.mock("./dialogs/UpdatesDialog.svelte", noop);
vi.mock("./dialogs/VersionsDialog.svelte", noop);
vi.mock("./settings/AddonsSection.svelte", noop);
vi.mock("./settings/DeviceStatsSection.svelte", noop);
vi.mock("./settings/OnDeviceDisplaySection.svelte", noop);
vi.mock("./settings/RemoteControlStatus.svelte", noop);
vi.mock("$lib/components/custom/LocaleSelector.svelte", noop);
vi.mock("$lib/components/custom/LowDiskBanner.svelte", noop);
vi.mock("$lib/components/custom/mode-toggle.svelte", noop);

const feed = vi.hoisted(() => ({
	enabled: undefined as boolean | undefined,
	portal: vi.fn(),
}));

vi.mock("$lib/rpc/client", () => ({
	rpc: { wifi: { portal: feed.portal } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getCapabilities: () => undefined,
	getStatus: () => undefined,
	getUplinks: () => undefined,
	getIsConnected: () => true,
	getConfig: () => ({ autostart: false, captive_portal_enabled: feed.enabled }),
	getKiosk: () => undefined,
	getTailscale: () => undefined,
	getSsh: () => undefined,
	getDeviceStats: () => undefined,
}));

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

beforeEach(() => {
	feed.enabled = undefined;
	feed.portal.mockReset();
});

describe("Wi-Fi sign-in entry", () => {
	it("is a System row after Modem capabilities, with no switch on the page", () => {
		const { unmount } = render(SettingsView);
		const entry = screen.getByTestId("settings-entry-wifiSignIn");
		expect(entry.textContent).toContain("Wi-Fi sign-in (experimental)");
		expect(entry.textContent).toContain("Off");
		expect(
			screen.getByTestId("settings-entry-modemCapabilities").nextElementSibling,
		).toBe(entry);
		expect(
			screen.queryByRole("switch", { name: "Wi-Fi sign-in (experimental)" }),
		).toBeNull();
		unmount();
	});

	it("reads On while the opt-in is saved", () => {
		feed.enabled = true;
		const { unmount } = render(SettingsView);
		const entry = screen.getByTestId("settings-entry-wifiSignIn");
		expect(entry.textContent).toContain("On");
		expect(entry.textContent).not.toContain("Off");
		unmount();
	});

	it("opens the opt-in switch in its own dialog", async () => {
		feed.portal.mockResolvedValue({ phase: "idle" });
		const { unmount } = render(SettingsView);
		await fireEvent.click(screen.getByTestId("settings-entry-wifiSignIn"));
		const control = await screen.findByRole("switch", {
			name: "Wi-Fi sign-in (experimental)",
		});
		expect(control.getAttribute("aria-checked")).toBe("false");
		await fireEvent.click(control);
		await waitFor(() =>
			expect(feed.portal).toHaveBeenCalledWith({
				action: "configure",
				enabled: true,
			}),
		);
		unmount();
	});
});
