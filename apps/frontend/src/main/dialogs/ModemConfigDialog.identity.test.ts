// @vitest-environment jsdom
/**
 * ModemConfigDialog — a save goes to the modem the dialog was opened for.
 *
 * The page opens the dialog on a roster index. A modem can leave and another
 * take that index, or the same port can come back as a new registration,
 * while the dialog is open. The page closes the dialog when it sees that
 * (`NetworkView.modemGone`), and the dialog carries the identity it was opened
 * for in every save, so the device can refuse a save that no longer names the
 * modem at that index. Before it sends, the dialog checks the registration it
 * can see itself and sends nothing when it has changed.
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

function mount(live: Modem = modem(), opened: string | null = "reg-a") {
	publishModems({ "0": live });
	return render(ModemConfigDialog, {
		props: {
			open: true,
			modem: live,
			deviceId: "0",
			...(opened === null ? {} : { registrationId: opened }),
			stableKey: modem().stable_key,
		},
	});
}

describe("the identity a save carries", () => {
	// A save the device answers as stored and down settles its operation at
	// once, so no test leaves the next one a save still waiting for its echo.
	const STORED = {
		success: true,
		disconnected: true,
		applied: { ...CONFIG, network_type: "4g", roaming: false },
	};

	it("sends the registration and port path the dialog was opened for", async () => {
		configure.mockResolvedValue(STORED);
		mount();
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());

		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		expect(configure.mock.calls[0]?.[0]).toMatchObject({
			device: "0",
			registration_id: "reg-a",
			stable_key: "platform-xhci-hcd.0-usb-1:2",
		});
	});

	it("sends nothing and says so when the modem at the index is a new registration", async () => {
		const { rerender } = mount();
		await fireEvent.click(roamingSwitch());
		const replaced = { ...modem(), registration_id: "reg-b" } as Modem;
		publishModems({ "0": replaced });
		await rerender({ modem: replaced });
		await tick();

		await fireEvent.click(saveButton());

		const band = await screen.findByTestId("modem-save-refused");
		expect(band.dataset.refusal).toBe("modem_replaced");
		expect(
			screen.getByTestId("modem-save-refused-reason").textContent?.trim(),
		).toBe(m["network.modem.refusal.modemReplaced"]());
		expect(configure).not.toHaveBeenCalled();
	});

	it("shows the device's own modem_replaced refusal with the same copy", async () => {
		configure.mockResolvedValue({ success: false, error: "modem_replaced" });
		mount();
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());

		const band = await screen.findByTestId("modem-save-refused");
		expect(band.dataset.refusal).toBe("modem_replaced");
		expect(
			screen.getByTestId("modem-save-refused-reason").textContent?.trim(),
		).toBe(m["network.modem.refusal.modemReplaced"]());
	});

	it("still saves for a device that reports no registration", async () => {
		const bare = modem() as Record<string, unknown>;
		delete bare.registration_id;
		configure.mockResolvedValue(STORED);
		mount(bare as unknown as Modem, null);
		await fireEvent.click(roamingSwitch());

		await fireEvent.click(saveButton());

		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		expect(configure.mock.calls[0]?.[0]).not.toHaveProperty("registration_id");
	});
});

describe("a save that was still out when its modem was replaced", () => {
	// The page unmounts the dialog when the modem behind it leaves or is
	// replaced, and mounts a new one for whatever takes the index. A save the
	// first dialog sent belongs to that dialog alone: the new one opens calm,
	// and the first one's late answer settles nothing in it.
	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((r) => {
			resolve = r;
		});
		return { promise, resolve };
	}

	function mountFor(live: Modem, registration: string | null) {
		const states: string[] = [];
		publishModems({ "0": live });
		const view = render(ModemConfigDialog, {
			props: {
				open: true,
				modem: live,
				deviceId: "0",
				...(registration === null ? {} : { registrationId: registration }),
				stableKey: live.stable_key ?? undefined,
				onEditStateChange: (s: string) => states.push(s),
			},
		});
		return { view, states };
	}

	async function saveThenUnmount(first: Modem, registration: string | null) {
		const reply = deferred<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const a = mountFor(first, registration);
		await fireEvent.click(roamingSwitch());
		await fireEvent.click(saveButton());
		await waitFor(() => expect(configure).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(a.states.at(-1)).toBe("saving"));
		a.view.unmount();
		return reply;
	}

	it("opens the replacement's settings with nothing saving", async () => {
		const reply = await saveThenUnmount(modem(), "reg-a");
		const replaced = { ...modem(), registration_id: "reg-b" } as Modem;

		const b = mountFor(replaced, "reg-b");
		await tick();

		expect(b.states.at(-1)).toBe("none");
		expect(saveButton().getAttribute("aria-busy")).not.toBe("true");

		reply.resolve({ success: true });
		await tick();
		await tick();
		expect(b.states.at(-1)).toBe("none");
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
	});

	it("drops the save with its dialog when the device reports no registration", async () => {
		const bare = modem() as Record<string, unknown>;
		delete bare.registration_id;
		const reply = await saveThenUnmount(bare as unknown as Modem, null);

		const b = mountFor(bare as unknown as Modem, null);
		await tick();

		expect(b.states.at(-1)).toBe("none");

		// The new dialog can save at once: no earlier attempt holds its key.
		configure.mockResolvedValueOnce({
			success: true,
			disconnected: true,
			applied: { ...CONFIG, network_type: "4g", roaming: false },
		});
		await fireEvent.click(roamingSwitch());
		await fireEvent.click(saveButton());
		await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));

		reply.resolve({ success: false, error: "write_failed" });
		await tick();
		await tick();
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
	});
});
