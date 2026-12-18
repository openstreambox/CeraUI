// @vitest-environment jsdom
/**
 * SettingsView: the Lend modems entry exists only where the device says its
 * lending service is installed. An older backend, an image without the service
 * and a device without an encoder show no entry.
 */
import { m } from "@ceraui/i18n/svelte";
import type { MoblinkLending } from "@ceraui/rpc/schemas";
import { render, screen, waitFor } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import SettingsView from "./SettingsView.svelte";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("./dialogs/CloudRemoteDialog.svelte", noop);
vi.mock("./dialogs/ModemLendingDialog.svelte", noop);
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

const getLending = vi.hoisted(() => vi.fn());
const feed = vi.hoisted(() => ({ phoneBox: false }));

vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/client")>()),
	rpc: { moblink: { getLending } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getCapabilities: () => undefined,
	getStatus: () => (feed.phoneBox ? { phone_box: true } : undefined),
	getUplinks: () => undefined,
	getIsConnected: () => true,
	getConfig: () => ({ autostart: false }),
	getKiosk: () => undefined,
	getTailscale: () => undefined,
	getSsh: () => undefined,
	getDeviceStats: () => undefined,
}));
vi.mock("./PhoneBoxHealth.svelte", noop);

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
	getLending.mockReset();
	feed.phoneBox = false;
});

const installed: MoblinkLending = {
	installed: true,
	settings: {
		enabled: true,
		password_set: true,
		streams: "auto",
		modems: "all",
	},
	state: "lending",
	modems: [
		{
			name: "3-1.1",
			port: "3-1.1",
			interface: "usb0",
			label: null,
			absent: false,
			state: "connected",
		},
	],
	streams: [],
};
const entry = () => screen.queryByTestId("settings-entry-modemLending");

describe("Lend modems entry", () => {
	it("sits after Sources and shows the state, not the setting", async () => {
		getLending.mockResolvedValue(installed);
		const { unmount } = render(SettingsView);
		await waitFor(() => expect(entry()).not.toBeNull());
		expect(
			screen.getByTestId("settings-entry-networkIngest").nextElementSibling,
		).toBe(entry());
		// Logged in without data isn't lending.
		expect(entry()?.textContent).toContain(
			m["settings.lending.state.connected"](),
		);
		unmount();
	});

	it.each([
		[
			"the service isn't installed",
			() => Promise.resolve({ installed: false }),
		],
		[
			"the backend doesn't know the call",
			() => Promise.reject(new Error("404")),
		],
	])("stays hidden when %s", async (_name, reply) => {
		getLending.mockImplementation(reply);
		const { unmount } = render(SettingsView);
		await waitFor(() => expect(getLending).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(entry()).toBeNull();
		unmount();
	});

	it("stays hidden on a device without an encoder", async () => {
		feed.phoneBox = true;
		getLending.mockResolvedValue(installed);
		const { unmount } = render(SettingsView);
		await waitFor(() => expect(getLending).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(entry()).toBeNull();
		unmount();
	});

	it("comes back by itself after a request that got lost", async () => {
		vi.useFakeTimers();
		try {
			getLending.mockRejectedValueOnce(new Error("offline"));
			getLending.mockResolvedValue(installed);
			const { unmount } = render(SettingsView);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(entry()).toBeNull();
			await vi.advanceTimersByTimeAsync(30_000);
			expect(entry()).not.toBeNull();
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});
