// @vitest-environment jsdom
/**
 * ModemLendingDialog, on the rendered DOM:
 *
 *   1. The status is the service's report, and a login alone never reads as
 *      lending.
 *   2. The password is sent once, is gone from the field before the answer
 *      arrives, and an empty field keeps the stored one.
 *   3. Only complete settings can be saved, turning lending off sends nothing
 *      else, and what is typed during a save stays.
 *   4. A failed save, settings that aren't in effect yet and a device that
 *      stops answering are said out loud.
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	LendingModem,
	MoblinkLending,
	MoblinkLendingSettings,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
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
	destroyAsyncOperations,
	initAsyncOperations,
} from "../../lib/rpc/async-operation.svelte.js";
import ModemLendingDialog from "./ModemLendingDialog.svelte";

const getLending = vi.hoisted(() => vi.fn());
const setLending = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/client")>()),
	rpc: {
		moblink: { getLending, setLending },
		status: { getStatus: async () => ({}) },
	},
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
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
	if (!window.HTMLElement.prototype.hasPointerCapture) {
		window.HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
	}
	initAsyncOperations();
});

beforeEach(() => {
	getLending.mockReset();
	setLending.mockReset();
	setLending.mockResolvedValue({ success: true });
	toastError.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
	destroyAsyncOperations();
	initAsyncOperations();
});

const OFF: MoblinkLendingSettings = {
	enabled: false,
	password_set: false,
	streams: "auto",
	modems: "all",
};
const ON: MoblinkLendingSettings = {
	enabled: true,
	password_set: true,
	streams: ["192.168.1.20"],
	modems: ["3-1.1"],
};
const modem = (
	name: string,
	state: LendingModem["state"],
	rest: Partial<LendingModem> = {},
): LendingModem => ({
	name,
	port: name.split("@")[0] ?? name,
	interface: "usb0",
	label: "Test modem",
	absent: state === "absent",
	...(state ? { state } : {}),
	...rest,
});

function answer(
	settings: MoblinkLendingSettings,
	rest: Partial<MoblinkLending> = {},
): MoblinkLending {
	return {
		installed: true,
		settings,
		state: settings.enabled ? "lending" : "off",
		modems: [modem("3-1.1", undefined), modem("3-1.2", undefined)],
		streams: [],
		...rest,
	};
}

async function open(report: MoblinkLending) {
	getLending.mockResolvedValue(report);
	render(ModemLendingDialog, { props: { open: true } });
	await screen.findByTestId("lending-switch");
}

const state = () => screen.getByTestId("lending-status").dataset.state;
const switchEl = () => screen.getByTestId("lending-switch");
const passwordField = () =>
	screen.getByTestId("lending-password") as HTMLInputElement;
const saveButton = () =>
	screen.getByRole("button", {
		name: m["dialogs.save"](),
	}) as HTMLButtonElement;
const pick = (group: string, value: string) =>
	fireEvent.click(
		screen
			.getByTestId(group)
			.querySelector(`[data-value="${value}"]`) as HTMLElement,
	);
const type = (element: Element, value: string) =>
	fireEvent.input(element, { target: { value } });

describe("status", () => {
	it("reads as lending only with data, and shows the rates per modem", async () => {
		await open(
			answer(ON, {
				modems: [
					modem("3-1.1", "carrying", { up_kbps: 4200, down_kbps: 90 }),
					modem("3-1.2", undefined),
				],
			}),
		);
		expect(state()).toBe("lending");
		const rows = screen.getAllByTestId("lending-modem");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain("4.2 Mbps");
		expect(rows[0]?.textContent).toContain("90 kbps");
	});

	it("a silent login says so and names the likely cause", async () => {
		await open(
			answer(ON, {
				modems: [modem("3-1.1", "connected", { silent_seconds: 130 })],
				streams: [
					{
						address: "192.168.1.20:7777",
						no_local_route: false,
						state: "connected",
					},
				],
			}),
		);
		expect(state()).toBe("connected");
		expect(screen.getByTestId("lending-modem").textContent).toContain(
			m["settings.lending.modem.silent"]({ minutes: 2 }),
		);
		expect(screen.getByTestId("lending-hint").textContent).toContain("UDP");
	});

	it("waits while this device streams, without modem rows", async () => {
		await open(
			answer(ON, { state: "paused", modems: [modem("3-1.1", "unknown")] }),
		);
		expect(state()).toBe("paused");
		expect(screen.getByTestId("lending-body").textContent).toBe(
			m["settings.lending.body.paused"](),
		);
		expect(screen.queryByTestId("lending-modem")).toBeNull();
	});

	it("shows the service's own reason, and an unchanged save can retry", async () => {
		await open(answer(ON, { state: "error", message: "MODEMS: no such port" }));
		expect(screen.getByTestId("lending-message").textContent).toContain(
			"MODEMS: no such port",
		);
		expect(saveButton().disabled).toBe(false);
	});

	it("stops vouching for a state once the device stops answering", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await open(answer(ON, { modems: [modem("3-1.1", "carrying")] }));
		expect(state()).toBe("lending");
		getLending.mockRejectedValue(new Error("gone"));
		await vi.advanceTimersByTimeAsync(2_100);
		await waitFor(() => expect(state()).toBe("unknown"));
		expect(screen.queryByTestId("lending-modem")).toBeNull();
		expect(saveButton().disabled).toBe(true);
	});
});

describe("form", () => {
	it("starts off, with nothing to save", async () => {
		await open(answer(OFF));
		expect(state()).toBe("off");
		expect(switchEl().getAttribute("aria-checked")).toBe("false");
		expect(screen.queryByTestId("lending-password")).toBeNull();
		expect(saveButton().disabled).toBe(true);
	});

	it("asks for a password, then sends it once and forgets it", async () => {
		await open(answer(OFF));
		await fireEvent.click(switchEl());
		expect(saveButton().disabled).toBe(true);
		expect(screen.getByTestId("lending-note").textContent).toBe(
			m["settings.lending.missingPassword"](),
		);

		await type(passwordField(), "example-password");
		expect(saveButton().disabled).toBe(false);
		let finish: (value: { success: boolean }) => void = () => {};
		setLending.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		await fireEvent.click(saveButton());
		expect(setLending).toHaveBeenCalledExactlyOnceWith({
			enabled: true,
			password: "example-password",
			streams: "auto",
			modems: "all",
		});
		expect(passwordField().value).toBe("");

		getLending.mockResolvedValue(
			answer({ ...OFF, enabled: true, password_set: true }),
		);
		finish({ success: true });
		await waitFor(() =>
			expect(passwordField().placeholder).toBe(
				m["settings.lending.passwordSaved"](),
			),
		);
		expect(saveButton().disabled).toBe(true);
	});

	it("keeps the stored password when only other settings change", async () => {
		await open(answer(ON));
		await pick("lending-modem-choice", "all");
		await fireEvent.click(saveButton());
		expect(setLending).toHaveBeenCalledExactlyOnceWith({
			enabled: true,
			streams: ["192.168.1.20"],
			modems: "all",
		});
	});

	it("takes several addresses and refuses what isn't one", async () => {
		await open(answer(ON));
		const field = screen.getByTestId("lending-addresses");
		await type(field, "192.168.1.20\nmy-desk.local");
		expect(screen.getByTestId("lending-addresses-hint").textContent).toContain(
			"my-desk.local",
		);
		expect(saveButton().disabled).toBe(true);

		await type(field, "192.168.1.20, 10.0.0.5:7000\n192.168.1.20:7777");
		await fireEvent.click(saveButton());
		expect(setLending).toHaveBeenCalledExactlyOnceWith({
			enabled: true,
			streams: ["192.168.1.20", "10.0.0.5:7000"],
			modems: ["3-1.1"],
		});
	});

	it("needs at least one modem, and lists one that isn't plugged in", async () => {
		await open(
			answer(ON, {
				modems: [modem("3-1.1", "absent"), modem("3-1.2", undefined)],
			}),
		);
		const first = screen.getByTestId("lending-choose-3-1.1");
		expect(first.getAttribute("aria-checked")).toBe("true");
		expect(first.closest("li")?.textContent).toContain(
			m["settings.lending.modem.absent"](),
		);
		await fireEvent.click(first);
		expect(saveButton().disabled).toBe(true);
		await fireEvent.click(screen.getByTestId("lending-choose-3-1.2"));
		await fireEvent.click(saveButton());
		expect(setLending.mock.calls[0]?.[0].modems).toEqual(["3-1.2"]);
	});

	it("leaves out what might not be a modem until it is chosen", async () => {
		await open(
			answer(
				{ ...ON, modems: "all" },
				{
					modems: [
						modem("3-1.1", "carrying"),
						modem("3-1.3@04e8:6863", undefined, {
							label: "Phone",
							uncertain: true,
						}),
					],
				},
			),
		);
		expect(screen.getAllByTestId("lending-modem")).toHaveLength(1);
		expect(screen.getByTestId("lending-left-out").textContent?.trim()).toBe(
			m["settings.lending.modemsAllExcept"]({ name: "Phone" }),
		);
		await pick("lending-modem-choice", "chosen");
		const phone = screen.getByTestId("lending-choose-3-1.3@04e8:6863");
		expect(phone.getAttribute("aria-checked")).toBe("false");
		const shown = phone.closest("li")?.textContent;
		expect(shown).toContain(m["settings.lending.modemUncertain"]());
		expect(shown).toContain("3-1.3");
		expect(shown).not.toContain("04e8");
		await fireEvent.click(phone);
		await fireEvent.click(saveButton());
		expect(setLending.mock.calls[0]?.[0].modems).toEqual([
			"3-1.1",
			"3-1.3@04e8:6863",
		]);
	});

	it("keeps the stored names of modems it wasn't asked to change", async () => {
		const modems = ["3-1.1", "4-1.3@04e8:6863", "wwan7"];
		await open(
			answer(
				{ ...ON, modems },
				{
					modems: [
						modem("3-1.1", "standby"),
						modem("4-1.3@04e8:6863", "standby", { port: "3-1.3" }),
						modem("wwan7", undefined, { interface: null, absent: true }),
					],
				},
			),
		);
		await type(passwordField(), "another one");
		await fireEvent.click(saveButton());
		expect(setLending.mock.calls[0]?.[0].modems).toEqual(modems);
	});

	it("shows why saved settings were refused, as the stored ones", async () => {
		await open(answer(ON));
		await type(screen.getByTestId("lending-addresses"), "10.0.0.5");
		setLending.mockResolvedValue({ success: false, error: "refused" });
		getLending.mockResolvedValue(
			answer(
				{ ...ON, streams: ["10.0.0.5"] },
				{ state: "error", message: "STREAMS: not usable" },
			),
		);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(state()).toBe("error"));
		expect(toastError.mock.calls[0]?.[0]).toBe(
			m["settings.lending.body.error"](),
		);
		expect(screen.getByTestId("lending-message").textContent).toContain(
			"STREAMS: not usable",
		);
		// Stored, so nothing is left unsaved, and Save can try again.
		expect(screen.queryByTestId("lending-note")).toBeNull();
		await waitFor(() => expect(saveButton().disabled).toBe(false));
	});

	it("turning it off sends only that, not half-edited fields", async () => {
		await open(answer(ON));
		await type(screen.getByTestId("lending-addresses"), "not an address");
		await type(passwordField(), "half typed");
		await fireEvent.click(switchEl());
		await fireEvent.click(saveButton());
		expect(setLending).toHaveBeenCalledExactlyOnceWith({ enabled: false });
	});

	it("says when the device hasn't switched over yet, and can try again", async () => {
		await open(
			answer(
				{ ...ON, enabled: false },
				{
					not_applied: true,
					state: "lending",
					modems: [modem("3-1.1", "carrying")],
				},
			),
		);
		// It still lends, whatever the switch says.
		expect(state()).toBe("lending");
		expect(screen.getByTestId("lending-hint").textContent).toContain(
			m["settings.lending.error.restart"](),
		);
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		expect(setLending).toHaveBeenCalledExactlyOnceWith({ enabled: false });
	});

	it("asks for a modem when the stored choice names none", async () => {
		await open(
			answer(
				{ ...ON, modems: [] },
				{
					state: "error",
					settings_invalid: true,
					modems: [modem("3-1.1", undefined)],
				},
			),
		);
		expect(
			screen.getByTestId("lending-choose-3-1.1").getAttribute("aria-checked"),
		).toBe("false");
		expect(saveButton().disabled).toBe(true);
		expect(screen.getByTestId("lending-note").textContent).toBe(
			m["settings.lending.missingModem"](),
		);
		await fireEvent.click(screen.getByTestId("lending-choose-3-1.1"));
		await fireEvent.click(saveButton());
		expect(setLending.mock.calls[0]?.[0].modems).toEqual(["3-1.1"]);
	});

	it("keeps what is typed while the saved settings are read back", async () => {
		await open(answer(ON));
		await type(screen.getByTestId("lending-addresses"), "10.0.0.5");
		let reply: (value: MoblinkLending) => void = () => {};
		getLending.mockReturnValue(new Promise((resolve) => (reply = resolve)));
		await fireEvent.click(saveButton());
		await waitFor(() => expect(setLending).toHaveBeenCalledOnce());
		await type(screen.getByTestId("lending-addresses"), "10.0.0.5\n10.0.0.6");
		await type(passwordField(), "next-password");
		reply(answer({ ...ON, streams: ["10.0.0.5"] }));
		await waitFor(() => expect(saveButton().disabled).toBe(false));
		expect(
			(screen.getByTestId("lending-addresses") as HTMLTextAreaElement).value,
		).toBe("10.0.0.5\n10.0.0.6");
		expect(passwordField().value).toBe("next-password");
	});

	it("keeps the edits and says so when saving fails", async () => {
		await open(answer(ON));
		await pick("lending-streams", "auto");
		setLending.mockResolvedValue({ success: false, error: "failed" });
		await fireEvent.click(saveButton());
		await waitFor(() =>
			expect(toastError.mock.calls[0]?.[0]).toBe(
				m["settings.lending.error.save"](),
			),
		);
		expect(
			screen
				.getByTestId("lending-streams")
				.querySelector('[data-value="auto"]')
				?.getAttribute("aria-checked"),
		).toBe("true");
		await waitFor(() => expect(saveButton().disabled).toBe(false));
	});

	it("a poll doesn't overwrite what is being edited", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await open(answer(ON));
		await type(screen.getByTestId("lending-addresses"), "10.0.0.5");
		const asked = getLending.mock.calls.length;
		await vi.advanceTimersByTimeAsync(4_100);
		expect(getLending.mock.calls.length).toBeGreaterThan(asked);
		expect(
			(screen.getByTestId("lending-addresses") as HTMLTextAreaElement).value,
		).toBe("10.0.0.5");
	});
});
