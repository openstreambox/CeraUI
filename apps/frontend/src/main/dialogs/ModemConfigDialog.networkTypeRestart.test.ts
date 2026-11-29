// @vitest-environment jsdom
/**
 * ModemConfigDialog — a network-type change that restarts the modem.
 *
 * The FM350-GL's firmware hangs on every network-type write, so the device
 * restarts the module right after one. The dialog says so BEFORE the save, and
 * a save the device answered with `restarting` closes with that news rather
 * than waiting for a confirmation echo from a modem that is offline for about
 * two minutes.
 */
import { m } from "@ceraui/i18n/svelte";
import type { ConnectionStatus, Modem } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { toast } from "svelte-sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetModemsFeed } from "../../tests/helpers/modem-feed.svelte";
import ModemConfigDialog from "./ModemConfigDialog.svelte";

const configure = vi.hoisted(() => vi.fn());
const setConnected = vi.hoisted(() => vi.fn<(next: boolean) => void>());

vi.mock("$lib/rpc", () => ({
	rpc: { modems: { configure, setUsbMode: vi.fn(), scan: vi.fn() } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../../tests/helpers/modem-feed.svelte");
	const { fromStore, writable } = await import("svelte/store");
	const connected = writable(true);
	const current = fromStore(connected);
	setConnected.mockImplementation(connected.set);
	return {
		getModems: feed.getModemsFeed,
		getConfig: () => ({}),
		getStatus: () => ({}),
		getIsConnected: () => current.current,
	};
});

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

function modem(
	connection: ConnectionStatus,
	config: Partial<NonNullable<Modem["config"]>> = {},
): Modem {
	return {
		ifname: "wwan0",
		name: "Quectel RM530N-GL",
		network_type: { supported: ["4g3g"], active: "4g3g" },
		status: {
			connection,
			network_type: "4G",
			signal: 72,
			roaming: false,
		},
		config: {
			apn: "internet",
			username: "",
			password: "",
			roaming: false,
			network: "",
			autoconfig: false,
			...config,
		},
	};
}

function fm350(): Modem {
	return {
		...modem("connected"),
		name: "FM350-GL",
		model: "FM350-GL",
		network_type_restart: true,
	};
}

function mount(value: Modem) {
	return render(ModemConfigDialog, {
		props: { open: true, modem: value, deviceId: "2" },
	});
}

function roamingSwitch(): HTMLElement {
	return screen.getByRole("switch", { name: /roaming/i });
}

function saveButton(): HTMLElement {
	return screen.getByRole("button", { name: m["network.modem.save"]() });
}

beforeAll(() => {
	// jsdom implements neither, and bits-ui's dialog layers reach for both while
	// a switch inside the content re-renders.
	if (!Element.prototype.animate) {
		Element.prototype.animate = vi.fn().mockReturnValue({
			cancel: vi.fn(),
			finish: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		}) as unknown as Element["animate"];
	}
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

describe("a network-type change that restarts the modem", () => {
	beforeEach(() => {
		resetModemsFeed();
		setConnected(true);
		configure.mockReset();
		vi.mocked(toast.success).mockReset();
	});

	it("is announced before the save on an FM350", () => {
		mount(fm350());
		expect(
			screen.getByTestId("modem-network-type-restart-note").textContent,
		).toContain(m["network.modem.networkTypeRestart"]());
	});

	it("is not announced on a modem that changes it without a restart", () => {
		mount(modem("connected"));
		expect(screen.queryByTestId("modem-network-type-restart-note")).toBeNull();
	});

	it("closes with the restart news when the device restarted the modem", async () => {
		configure.mockResolvedValue({
			success: true,
			reconnected: true,
			restarting: true,
		});
		mount(fm350());

		await fireEvent.click(roamingSwitch());
		await fireEvent.click(saveButton());

		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				m["network.modem.networkTypeRestarting"](),
			),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: m["network.modem.save"]() }),
			).toBeNull(),
		);
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
	});
});
