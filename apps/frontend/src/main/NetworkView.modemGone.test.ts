// @vitest-environment jsdom
/**
 * NetworkView — a modem that leaves while its settings are open.
 *
 * Measured on a board: the settings dialog was open with roaming switched off
 * and not yet saved when the modem was reset. It left the roster and came back
 * under a new index a few seconds later. The dialog, mounted only while its
 * modem is listed, closed itself and the edit was gone without a word. Nothing
 * was written, which is right, but the operator was never told.
 *
 * The page now says what became of the edit: not saved when nobody had sent
 * it, not confirmed when a save was still out. It writes nothing, and it keeps
 * the dialog closed when a modem comes back under the same index.
 *
 * The dialog is a stub here so the test drives the edit state it reports; the
 * dialog's own report is covered beside it (`ModemConfigDialog.editState`).
 */
import { m } from "@ceraui/i18n/svelte";
import type { Modem, NetifMessage } from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	publishModems,
	resetModemsFeed,
} from "../tests/helpers/modem-feed.svelte";
import NetworkView from "./NetworkView.svelte";

const toast = vi.hoisted(() => ({
	error: vi.fn(),
	success: vi.fn(),
	warning: vi.fn(),
	info: vi.fn(),
	dismiss: vi.fn(),
}));
const configure = vi.hoisted(() => vi.fn());

vi.mock("svelte-sonner", () => ({ toast }));
vi.mock(
	"./dialogs/ModemConfigDialog.svelte",
	() => import("../tests/fixtures/ModemConfigEditStub.svelte"),
);
vi.mock("$lib/rpc/client", () => ({
	rpc: {
		network: { configure: vi.fn() },
		modems: { configure },
	},
}));
vi.mock("$lib/rpc/wifi-adapter-modes.svelte", () => ({
	getWifiAdapterModeEntry: () => undefined,
	refreshWifiAdapterModes: () => Promise.resolve(),
}));
vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: () => ({
		links: [],
		isFullyStale: false,
		staleInterfaces: new Set<string>(),
		unbondedLinkCount: 0,
	}),
}));

const NETIF: NetifMessage = {
	eth0: { tp: 0, enabled: true, ip: "192.168.1.100", ethRole: "uplink" },
};

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../tests/helpers/modem-feed.svelte");
	return {
		getBluetooth: () => undefined,
		getCapabilities: () => undefined,
		getConfig: () => undefined,
		getConnectionState: () => "connected",
		getIsConnected: () => true,
		getIsStreaming: () => false,
		getLinkTelemetry: () => undefined,
		getModems: feed.getModemsFeed,
		getNetif: () => NETIF,
		getSharingDiag: () => undefined,
		getStatus: () => undefined,
		getUplinkShaper: () => undefined,
		getUplinkSteering: () => undefined,
		getUplinks: () => undefined,
		getWifi: () => ({}),
	};
});

const MODEM: Modem = {
	ifname: "wwan0",
	name: "Quectel RM520N-GL",
	device_class: "mm-managed",
	network_type: { supported: ["4g"], active: "4g" },
	status: {
		connection: "connected",
		signal: 65,
		roaming: false,
		network: "Carrier",
		network_type: "4g",
	},
	stable_key: "platform-xhci-hcd.0-usb-0:1.2",
	config: {
		autoconfig: false,
		apn: "internet",
		username: "",
		password: "",
		roaming: true,
		network: "",
	},
} as unknown as Modem;

const OTHER: Modem = {
	...MODEM,
	ifname: "wwan1",
	name: "Quectel EG25-G",
	stable_key: "platform-xhci-hcd.0-usb-0:1.4",
} as unknown as Modem;

const stub = () =>
	document.querySelector<HTMLElement>('[data-testid="modem-config-stub"]');

async function openSettings(id: string): Promise<void> {
	const row = document.querySelector<HTMLElement>(
		`[data-testid="modem-row"][data-ifname="${id === "0" ? "wwan0" : "wwan1"}"]`,
	);
	const button = row?.querySelector<HTMLButtonElement>(
		'[data-testid="open-modem-config-dialog"]',
	);
	if (!button) throw new Error(`no Configure action on modem ${id}`);
	await fireEvent.click(button);
	await vi.waitFor(() => expect(stub()?.dataset.device).toBe(id));
}

async function report(state: "none" | "unsaved" | "saving"): Promise<void> {
	const button = document.querySelector<HTMLButtonElement>(
		`[data-testid="modem-config-stub-${state}"]`,
	);
	if (!button) throw new Error("the settings dialog is not open");
	await fireEvent.click(button);
	await tick();
}

async function roster(modems: Record<string, Modem>): Promise<void> {
	publishModems(modems);
	await tick();
	await tick();
}

beforeEach(() => {
	resetModemsFeed();
	publishModems({ "0": MODEM });
	render(NetworkView);
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	resetModemsFeed();
});

describe("a modem that leaves while its settings are open", () => {
	it("says an unsaved edit was not saved, and writes nothing", async () => {
		await openSettings("0");
		await report("unsaved");

		await roster({});

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
		expect(toast.warning).toHaveBeenCalledWith(
			m["network.modem.goneEditNotSaved"](),
			expect.objectContaining({ id: "modem-config-gone" }),
		);
		expect(configure).not.toHaveBeenCalled();
	});

	it("says a save still out was not confirmed, never that it was not saved", async () => {
		await openSettings("0");
		await report("saving");

		await roster({});

		expect(toast.warning).toHaveBeenCalledTimes(1);
		expect(toast.warning).toHaveBeenCalledWith(
			m["network.modem.goneSaveUnconfirmed"](),
			expect.objectContaining({ id: "modem-config-gone" }),
		);
		expect(configure).not.toHaveBeenCalled();
	});

	it("says nothing when the form held no edit", async () => {
		await openSettings("0");
		await report("unsaved");
		await report("none");

		await roster({});

		expect(stub()).toBeNull();
		expect(toast.warning).not.toHaveBeenCalled();
	});

	it("says nothing about a dialog the operator had already closed", async () => {
		await openSettings("0");
		await report("unsaved");
		const close = document.querySelector<HTMLButtonElement>(
			'[data-testid="modem-config-stub-close"]',
		);
		if (!close) throw new Error("no close action");
		await fireEvent.click(close);
		await tick();

		await roster({});

		expect(toast.warning).not.toHaveBeenCalled();
	});

	it("keeps the dialog closed when the modem comes back under the same index", async () => {
		await openSettings("0");
		await report("unsaved");
		await roster({});

		await roster({ "0": MODEM });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
	});

	it("tells once when the modem comes back under a new index, and opens nothing", async () => {
		await openSettings("0");
		await report("unsaved");

		await roster({ "1": MODEM });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
		expect(configure).not.toHaveBeenCalled();
	});

	it("leaves an open dialog alone when a different modem leaves", async () => {
		await roster({ "0": MODEM, "1": OTHER });
		await openSettings("0");
		await report("unsaved");

		await roster({ "0": MODEM });

		expect(stub()?.dataset.device).toBe("0");
		expect(toast.warning).not.toHaveBeenCalled();
	});

	it("does not carry one dialog's edit over to the next modem opened", async () => {
		await roster({ "0": MODEM, "1": OTHER });
		await openSettings("0");
		await report("unsaved");
		await roster({ "1": OTHER });
		expect(toast.warning).toHaveBeenCalledTimes(1);

		await openSettings("1");
		await roster({});

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
	});
});

describe("a different modem that takes the place of the one being edited", () => {
	const REGISTERED: Modem = { ...MODEM, registration_id: "reg-a" } as Modem;
	// The same port, plugged again or reset: the port path is unchanged and
	// only the registration tells the two apart.
	const REPLUGGED: Modem = { ...MODEM, registration_id: "reg-b" } as Modem;
	// Another modem at the index the dialog was opened for.
	const SWAPPED: Modem = {
		...OTHER,
		registration_id: "reg-c",
	} as unknown as Modem;

	beforeEach(async () => {
		await roster({ "0": REGISTERED });
	});

	it("hands the dialog the identity it was opened for", async () => {
		await openSettings("0");

		expect(stub()?.dataset.registration).toBe("reg-a");
		expect(stub()?.dataset.stableKey).toBe(MODEM.stable_key);
	});

	it("closes and says the edit was not saved when another modem takes the index", async () => {
		await openSettings("0");
		await report("unsaved");

		await roster({ "0": SWAPPED });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
		expect(toast.warning).toHaveBeenCalledWith(
			m["network.modem.replacedEditNotSaved"](),
			expect.objectContaining({ id: "modem-config-gone" }),
		);
		expect(configure).not.toHaveBeenCalled();
	});

	it("closes when the same port comes back as a new registration", async () => {
		await openSettings("0");
		await report("saving");

		await roster({ "0": REPLUGGED });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledWith(
			m["network.modem.replacedSaveUnconfirmed"](),
			expect.objectContaining({ id: "modem-config-gone" }),
		);
		expect(configure).not.toHaveBeenCalled();
	});

	it("says why the dialog closed even when it held no edit", async () => {
		await openSettings("0");

		await roster({ "0": SWAPPED });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledWith(
			m["network.modem.replacedClosed"](),
			expect.objectContaining({ id: "modem-config-gone" }),
		);
	});

	it("does not reopen on the replacement once it has closed", async () => {
		await openSettings("0");
		await roster({ "0": SWAPPED });
		await roster({ "0": SWAPPED });

		expect(stub()).toBeNull();
		expect(toast.warning).toHaveBeenCalledTimes(1);
	});

	it("stays open while the same registration only reports new status", async () => {
		await openSettings("0");
		await report("unsaved");

		await roster({
			"0": {
				...REGISTERED,
				status: { ...MODEM.status, signal: 40 },
			} as Modem,
		});

		expect(stub()?.dataset.device).toBe("0");
		expect(toast.warning).not.toHaveBeenCalled();
	});

	it("stays open on a device that sends no identity at all", async () => {
		const bare = { ...MODEM } as Record<string, unknown>;
		delete bare.stable_key;
		await roster({ "0": bare as unknown as Modem });
		await openSettings("0");

		await roster({ "0": { ...bare, signal: 1 } as unknown as Modem });

		expect(stub()?.dataset.device).toBe("0");
		expect(toast.warning).not.toHaveBeenCalled();
	});
});
