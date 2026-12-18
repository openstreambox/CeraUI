// @vitest-environment jsdom
/**
 * SettingsView: a row that opens a dialog for one setting shows the setting's
 * current value as its second line (Wi-Fi Country, SSH Access, Remote access).
 * Until the device has reported the value, the row keeps its description.
 */
import type { TailscaleStatus } from "@ceraui/rpc/schemas";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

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
	tailscale: undefined as TailscaleStatus | undefined,
	config: undefined as { autostart: boolean; country?: string } | undefined,
	ssh: undefined as { active: boolean } | undefined,
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getCapabilities: () => undefined,
	getStatus: () => undefined,
	getUplinks: () => undefined,
	getIsConnected: () => true,
	getConfig: () => feed.config,
	getKiosk: () => undefined,
	getTailscale: () => feed.tailscale,
	getSsh: () => feed.ssh,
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

function secondLine(key: string): string | undefined {
	const entry = screen.getByTestId(`settings-entry-${key}`);
	return entry
		.querySelector(".text-slot > span:last-child")
		?.textContent?.trim();
}

afterEach(() => {
	cleanup();
	feed.tailscale = undefined;
	feed.config = undefined;
	feed.ssh = undefined;
});

describe("Wi-Fi Country row", () => {
	it("shows the saved country with its code", () => {
		feed.config = { autostart: false, country: "US" };
		render(SettingsView);
		expect(secondLine("wifiCountry")).toBe("United States (US)");
	});

	it("shows the world domain by name when no country is saved", () => {
		feed.config = { autostart: false };
		render(SettingsView);
		expect(secondLine("wifiCountry")).toBe("Worldwide (most restrictive)");
	});

	it("keeps its description until the device has sent its config", () => {
		render(SettingsView);
		expect(secondLine("wifiCountry")).toBe(
			"Set the regulatory domain that decides which hotspot channels are legal",
		);
	});
});

describe("SSH Access row", () => {
	it("shows whether the SSH server is running", () => {
		feed.ssh = { active: true };
		const { unmount } = render(SettingsView);
		expect(secondLine("ssh")).toBe("Active");
		unmount();
		feed.ssh = { active: false };
		render(SettingsView);
		expect(secondLine("ssh")).toBe("Inactive");
	});

	it("keeps its description before the first SSH status", () => {
		render(SettingsView);
		expect(secondLine("ssh")).toBe("Enable and manage SSH for terminal access");
	});
});

describe("Remote access row", () => {
	const cases: Array<[TailscaleStatus, string]> = [
		[{ state: "off" }, "Off"],
		[{ state: "needs_key" }, "Needs a key"],
		[{ state: "needs_approval" }, "Waiting for approval"],
		[{ state: "joining" }, "Joining"],
		[{ state: "connected", hostname: "box" }, "Connected"],
		[{ state: "unknown" }, "Not responding"],
	];
	for (const [status, label] of cases) {
		it(`reads "${label}" when ${status.state}`, () => {
			feed.tailscale = status;
			render(SettingsView);
			expect(secondLine("remoteAccess")).toBe(label);
		});
	}
});
