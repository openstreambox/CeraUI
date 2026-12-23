// @vitest-environment jsdom
/**
 * ModemConfigDialog opened before the device has read the modem's settings.
 *
 * A modem that was just plugged in is listed first, and its stored APN, roaming
 * choice and registration follow with a later broadcast. A dialog opened in
 * between shows defaults. If it kept them, a save would write those defaults
 * over the settings the modem still has, so the form has to take the stored
 * settings over when they arrive, without losing what the operator typed.
 */

import { m } from "@ceraui/i18n/svelte";
import type { Modem } from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	publishModems,
	resetModemsFeed,
} from "../../tests/helpers/modem-feed.svelte";
import ModemConfigDialog from "./ModemConfigDialog.svelte";

const getFccUnlock = vi.hoisted(() => vi.fn());
const getGps = vi.hoisted(() => vi.fn());
const getBands = vi.hoisted(() => vi.fn());
const getUsbModeOptions = vi.hoisted(() => vi.fn());
const configure = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc", () => ({
	rpc: {
		modems: {
			getFccUnlock,
			getGps,
			getBands,
			getUsbModeOptions,
			configure,
			setFccUnlock: vi.fn(),
			setGps: vi.fn(),
			setBands: vi.fn(),
			setUsbMode: vi.fn(),
			setFiveGPreference: vi.fn(),
			scan: vi.fn(),
			getSms: vi.fn(async () => ({ success: true, messages: [] })),
		},
	},
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const feed = await import("../../tests/helpers/modem-feed.svelte");
	return {
		getModems: feed.getModemsFeed,
		getConfig: () => ({}),
		getStatus: () => ({}),
		getIsConnected: () => true,
	};
});

vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const CONFIG = {
	autoconfig: false,
	apn: "internet",
	username: "",
	password: "",
	roaming: true,
	network: "",
} as const;

function modem(): Modem {
	return {
		registration_id: "reg-a",
		ifname: "wwan0",
		name: "Quectel RM520N-GL",
		network_type: { supported: ["4g"], active: "4g" },
		status: {
			connection: "connected",
			network_type: "4g",
			signal: 72,
			roaming: false,
		},
		stable_key: "platform-xhci-hcd.0-usb-1:2",
		usb_mode: "rndis",
		config: { ...CONFIG },
	} as unknown as Modem;
}

beforeAll(() => {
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

beforeEach(() => {
	resetModemsFeed();
	getFccUnlock.mockResolvedValue({ success: false });
	getGps.mockResolvedValue({ success: false });
	getBands.mockResolvedValue({ success: false, error: "unsupported" });
	getUsbModeOptions.mockResolvedValue({ certified: [] });
	configure.mockResolvedValue({ success: true });
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const saveButton = () =>
	screen.getByRole("button", { name: m["network.modem.save"]() });
const roamingSwitch = () => screen.getByRole("switch", { name: /roaming/i });

const apnInput = () => document.getElementById("modem-apn") as HTMLInputElement;

/** The row before the device registered the modem: no settings, no registration. */
function unread(): Modem {
	const { config: _config, ...rest } = modem() as Modem & {
		registration_id?: string;
	};
	delete rest.registration_id;
	return rest as Modem;
}

const registered = (registration_id = "reg-a"): Modem =>
	({ ...modem(), registration_id }) as Modem;

function openUnread() {
	publishModems({ "0": unread() });
	return render(ModemConfigDialog, {
		props: {
			open: true,
			modem: unread(),
			deviceId: "0",
			stableKey: modem().stable_key,
		},
	});
}

async function settingsArrive(
	rerender: (props: { modem: Modem }) => Promise<void>,
	live: Modem = registered(),
) {
	publishModems({ "0": live });
	await rerender({ modem: live });
	await tick();
}

const STORED = {
	success: true,
	disconnected: true,
	applied: { ...CONFIG, network_type: "4g" },
};

describe("a dialog opened before the modem's settings arrived", () => {
	it("shows them once they arrive and saves them, not the defaults", async () => {
		configure.mockResolvedValue(STORED);
		const { rerender } = openUnread();
		expect(roamingSwitch().getAttribute("aria-checked")).toBe("false");

		await settingsArrive(rerender);

		await waitFor(() => expect(apnInput()?.value).toBe("internet"));
		expect(roamingSwitch().getAttribute("aria-checked")).toBe("true");
		await fireEvent.click(saveButton());
		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		expect(configure.mock.calls[0]?.[0]).toMatchObject({
			autoconfig: false,
			apn: "internet",
			roaming: true,
			registration_id: "reg-a",
			stable_key: modem().stable_key,
		});
	});

	it("keeps a field the operator changed and takes over the rest", async () => {
		configure.mockResolvedValue(STORED);
		const { rerender } = openUnread();
		await fireEvent.click(roamingSwitch());

		const live = registered();
		await settingsArrive(rerender, {
			...live,
			config: { ...CONFIG, roaming: false },
		} as unknown as Modem);

		await waitFor(() => expect(apnInput()?.value).toBe("internet"));
		expect(roamingSwitch().getAttribute("aria-checked")).toBe("true");
	});

	it("takes the settings over only once", async () => {
		const { rerender } = openUnread();
		await settingsArrive(rerender);
		await waitFor(() => expect(apnInput()?.value).toBe("internet"));

		await settingsArrive(rerender, {
			...registered(),
			config: { ...CONFIG, apn: "elsewhere" },
		} as unknown as Modem);

		expect(apnInput().value).toBe("internet");
	});

	it("takes them over after a save the device refused because they were missing", async () => {
		configure.mockResolvedValueOnce({
			success: false,
			error: "unconfigured_modem",
		});
		const { rerender } = openUnread();
		await fireEvent.click(saveButton());
		const band = await screen.findByTestId("modem-save-refused");
		expect(band.dataset.refusal).toBe("unconfigured_modem");

		await settingsArrive(rerender);

		await waitFor(() => expect(apnInput()?.value).toBe("internet"));
	});

	it("asks again for what the device could not answer yet", async () => {
		const { rerender } = openUnread();
		await waitFor(() => expect(getBands).toHaveBeenCalledTimes(1));

		await settingsArrive(rerender);

		await waitFor(() => expect(getBands).toHaveBeenCalledTimes(2));
	});

	it("refuses a save when the modem left again after its settings arrived", async () => {
		const { rerender } = openUnread();
		await settingsArrive(rerender);
		await waitFor(() => expect(apnInput()?.value).toBe("internet"));
		await settingsArrive(rerender, registered("reg-b"));

		await fireEvent.click(saveButton());

		const band = await screen.findByTestId("modem-save-refused");
		expect(band.dataset.refusal).toBe("modem_replaced");
		expect(configure).not.toHaveBeenCalled();
	});
});
