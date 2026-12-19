// @vitest-environment jsdom
/**
 * ModemConfigDialog: a save that takes the modem down reports the dial.
 *
 * Applying an APN, roaming or network change to a connected modem means taking
 * its connection down, and the device now dials it again before it answers.
 * That answer arrives seconds after the echo of the stored settings, so the
 * dialog has two things to get right: it must still be open when the answer
 * comes, and when the answer is "saved, but not connected" it must say so and
 * stay open on the settings that were just saved.
 */

import { m } from "@ceraui/i18n/svelte";
import type { ConnectionStatus, Modem } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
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

import { modemBoundMs } from "$lib/modem/async-surface";
import {
	ASYNC_OP_TERMINAL_LINGER_MS,
	ASYNC_OP_TTL_MS,
	destroyAsyncOperations,
	getOperationPhase,
	sweepOperations,
} from "$lib/rpc/async-operation.svelte";

import {
	publishModems,
	resetModemsFeed,
} from "../../tests/helpers/modem-feed.svelte";
import ModemConfigDialog from "./ModemConfigDialog.svelte";

const configure = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc", () => ({
	rpc: { modems: { configure, setUsbMode: vi.fn(), scan: vi.fn() } },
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
	toast: { error: vi.fn(), success: vi.fn() },
}));

const DEVICE_ID = "7";

const STORED = {
	apn: "old.example",
	username: "",
	password: "",
	roaming: false,
	network: "",
	autoconfig: false,
};

const SAVED = { ...STORED, apn: "new.example" };

const APPLIED = { device: DEVICE_ID, network_type: "4g3g", ...SAVED };

function modem(
	connection: ConnectionStatus,
	config: NonNullable<Modem["config"]>,
): Modem {
	return {
		ifname: "wwan0",
		name: "Quectel RM530N-GL",
		network_type: { supported: ["4g3g"], active: "4g3g" },
		status: { connection, network_type: "4G", signal: 72, roaming: false },
		config,
	};
}

function mount(value: Modem) {
	publishModems({ [DEVICE_ID]: value });
	return render(ModemConfigDialog, {
		props: { open: true, modem: value, deviceId: DEVICE_ID },
	});
}

function saveButton(): HTMLButtonElement {
	return screen.getByRole("button", {
		name: m["network.modem.save"](),
	}) as HTMLButtonElement;
}

function band(): HTMLElement | null {
	return screen.queryByTestId("modem-save-disconnected");
}

async function saveNewApn() {
	await fireEvent.input(document.getElementById("modem-apn") as HTMLElement, {
		target: { value: SAVED.apn },
	});
	await fireEvent.click(saveButton());
	expect(configure).toHaveBeenCalledTimes(1);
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
	destroyAsyncOperations();
	configure.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
	destroyAsyncOperations();
});

/** How long the dialog waits for the device's answer to a save. */
const SAVE_WAIT_MS = modemBoundMs("configure");

describe("a save the device answers only after its dial", () => {
	it("keeps the dialog open on the echo until the answer is there", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();

		// The stored settings come back while the device is still dialling.
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		expect(screen.queryByRole("dialog")).not.toBeNull();
		expect(getOperationPhase(`modem-config:${DEVICE_ID}`)).toBe("pending");

		reply.resolve({ success: true, applied: APPLIED, reconnected: true });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("stays open past its own wait while the call is open, and shows a dial that failed late", async () => {
		// The device has shown the settings stored and its answer is still out
		// when the wait ends. Closing on the echo here lost the "not connected"
		// that came a moment later.
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });

		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await tick();
		expect(getOperationPhase(`modem-config:${DEVICE_ID}`)).toBe("timed_out");
		expect(screen.queryByRole("dialog")).not.toBeNull();
		expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();

		reply.resolve({
			success: true,
			applied: APPLIED,
			reconnected: false,
			disconnected: true,
		});
		await waitFor(() => expect(band()).not.toBeNull());
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("shows a refusal that is answered after the wait", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await tick();

		reply.resolve({ success: false, error: "write_failed" });

		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-refused")).not.toBeNull(),
		);
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("closes on the echo when the call fails after the wait", async () => {
		// The call ran into its own timeout, or the connection dropped, after the
		// wait was over. The device had shown the settings stored, so this is not
		// an unconfirmed save.
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await tick();
		expect(screen.queryByRole("dialog")).not.toBeNull();

		reply.reject(new Error("timeout"));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();
	});

	it("closes when the call fails after the wait and the echo came in between", async () => {
		// The wait ended with nothing shown stored, so the dialog said "not
		// confirmed". Then the device showed the settings, and then the call
		// failed. The band used to stay although the dialog had seen them stored.
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull(),
		);
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		expect(screen.queryByRole("dialog")).not.toBeNull();

		reply.reject(new Error("timeout"));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("keeps the not-confirmed band when the call fails after the wait with no echo", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		mount(modem("connected", STORED));
		await saveNewApn();
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull(),
		);

		reply.reject(new Error("timeout"));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull();
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("sends no second save while it waits past the wait for the answer", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await tick();

		await fireEvent.click(saveButton());
		await tick();

		expect(configure).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	/**
	 * The save's wait has run out with the settings shown stored, and the
	 * registry has dropped the timed-out operation a few seconds later, as it
	 * drops every finished one. The operation then reads `idle` while the call
	 * can still be open for about a second.
	 */
	async function waitOutAndForget() {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		const waitOver = Date.now() + SAVE_WAIT_MS + 1;
		sweepOperations(waitOver);
		await tick();
		sweepOperations(waitOver + ASYNC_OP_TERMINAL_LINGER_MS + 1);
		await tick();
		expect(getOperationPhase(`modem-config:${DEVICE_ID}`)).toBe("idle");
		return reply;
	}

	it("still waits once the registry has forgotten the save, and shows a dial that failed", async () => {
		const reply = await waitOutAndForget();

		expect(screen.queryByRole("dialog")).not.toBeNull();
		expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();

		reply.resolve({
			success: true,
			applied: APPLIED,
			reconnected: false,
			disconnected: true,
		});
		await waitFor(() => expect(band()).not.toBeNull());
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("sends no second save once the registry has forgotten the first, and shows its refusal", async () => {
		// A second save here took the answer of the first away: the dialog
		// only listens to its newest save.
		const reply = await waitOutAndForget();

		await fireEvent.click(saveButton());
		await tick();
		expect(configure).toHaveBeenCalledTimes(1);

		reply.resolve({ success: false, error: "write_failed" });
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-refused")).not.toBeNull(),
		);
	});

	it("closes on a success answered once the registry has forgotten the save", async () => {
		const reply = await waitOutAndForget();

		reply.resolve({ success: true, applied: APPLIED, reconnected: true });

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("closes when the call fails once the registry has forgotten the save", async () => {
		const reply = await waitOutAndForget();

		reply.reject(new Error("timeout"));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("still waits for the answer after the 15 s other writes get", async () => {
		// The device waits up to 10 s for its dial, after about 4 s of writes. An
		// answer that says "not connected" comes at the end of that, and at 15 s
		// the dialog had closed on the echo before it arrived.
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });

		sweepOperations(Date.now() + ASYNC_OP_TTL_MS + 1);
		await tick();
		expect(getOperationPhase(`modem-config:${DEVICE_ID}`)).toBe("pending");
		expect(screen.queryByRole("dialog")).not.toBeNull();

		reply.resolve({
			success: true,
			applied: APPLIED,
			reconnected: false,
			disconnected: true,
		});
		await waitFor(() => expect(band()).not.toBeNull());
	});

	it("closes on the echo when the call itself fails", async () => {
		// The connection to the device dropped after it had shown the settings
		// stored. No answer is coming, and "not confirmed" would be wrong: the
		// dialog has seen them stored.
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		expect(screen.queryByRole("dialog")).not.toBeNull();

		reply.reject(new Error("connection_reset"));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("says the save is not confirmed when the call fails before any echo", async () => {
		configure.mockRejectedValueOnce(new Error("connection_reset"));
		mount(modem("connected", STORED));
		await saveNewApn();

		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull(),
		);
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("keeps a refusal on screen although the stored settings match", async () => {
		// A save with nothing changed always matches the stored settings. Its
		// refusal fails the operation like a dropped call does, and must not be
		// taken for one.
		configure.mockResolvedValueOnce({ success: false, error: "device_busy" });
		mount(modem("connected", STORED));
		await fireEvent.click(saveButton());

		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-refused")).not.toBeNull(),
		);
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("closes on an answer that comes after the wait, once the settings are shown stored", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull(),
		);

		const echoed = modem("connected", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		reply.resolve({ success: true, applied: APPLIED, reconnected: true });

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("shows a dial that failed late over the not-confirmed band", async () => {
		const reply = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(reply.promise);
		mount(modem("connected", STORED));
		await saveNewApn();
		sweepOperations(Date.now() + SAVE_WAIT_MS + 1);
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-unconfirmed")).not.toBeNull(),
		);

		reply.resolve({
			success: true,
			applied: APPLIED,
			reconnected: false,
			disconnected: true,
		});

		await waitFor(() => expect(band()).not.toBeNull());
		expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();
	});
});

describe("a save that left the modem disconnected", () => {
	const DISCONNECTED = {
		success: true,
		applied: APPLIED,
		reconnected: false,
		disconnected: true,
	};

	it("says so in the dialog and keeps it open", async () => {
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });

		await waitFor(() => expect(band()).not.toBeNull());
		expect(band()?.getAttribute("role")).toBe("alert");
		expect(band()?.textContent).toContain(
			m["network.modem.saveDisconnectedTitle"](),
		);
		expect(band()?.textContent).toContain(
			m["network.modem.saveDisconnectedBody"](),
		);
		expect(screen.queryByRole("dialog")).not.toBeNull();
		expect(screen.queryByTestId("modem-save-unconfirmed")).toBeNull();
		expect(screen.queryByTestId("modem-save-refused")).toBeNull();
		// Saving again is the retry the band names.
		expect(saveButton().disabled).toBe(false);
	});

	it("takes the band away once the modem reports connected", async () => {
		// A dial that only needed longer than the device waits ends here.
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const down = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: down });
		await rerender({ modem: down });
		await waitFor(() => expect(band()).not.toBeNull());

		const up = modem("connected", SAVED);
		publishModems({ [DEVICE_ID]: up });
		await rerender({ modem: up });

		await waitFor(() => expect(band()).toBeNull());
		expect(screen.queryByRole("dialog")).not.toBeNull();
	});

	it("shows the band although the row still reads connected from before the save", async () => {
		// The row is a reading up to half a minute old. The answer is about the
		// dial that just ran.
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const stale = modem("connected", SAVED);
		publishModems({ [DEVICE_ID]: stale });
		await rerender({ modem: stale });

		await waitFor(() => expect(band()).not.toBeNull());
	});

	it("does not bring the band back when the modem drops later", async () => {
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const down = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: down });
		await rerender({ modem: down });
		await waitFor(() => expect(band()).not.toBeNull());
		const up = modem("connected", SAVED);
		publishModems({ [DEVICE_ID]: up });
		await rerender({ modem: up });
		await waitFor(() => expect(band()).toBeNull());

		// Minutes later the modem loses its connection for a reason of its own.
		publishModems({ [DEVICE_ID]: down });
		await rerender({ modem: down });
		await tick();

		expect(band()).toBeNull();
	});

	it("keeps the band while the row has only ever read connected, however long and however often it is sent", async () => {
		// A row that reads connected carries no date, and the device sends it
		// again from memory on many occasions. Neither the time that has passed
		// nor the number of updates shows a reading newer than the answer.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		await vi.advanceTimersByTimeAsync(0);
		expect(band()).not.toBeNull();

		for (let sent = 0; sent < 4; sent += 1) {
			const again = modem("connected", SAVED);
			publishModems({ [DEVICE_ID]: again });
			await rerender({ modem: again });
			await vi.advanceTimersByTimeAsync(60_000);
			await tick();
			expect(band()).not.toBeNull();
		}
	});

	it("does not show the band again when the dialog is closed and opened", async () => {
		configure.mockResolvedValueOnce(DISCONNECTED);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		await waitFor(() => expect(band()).not.toBeNull());

		await rerender({ open: false });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await rerender({ open: true });
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeNull());

		expect(band()).toBeNull();
	});

	it("clears the band when the person saves again", async () => {
		configure.mockResolvedValueOnce(DISCONNECTED);
		const retry = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(retry.promise);
		const { rerender } = mount(modem("connected", STORED));
		await saveNewApn();
		const down = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: down });
		await rerender({ modem: down });
		await waitFor(() => expect(band()).not.toBeNull());

		await fireEvent.click(saveButton());

		await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
		expect(band()).toBeNull();
		retry.resolve({ success: true, applied: APPLIED, reconnected: true });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});

describe("a save whose APN the FM350 could not take into its attach profile", () => {
	const ATTACH_FAILED = {
		success: true,
		applied: APPLIED,
		reconnected: false,
		attachApn: "failed",
	};

	it("shows the not-connected band with a line that says why", async () => {
		configure.mockResolvedValueOnce(ATTACH_FAILED);
		const { rerender } = mount(modem("registered", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });

		await waitFor(() => expect(band()).not.toBeNull());
		expect(
			screen.getByTestId("modem-save-attach-failed").textContent,
		).toContain(m["network.modem.saveAttachApnFailed"]());
		expect(screen.queryByRole("dialog")).not.toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	it("shows no such line when the attach profile was written", async () => {
		configure.mockResolvedValueOnce({
			success: true,
			applied: APPLIED,
			reconnected: false,
			disconnected: true,
			attachApn: "applied",
		});
		const { rerender } = mount(modem("registered", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });

		await waitFor(() => expect(band()).not.toBeNull());
		expect(screen.queryByTestId("modem-save-attach-failed")).toBeNull();
	});

	it("takes the line away when the person saves again", async () => {
		configure.mockResolvedValueOnce(ATTACH_FAILED);
		const retry = Promise.withResolvers<unknown>();
		configure.mockReturnValueOnce(retry.promise);
		const { rerender } = mount(modem("registered", STORED));
		await saveNewApn();
		const echoed = modem("registered", SAVED);
		publishModems({ [DEVICE_ID]: echoed });
		await rerender({ modem: echoed });
		await waitFor(() =>
			expect(screen.queryByTestId("modem-save-attach-failed")).not.toBeNull(),
		);

		await fireEvent.click(saveButton());

		await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
		expect(screen.queryByTestId("modem-save-attach-failed")).toBeNull();
		retry.resolve({
			success: true,
			applied: APPLIED,
			reconnected: true,
			attachApn: "applied",
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});
