// @vitest-environment jsdom
/**
 * On a phone-only box, restart is never a dead end. While a device sends through
 * the box, or the box still can't tell after its startup check, Reboot becomes a
 * hold-to-restart button plus a plain "Restart without holding" button. Both
 * open a confirmation that names what stops for the saved setup. "Restart
 * anyway" in it is the only path that sends `acceptCarryingCost`.
 */
import { m } from "@ceraui/i18n/svelte";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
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
} from "$lib/rpc/async-operation.svelte";
import { setLiveStatus } from "../../tests/fixtures/live-status.svelte.ts";
import PowerDialog from "./PowerDialog.svelte";

type Carrying = "streaming" | "idle" | "unknown";
const state = vi.hoisted(() => ({
	streaming: false,
	updating: false as unknown,
}));
const rebootRpc = vi.hoisted(() => vi.fn());
const poweroffRpc = vi.hoisted(() => vi.fn());
const markRebooting = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", () => ({
	rpc: { system: { reboot: rebootRpc, poweroff: poweroffRpc } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { liveStatus } = await import(
		"../../tests/fixtures/live-status.svelte.ts"
	);
	return {
		getStatus: () => liveStatus(),
		getUplinks: () => undefined,
		getIsStreaming: () => state.streaming,
		getUpdating: () => state.updating,
		getIsConnected: () => true,
	};
});
vi.mock("$lib/stores/connection-ux.svelte", () => ({
	markRebooting,
	clearRebooting: vi.fn(),
	getIsRebooting: () => true,
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));

const HOLD = m["live.phone.restartHoldLabel"]();
const NO_HOLD = m["live.phone.restartNoHold"]();
const HINT = m["live.phone.restartHoldHint"]();
const ANYWAY = m["live.phone.restartAnyway"]();
const ANYWAY_TITLE = m["live.phone.restartAnywayTitle"]();
const SURE_TITLE = m["dialogs.areYouSure"]();
const REBOOT = m["advanced.reboot"]();

function phoneBox(carrying: Carrying, startup?: boolean) {
	setLiveStatus({
		phone_box: true,
		carrying: {
			state: carrying,
			...(startup === undefined ? {} : { startup }),
		},
	});
}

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
	phoneBox("streaming", false);
	state.streaming = false;
	state.updating = false;
	rebootRpc.mockReset();
	rebootRpc.mockResolvedValue({ success: true });
	poweroffRpc.mockReset();
	markRebooting.mockClear();
	initAsyncOperations();
});

afterEach(() => {
	// jsdom keeps one timer for all animation frames. Unmount and let it finish on
	// the mocked clock, or no later dialog in this file completes its closing.
	cleanup();
	if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
	vi.useRealTimers();
	destroyAsyncOperations();
	document.body.innerHTML = "";
});

const button = (name: string) => screen.getByRole("button", { name });
const queryButton = (name: string) => screen.queryByRole("button", { name });
const costDialog = () => screen.queryByRole("dialog", { name: ANYWAY_TITLE });
const plainDialog = () => screen.queryByRole("dialog", { name: SURE_TITLE });
const inDialog = (dialog: HTMLElement | null, name: string) =>
	within(dialog as HTMLElement).getByRole("button", { name, exact: true });

describe("restart while a device sends through the box", () => {
	it.each([
		["moblin", "If Moblin is using the box's links, it loses them"],
		["srt", "If IRL Pro or another SRT app is sending to the box"],
		["internet", "Devices using the box's internet lose it"],
		[null, "Anything going through the box is cut until it's back."],
	] as const)("names what stops for the saved setup %s", async (way, cost) => {
		render(PowerDialog, { props: { open: true, way } });
		await fireEvent.click(button(NO_HOLD));
		expect(costDialog()?.textContent).toContain(cost);
		expect(inDialog(costDialog(), ANYWAY)).toBeTruthy();
	});

	it("says what it saw, or that it can't tell", () => {
		const { unmount } = render(PowerDialog, { props: { open: true } });
		expect(document.body.textContent).toContain(
			"The box recently saw a connected device sending through it.",
		);
		unmount();
		phoneBox("unknown", false);
		render(PowerDialog, { props: { open: true } });
		expect(document.body.textContent).toContain(
			"The box can't tell whether a device is sending through it.",
		);
	});

	it("Restart anyway sends the acceptance and hands off to the reboot banner", async () => {
		render(PowerDialog, { props: { open: true, way: "srt" } });
		await fireEvent.click(button(NO_HOLD));
		await fireEvent.click(inDialog(costDialog(), ANYWAY));
		await waitFor(() =>
			expect(rebootRpc).toHaveBeenCalledWith({ acceptCarryingCost: true }),
		);
		await waitFor(() => expect(markRebooting).toHaveBeenCalledOnce());
	});

	it("cancel sends nothing", async () => {
		render(PowerDialog, { props: { open: true } });
		await fireEvent.click(button(NO_HOLD));
		await fireEvent.click(inDialog(costDialog(), m["dialogs.cancel"]()));
		expect(rebootRpc).not.toHaveBeenCalled();
	});

	it("power off stays held and says why", () => {
		render(PowerDialog, { props: { open: true } });
		expect(button(m["advanced.powerOff"]())).toHaveProperty("disabled", true);
		expect(
			screen.getByText(
				"Power off is paused while the box protects recent client activity.",
			),
		).toBeTruthy();
	});
});

describe("the hold", () => {
	it("opens the confirmation after one second, without restarting", async () => {
		vi.useFakeTimers();
		render(PowerDialog, { props: { open: true } });
		const hold = button(HOLD);
		await fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
		expect(hold.textContent).toContain(m["live.phone.restartHolding"]());
		await vi.advanceTimersByTimeAsync(999);
		expect(costDialog()).toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		await fireEvent.pointerUp(hold, { button: 0, pointerId: 1 });
		await fireEvent.click(hold);
		expect(costDialog()).toBeTruthy();
		expect(document.body.textContent).not.toContain(HINT);
		expect(rebootRpc).not.toHaveBeenCalled();
	});

	it("a short tap only explains the hold and the alternative", async () => {
		vi.useFakeTimers();
		render(PowerDialog, { props: { open: true } });
		const hold = button(HOLD);
		await fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
		await vi.advanceTimersByTimeAsync(300);
		await fireEvent.pointerUp(hold, { button: 0, pointerId: 1 });
		await fireEvent.click(hold);
		await vi.advanceTimersByTimeAsync(2000);
		expect(costDialog()).toBeNull();
		expect(document.body.textContent).toContain(HINT);
		// It stays while the next press lasts, so the button does not move away.
		await fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
		expect(document.body.textContent).toContain(HINT);
		await vi.advanceTimersByTimeAsync(1000);
		expect(costDialog()).toBeTruthy();
		expect(document.body.textContent).not.toContain(HINT);
	});

	it("moving off the button stops it", async () => {
		vi.useFakeTimers();
		render(PowerDialog, { props: { open: true } });
		const hold = button(HOLD);
		vi.spyOn(hold, "getBoundingClientRect").mockReturnValue(
			new DOMRect(0, 0, 200, 44),
		);
		await fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
		await fireEvent.pointerMove(hold, { clientX: 190, clientY: 40 });
		expect(hold.dataset.holding).toBe("true");
		await fireEvent.pointerMove(hold, { clientX: 190, clientY: 60 });
		expect(hold.dataset.holding).toBe("false");
		await vi.advanceTimersByTimeAsync(2000);
		expect(costDialog()).toBeNull();
		expect(document.body.textContent).toContain(HINT);
	});

	it("an assistive-technology click alone never restarts", async () => {
		render(PowerDialog, { props: { open: true } });
		await fireEvent.click(button(HOLD));
		expect(costDialog()).toBeNull();
		expect(document.body.textContent).toContain(HINT);
	});

	it.each(["Enter", " "])(
		"works from the keyboard (%j), and the key still held presses nothing in the confirmation",
		async (key) => {
			vi.useFakeTimers();
			render(PowerDialog, { props: { open: true } });
			const hold = button(HOLD);
			await fireEvent.keyDown(hold, { key });
			await fireEvent.keyDown(hold, { key, repeat: true });
			await vi.advanceTimersByTimeAsync(1000);
			const confirm = inDialog(costDialog(), ANYWAY);
			// fireEvent answers false for a cancelled event: the browser then
			// presses nothing.
			expect(await fireEvent.keyDown(confirm, { key, repeat: true })).toBe(
				false,
			);
			expect(await fireEvent.keyUp(confirm, { key })).toBe(false);
			// Once it was let go, the same key works there again.
			expect(await fireEvent.keyDown(confirm, { key })).toBe(true);
			expect(await fireEvent.keyUp(confirm, { key })).toBe(true);
			expect(rebootRpc).not.toHaveBeenCalled();
		},
	);

	it("a release the page never saw does not block the next key press", async () => {
		vi.useFakeTimers();
		render(PowerDialog, { props: { open: true } });
		await fireEvent.keyDown(button(HOLD), { key: " " });
		await vi.advanceTimersByTimeAsync(1000);
		const confirm = inDialog(costDialog(), ANYWAY);
		expect(await fireEvent.keyDown(confirm, { key: " " })).toBe(true);
		expect(await fireEvent.keyUp(confirm, { key: " " })).toBe(true);
	});

	it("is described by what stops", () => {
		render(PowerDialog, { props: { open: true, way: "moblin" } });
		const described = (button(HOLD).getAttribute("aria-describedby") ?? "")
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent ?? "")
			.join(" ");
		expect(described).toContain("recently saw a connected device");
		expect(described).toContain("If Moblin is using the box's links");
	});
});

describe("the acceptance needs a confirmation that named the cost", () => {
	it("an ordinary confirmation closes when a device starts sending", async () => {
		phoneBox("idle");
		render(PowerDialog, { props: { open: true } });
		await fireEvent.click(button(REBOOT));
		const confirm = inDialog(plainDialog(), REBOOT);
		phoneBox("streaming", false);
		await waitFor(() => expect(plainDialog()).toBeNull());
		await fireEvent.click(confirm);
		expect(rebootRpc).not.toHaveBeenCalledWith({ acceptCarryingCost: true });
		expect(button(HOLD)).toBeTruthy();
	});

	it("retry after a restart that did not happen asks again once a device sends", async () => {
		vi.useFakeTimers();
		phoneBox("idle");
		render(PowerDialog, { props: { open: true, countdownSeconds: 1 } });
		await fireEvent.click(button(REBOOT));
		await fireEvent.click(inDialog(plainDialog(), REBOOT));
		await vi.advanceTimersByTimeAsync(1000);
		expect(rebootRpc).toHaveBeenCalledTimes(1);
		phoneBox("streaming", false);
		await vi.advanceTimersByTimeAsync(0);
		await fireEvent.click(button(m["settings.dialogs.rebootRecoveryRetry"]()));
		expect(rebootRpc).toHaveBeenCalledTimes(1);
		await fireEvent.click(inDialog(costDialog(), ANYWAY));
		await vi.advanceTimersByTimeAsync(0);
		expect(rebootRpc).toHaveBeenCalledTimes(2);
		expect(rebootRpc).toHaveBeenLastCalledWith({ acceptCarryingCost: true });
	});
});

describe("what still holds restart", () => {
	it("the startup check", () => {
		phoneBox("unknown", true);
		render(PowerDialog, { props: { open: true } });
		expect(queryButton(HOLD)).toBeNull();
		expect(button(REBOOT)).toHaveProperty("disabled", true);
	});

	it("the box's own stream", () => {
		state.streaming = true;
		render(PowerDialog, { props: { open: true } });
		expect(queryButton(HOLD)).toBeNull();
		expect(queryButton(NO_HOLD)).toBeNull();
		expect(button(REBOOT)).toHaveProperty("disabled", true);
	});

	it("a running install, which is then the reason shown", () => {
		state.updating = { downloading: 1, unpacking: 0, setting_up: 0, total: 2 };
		render(PowerDialog, { props: { open: true } });
		expect(queryButton(HOLD)).toBeNull();
		expect(
			screen.getByText(m["settings.dialogs.blockedUpdating"]()),
		).toBeTruthy();
	});

	it("nothing on an idle box, which restarts without the acceptance", async () => {
		phoneBox("idle");
		render(PowerDialog, { props: { open: true } });
		expect(queryButton(HOLD)).toBeNull();
		await fireEvent.click(button(REBOOT));
		await fireEvent.click(inDialog(plainDialog(), REBOOT));
		await waitFor(() => expect(rebootRpc).toHaveBeenCalledWith());
	});
});
