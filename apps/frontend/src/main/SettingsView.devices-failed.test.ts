// @vitest-environment jsdom
/**
 * Settings › Devices when its chunk cannot be fetched: the page says so, offers
 * a retry and a way back, instead of an empty screen.
 */
import { fireEvent, render, screen } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { consumeDevicesOpen } from "./network/devices-open.svelte";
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
vi.mock("./dialogs/UpdatesDialog.svelte", noop);
vi.mock("./dialogs/VersionsDialog.svelte", noop);
vi.mock("./settings/AddonsSection.svelte", noop);
vi.mock("./settings/DeviceStatsSection.svelte", noop);
vi.mock("./settings/OnDeviceDisplaySection.svelte", noop);
vi.mock("./settings/RemoteControlStatus.svelte", noop);
vi.mock("./settings/DevicesSubpage.svelte", () => {
	throw new Error("chunk fetch failed");
});
vi.mock("$lib/components/custom/LocaleSelector.svelte", noop);
vi.mock("$lib/components/custom/LowDiskBanner.svelte", noop);
vi.mock("$lib/components/custom/mode-toggle.svelte", noop);

const status = vi.hoisted(() => ({ remote: false }));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => (status.remote ? { remote_status: true } : undefined),
	getUplinks: () => undefined,
	getConfig: () => ({ autostart: false }),
	getKiosk: () => undefined,
	getDeviceStats: () => ({ socTemp: null }),
	getTailscale: () => undefined,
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
	status.remote = false;
	consumeDevicesOpen();
});

describe("Settings › Devices, chunk failure", () => {
	it("states the failure and leads back to Settings", async () => {
		const error = vi
			.spyOn(console, "error")
			.mockImplementation(() => undefined);
		render(SettingsView);
		await fireEvent.click(screen.getByTestId("settings-entry-devices"));
		const failed = await screen.findByTestId("settings-devices-failed");
		expect(failed.textContent).toContain("Something went wrong");
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
		await fireEvent.click(screen.getByRole("button", { name: "Settings" }));
		expect(await screen.findByTestId("settings-entry-devices")).toBeTruthy();
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});
});
