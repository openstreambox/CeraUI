// @vitest-environment jsdom
/**
 * ModemConfigDialog — it tells the page what it holds that the device does not.
 *
 * The page mounts this dialog only while its modem is listed. When the modem
 * leaves, the dialog is unmounted with whatever the operator typed, and the page
 * is the only one left to say so (`NetworkView.modemGone`). It can only say it
 * if the dialog has told it: an edit nobody sent (`unsaved`), a save whose
 * outcome is still open (`saving`), or nothing (`none`).
 *
 * The edits are made the way an operator makes them, through the rendered
 * controls, and the negative cases carry as much weight: an untouched form, an
 * edit put back, and a save that landed must all report `none`, or the page
 * would warn about edits nobody lost.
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
import type { ModemConfigEditState } from "./modem-config-edit";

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

const reported = vi.fn<(state: ModemConfigEditState) => void>();
const last = () => reported.mock.lastCall?.[0];

const apnInput = () => document.getElementById("modem-apn") as HTMLInputElement;
const roamingSwitch = () => screen.getByRole("switch", { name: /roaming/i });
const saveButton = () =>
	screen.getByRole("button", { name: m["network.modem.save"]() });

function mount(subject: Modem = modem()) {
	publishModems({ "0": subject });
	return render(ModemConfigDialog, {
		props: {
			open: true,
			modem: subject,
			deviceId: "0",
			onEditStateChange: reported,
		},
	});
}

describe("the edit state the dialog reports", () => {
	it("is none for a form nobody touched", async () => {
		mount();
		await tick();

		expect(reported).toHaveBeenCalled();
		expect(last()).toBe("none");
	});

	it("is unsaved once roaming is switched, and none again when it is put back", async () => {
		mount();

		await fireEvent.click(roamingSwitch());
		await waitFor(() => expect(last()).toBe("unsaved"));

		await fireEvent.click(roamingSwitch());
		await waitFor(() => expect(last()).toBe("none"));
	});

	it("is unsaved for a typed APN, and none once the original is typed back", async () => {
		mount();

		await fireEvent.input(apnInput(), { target: { value: "m2m.oper" } });
		await waitFor(() => expect(last()).toBe("unsaved"));

		await fireEvent.input(apnInput(), { target: { value: "internet" } });
		await waitFor(() => expect(last()).toBe("none"));
	});

	it("counts a band choice on an offered band card, and none once it is put back", async () => {
		getBands.mockResolvedValue({
			success: true,
			bands: {
				supported: ["eutran-3", "eutran-7"],
				current: ["any"],
				offerable: ["eutran-3", "eutran-7"],
				unlocked: true,
			},
		});
		mount();
		const band = await screen.findByTestId("modem-band-option-eutran-3");
		await waitFor(() => expect(last()).toBe("none"));

		await fireEvent.click(band);
		await waitFor(() => expect(last()).toBe("unsaved"));

		await fireEvent.click(screen.getByTestId("modem-band-option-any"));
		await waitFor(() => expect(last()).toBe("none"));
	});

	it("reports no band edit for a modem whose bands could not be offered", async () => {
		// The band read is refused: the card says why and offers nothing to edit.
		getBands.mockResolvedValue({ success: false, error: "uncertified" });
		mount();
		await screen.findByTestId("modem-bands-card-reason");

		expect(last()).toBe("none");
	});

	it("stays unsaved through a broadcast of the same modem", async () => {
		const { rerender } = mount();
		await fireEvent.click(roamingSwitch());

		await waitFor(() => expect(last()).toBe("unsaved"));

		await rerender({ modem: modem() });
		publishModems({ "0": modem() });
		await tick();

		expect(last()).toBe("unsaved");
	});

	it("is saving while the device has not answered a save", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		mount();
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());

		await waitFor(() => expect(last()).toBe("saving"));
		expect(configure).toHaveBeenCalledTimes(1);

		// Settle the call so its pending operation does not outlive this test.
		reply.resolve({ success: false, error: "write_failed" });
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-refused")).not.toBeNull(),
		);
	});

	it("is unsaved again after the device refused the save", async () => {
		configure.mockResolvedValue({ success: false, error: "write_failed" });
		mount();
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-refused")).not.toBeNull(),
		);

		expect(last()).toBe("unsaved");
	});

	it("is none once the device stored the save, even though the form left its first seed", async () => {
		configure.mockResolvedValue({
			success: true,
			disconnected: true,
			applied: { ...CONFIG, network_type: "4g", roaming: false },
		});
		mount();
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-disconnected")).not.toBeNull(),
		);

		expect(last()).toBe("none");
	});

	it("is none once the dialog is closed, whatever the form held", async () => {
		const { rerender } = mount();
		await fireEvent.click(roamingSwitch());
		await waitFor(() => expect(last()).toBe("unsaved"));

		await rerender({ open: false });

		await waitFor(() => expect(last()).toBe("none"));
	});
});

describe("a save whose answer was lost, then confirmed by a re-check", () => {
	// The call failed on the way back, the device then broadcast the settings
	// it stored, and the operator asked the dialog to check. Those settings are
	// the device's now, so they are no longer an unsaved edit. A field changed
	// after the save was sent still is.
	const ECHO = { ...CONFIG, roaming: false };

	async function saveLostThenEcho(beforeEcho?: () => Promise<void>) {
		configure.mockRejectedValue(new Error("socket closed"));
		const { rerender } = mount();
		await fireEvent.click(roamingSwitch());
		await fireEvent.click(saveButton());
		await screen.findByTestId("modem-save-unconfirmed");
		await beforeEcho?.();
		const echoed = { ...modem(), config: { ...ECHO } } as Modem;
		publishModems({ "0": echoed });
		await rerender({ modem: echoed });
		await fireEvent.click(screen.getByTestId("modem-save-reconcile"));
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull(),
		);
	}

	it("is none once the re-check found the settings stored", async () => {
		await saveLostThenEcho();

		expect(last()).toBe("none");
	});

	it("counts an edit made after the re-check", async () => {
		await saveLostThenEcho();

		await fireEvent.input(apnInput(), { target: { value: "other" } });

		await waitFor(() => expect(last()).toBe("unsaved"));
	});

	it("keeps an edit made while the save was unconfirmed", async () => {
		await saveLostThenEcho(async () => {
			await fireEvent.input(apnInput(), { target: { value: "other" } });
		});

		expect(apnInput().value).toBe("other");
		expect(last()).toBe("unsaved");

		// Typing back what the device stored is no edit at all.
		await fireEvent.input(apnInput(), { target: { value: "internet" } });
		await waitFor(() => expect(last()).toBe("none"));
	});
});

describe("a usage policy save whose answer was lost, then checked again", () => {
	// Roaming went off and the cycle day from 1 to 2, and the answer was lost.
	// The device then showed the settings stored, with day 2. Each policy field
	// the save sent is the device's once the device reports that value,
	// whatever the rest of the form holds.
	const withPolicy = (cycleDay: number, config = CONFIG) =>
		({
			...modem(),
			config: { ...config },
			// The meter settings show only next to counters.
			data_usage: { session_bytes: 10, cycle_bytes: 20 },
			data_usage_policy: { supported: true, cycle_day: cycleDay },
		}) as Modem;
	const cycleDaySelect = () =>
		screen.getByTestId("modem-usage-cycle-day-select");

	async function saveDayTwoLostThenRecheck(beforeEcho?: () => Promise<void>) {
		configure.mockRejectedValue(new Error("socket closed"));
		const { rerender } = mount(withPolicy(1));
		await fireEvent.click(roamingSwitch());
		await fireEvent.change(cycleDaySelect(), { target: { value: "2" } });
		await fireEvent.click(saveButton());
		await screen.findByTestId("modem-save-unconfirmed");
		expect(configure).toHaveBeenLastCalledWith(
			expect.objectContaining({ data_usage_cycle_day: 2 }),
		);
		await beforeEcho?.();
		const echoed = withPolicy(2, { ...CONFIG, roaming: false });
		publishModems({ "0": echoed });
		await rerender({ modem: echoed });
		await fireEvent.click(screen.getByTestId("modem-save-reconcile"));
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull(),
		);
	}

	it("is none once the re-check found the sent day stored", async () => {
		await saveDayTwoLostThenRecheck();

		expect(last()).toBe("none");
	});

	it("keeps the day put back while the save was unconfirmed, and sends it", async () => {
		await saveDayTwoLostThenRecheck(async () => {
			await fireEvent.change(cycleDaySelect(), { target: { value: "1" } });
		});

		expect(last()).toBe("unsaved");

		configure.mockResolvedValue({ success: true });
		await fireEvent.click(saveButton());
		await waitFor(() =>
			expect(configure).toHaveBeenLastCalledWith(
				expect.objectContaining({ data_usage_cycle_day: 1 }),
			),
		);
	});

	it("counts a confirmed comma limit as none after re-check and omits it on a later day-only save", async () => {
		const GB = 1024 ** 3;
		const thresholdInput = () =>
			screen.getByTestId("modem-usage-threshold-input");
		const withLimit = (
			cycleDay: number,
			thresholdBytes?: number,
			config = CONFIG,
		) =>
			({
				...modem(),
				config: { ...config },
				data_usage: { session_bytes: 10, cycle_bytes: 20 },
				data_usage_policy: {
					supported: true,
					cycle_day: cycleDay,
					...(thresholdBytes !== undefined
						? { threshold_bytes: thresholdBytes }
						: {}),
				},
			}) as Modem;

		configure.mockRejectedValue(new Error("socket closed"));
		const { rerender } = mount(withLimit(1));
		await fireEvent.click(roamingSwitch());
		await fireEvent.input(thresholdInput(), { target: { value: "7,5" } });
		await fireEvent.click(saveButton());
		await screen.findByTestId("modem-save-unconfirmed");
		expect(configure).toHaveBeenLastCalledWith(
			expect.objectContaining({ data_usage_threshold_bytes: 7.5 * GB }),
		);

		const echoed = withLimit(1, 7.5 * GB, { ...CONFIG, roaming: false });
		publishModems({ "0": echoed });
		await rerender({ modem: echoed });
		await fireEvent.click(screen.getByTestId("modem-save-reconcile"));
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull(),
		);
		expect(last()).toBe("none");

		configure.mockResolvedValue({ success: true });
		await fireEvent.change(cycleDaySelect(), { target: { value: "2" } });
		await fireEvent.click(saveButton());
		await waitFor(() =>
			expect(configure).toHaveBeenLastCalledWith(
				expect.objectContaining({ data_usage_cycle_day: 2 }),
			),
		);
		expect(configure.mock.calls.at(-1)?.[0]).not.toHaveProperty(
			"data_usage_threshold_bytes",
		);
	});

	it("keeps a newer comma edit unsaved after re-check confirms the earlier limit", async () => {
		const GB = 1024 ** 3;
		const thresholdInput = () =>
			screen.getByTestId("modem-usage-threshold-input");
		const withLimit = (thresholdBytes?: number, config = CONFIG) =>
			({
				...modem(),
				config: { ...config },
				data_usage: { session_bytes: 10, cycle_bytes: 20 },
				data_usage_policy: {
					supported: true,
					cycle_day: 1,
					...(thresholdBytes !== undefined
						? { threshold_bytes: thresholdBytes }
						: {}),
				},
			}) as Modem;

		configure.mockRejectedValue(new Error("socket closed"));
		const { rerender } = mount(withLimit());
		await fireEvent.click(roamingSwitch());
		await fireEvent.input(thresholdInput(), { target: { value: "7,5" } });
		await fireEvent.click(saveButton());
		await screen.findByTestId("modem-save-unconfirmed");

		await fireEvent.input(thresholdInput(), { target: { value: "8,5" } });
		const echoed = withLimit(7.5 * GB, { ...CONFIG, roaming: false });
		publishModems({ "0": echoed });
		await rerender({ modem: echoed });
		await fireEvent.click(screen.getByTestId("modem-save-reconcile"));
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull(),
		);
		expect(last()).toBe("unsaved");
	});
});
