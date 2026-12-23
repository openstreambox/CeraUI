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

function openUnread(live: Modem = unread()) {
	publishModems({ "0": live });
	return render(ModemConfigDialog, {
		props: {
			open: true,
			modem: live,
			deviceId: "0",
			stableKey: live.stable_key,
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

	it.each([
		["the device has not registered the modem", unread()],
		[
			"the modem is registered already",
			{ ...unread(), registration_id: "reg-a" },
		],
		["the modem has no stable key", { ...unread(), stable_key: undefined }],
	])("sends nothing on Save while they are missing and %s", async (_, live) => {
		configure.mockResolvedValue(STORED);
		const { rerender } = openUnread(live as Modem);
		await fireEvent.click(saveButton());
		const band = await screen.findByTestId("modem-save-refused");
		expect(band.dataset.refusal).toBe("unconfigured_modem");
		expect(configure).not.toHaveBeenCalled();

		await settingsArrive(rerender);

		await waitFor(() => expect(apnInput()?.value).toBe("internet"));
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
		await fireEvent.click(saveButton());
		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		expect(configure.mock.calls[0]?.[0]).toMatchObject({
			apn: "internet",
			roaming: true,
		});
	});

	it("saves for the registered modem when the settings beat the dialog", async () => {
		configure.mockResolvedValue(STORED);
		// Tapped before the registration, mounted after it: the page passes none.
		openUnread(registered());

		await fireEvent.click(saveButton());

		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		expect(configure.mock.calls[0]?.[0]).toMatchObject({
			apn: "internet",
			registration_id: "reg-a",
			stable_key: modem().stable_key,
		});
	});

	it("asks again for what the device could not answer yet", async () => {
		const { rerender } = openUnread();
		await waitFor(() => expect(getBands).toHaveBeenCalledTimes(1));

		await settingsArrive(rerender);

		await waitFor(() => expect(getBands).toHaveBeenCalledTimes(2));
	});

	it("ignores a first answer that arrives after the repeated one", async () => {
		type Answer = { success: boolean } & Record<string, unknown>;
		const bands = Promise.withResolvers<Answer>();
		const usbModes = Promise.withResolvers<{ certified: string[] }>();
		const fcc = Promise.withResolvers<Answer>();
		getBands.mockReturnValueOnce(bands.promise).mockResolvedValue({
			success: true,
			bands: {
				supported: ["eutran-3", "eutran-20"],
				current: ["eutran-3"],
				offerable: ["eutran-3", "eutran-20"],
				unlocked: false,
			},
		});
		getUsbModeOptions
			.mockReturnValueOnce(usbModes.promise)
			.mockResolvedValue({ certified: ["mbim"] });
		getFccUnlock.mockReturnValueOnce(fcc.promise).mockResolvedValue({
			success: true,
			state: {
				key: "2c7c:0801",
				coverage: "present",
				enabled: false,
				model_wide: true,
				requires_reprobe: true,
			},
		});
		const capable = { capability_modules: { "fcc-auto-unlock": "capable" } };
		const { rerender } = openUnread({ ...unread(), ...capable } as Modem);
		await settingsArrive(rerender, { ...registered(), ...capable } as Modem);
		const shown = [
			"modem-band-option-eutran-20",
			"modem-usb-mode-target-mbim",
			"modem-fcc-unlock-toggle",
		];
		for (const id of shown) await screen.findByTestId(id);
		await fireEvent.click(screen.getByTestId("modem-band-option-eutran-20"));
		const selected = screen.getByTestId("modem-bands-options").innerHTML;

		bands.resolve({ success: false, error: "unsupported" });
		usbModes.resolve({ certified: [] });
		fcc.resolve({ success: false });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await tick();

		for (const id of shown) expect(screen.queryByTestId(id)).not.toBeNull();
		expect(screen.getByTestId("modem-bands-options").innerHTML).toBe(selected);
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
