// @vitest-environment jsdom
/**
 * PowerDialog — native-feel async state for reboot / poweroff (Todo 14, S7).
 *
 * Both destructive power actions now route through the keyed async-operation
 * machine (`osCommand`), which owns the re-entry guard, the in-flight `pending`
 * phase, and the single failure-feedback toast. These tests drive the real dialog
 * against a mocked `rpc.system.*` (the real osCommand runs — it is NOT mocked) and
 * assert the three contract points the task requires per action:
 *   in-flight  → a second dispatch while the first is in flight is blocked
 *   success    → reboot hands off to the rebooting banner; poweroff closes
 *   failure    → a refused op surfaces an error toast AND releases re-entry
 */
import { m } from "@ceraui/i18n/svelte";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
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
	destroyAsyncOperations,
	initAsyncOperations,
} from "$lib/rpc/async-operation.svelte";
import PowerDialog from "./PowerDialog.svelte";

const state = vi.hoisted(() => ({
	status: undefined as
		| {
				phone_box: boolean;
				carrying?: { state: "streaming" | "idle" | "unknown" };
		  }
		| undefined,
	streaming: false,
	updating: false as boolean,
	connected: true,
	rebooting: false,
}));

const markRebooting = vi.hoisted(() => vi.fn());
const clearRebooting = vi.hoisted(() => vi.fn());
const rebootRpc = vi.hoisted(() => vi.fn());
const poweroffRpc = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", () => ({
	rpc: { system: { reboot: rebootRpc, poweroff: poweroffRpc } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => state.status,
	getUplinks: () => undefined,
	getIsStreaming: () => state.streaming,
	getUpdating: () => state.updating,
	getIsConnected: () => state.connected,
}));

vi.mock("$lib/stores/connection-ux.svelte", () => ({
	markRebooting,
	clearRebooting,
	getIsRebooting: () => state.rebooting,
}));

vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
}));

const POWER_TITLE = m["settings.index.power"]();
const CONFIRM_TITLE = m["dialogs.areYouSure"]();
const REBOOT_LABEL = m["advanced.reboot"]();
const POWEROFF_LABEL = m["advanced.powerOff"]();

function deferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function confirm(label: string): Promise<void> {
	const powerDialog = screen.getByRole("dialog", { name: POWER_TITLE });
	await fireEvent.click(
		within(powerDialog).getByRole("button", { name: label, exact: true }),
	);
	const confirmDialog = screen.getByRole("dialog", { name: CONFIRM_TITLE });
	const answer = within(confirmDialog).getByRole("button", {
		name: label,
		exact: true,
	});
	// Power off takes its answer once it can no longer be a double tap.
	if (label === POWEROFF_LABEL) {
		await waitFor(() => expect(answer).toHaveProperty("disabled", false));
	}
	await fireEvent.click(answer);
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
	state.status = undefined;
	state.streaming = false;
	state.updating = false;
	state.connected = true;
	state.rebooting = false;
	markRebooting.mockClear();
	clearRebooting.mockClear();
	rebootRpc.mockReset();
	poweroffRpc.mockReset();
	toastError.mockClear();
	// Warm the async-operation store up front (as main.ts does) so the `busy`
	// derived wires to the live registry instead of lazily creating it mid-render.
	initAsyncOperations();
});

afterEach(() => {
	// Reset the keyed async-operation singleton so a lingering phase from one test
	// never bleeds re-entry state into the next.
	destroyAsyncOperations();
});

describe("PowerDialog — reboot async state", () => {
	it("blocks a re-entrant reboot while the first dispatch is in flight", async () => {
		const d = deferred<{ success: boolean }>();
		rebootRpc.mockReturnValueOnce(d.promise);
		rebootRpc.mockResolvedValue({ success: true });

		render(PowerDialog, { props: { open: true } });

		await confirm(REBOOT_LABEL); // dispatch 1 — left in flight (deferred)
		await Promise.resolve();
		expect(rebootRpc).toHaveBeenCalledOnce();

		// A second confirm while the first is still pending must NOT dispatch again.
		await confirm(REBOOT_LABEL);
		await Promise.resolve();
		expect(rebootRpc).toHaveBeenCalledOnce();

		// Resolving the first dispatch hands off to the rebooting banner exactly once.
		d.resolve({ success: true });
		await waitFor(() => expect(markRebooting).toHaveBeenCalledOnce());
	});

	it("surfaces a failure and releases re-entry when a reboot is refused", async () => {
		rebootRpc.mockResolvedValue({ success: false });

		render(PowerDialog, { props: { open: true } });

		await confirm(REBOOT_LABEL);
		await waitFor(() => expect(toastError).toHaveBeenCalled());
		// A refused op never advances to the rebooting banner.
		expect(markRebooting).not.toHaveBeenCalled();

		// Re-entry was released by the failure → a retry dispatches again.
		await confirm(REBOOT_LABEL);
		await waitFor(() => expect(rebootRpc).toHaveBeenCalledTimes(2));
	});
});

describe("PowerDialog — poweroff async state", () => {
	it("dispatches poweroff and does not mark rebooting on success", async () => {
		poweroffRpc.mockResolvedValue({ success: true });

		render(PowerDialog, { props: { open: true } });

		await confirm(POWEROFF_LABEL);
		await waitFor(() => expect(poweroffRpc).toHaveBeenCalledOnce());
		// A powered-off device never returns — the rebooting banner is never armed.
		expect(markRebooting).not.toHaveBeenCalled();
		expect(toastError).not.toHaveBeenCalled();
	});

	it("surfaces a failure and releases re-entry when poweroff is refused", async () => {
		poweroffRpc.mockResolvedValue({ success: false });

		render(PowerDialog, { props: { open: true } });

		await confirm(POWEROFF_LABEL);
		await waitFor(() => expect(toastError).toHaveBeenCalled());

		await confirm(POWEROFF_LABEL);
		await waitFor(() => expect(poweroffRpc).toHaveBeenCalledTimes(2));
	});

	it("leaves the question open and sends nothing on a double tap", async () => {
		poweroffRpc.mockResolvedValue({ success: true });

		render(PowerDialog, { props: { open: true } });

		await fireEvent.click(
			within(screen.getByRole("dialog", { name: POWER_TITLE })).getByRole(
				"button",
				{ name: POWEROFF_LABEL, exact: true },
			),
		);
		// The question's button now lies under the same finger.
		const answer = within(
			screen.getByRole("dialog", { name: CONFIRM_TITLE }),
		).getByRole("button", { name: POWEROFF_LABEL, exact: true });
		// `click()` leaves a disabled button alone, as a finger does; `fireEvent` does not.
		answer.click();
		await tick();
		expect(poweroffRpc).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: CONFIRM_TITLE })).toBeTruthy();

		await waitFor(() => expect(answer).toHaveProperty("disabled", false));
		await fireEvent.click(answer);
		await waitFor(() => expect(poweroffRpc).toHaveBeenCalledOnce());
	});
});

for (const reason of [
	"shutdown_inhibited",
	"other_users",
	"shutdown_unavailable",
	"shutdown_uncertain",
] as const) {
	it(`renders translated power refusal ${reason} with relevant override`, async () => {
		rebootRpc.mockResolvedValue({ success: false, failureReason: reason });
		render(PowerDialog, { props: { open: true } });
		await confirm(REBOOT_LABEL);
		await waitFor(() =>
			expect(toastError).toHaveBeenCalledWith(
				m[`settings.dialogs.${reason}`](),
			),
		);
		expect(
			Boolean(screen.queryByText(m["settings.dialogs.powerOverride"]())),
		).toBe(reason === "shutdown_inhibited");
		expect(markRebooting).not.toHaveBeenCalled();
	});
}

it("keeps the emergency override hidden on an idle box", () => {
	render(PowerDialog, { props: { open: true } });
	expect(screen.queryByText(m["settings.dialogs.powerOverride"]())).toBeNull();
});

describe("phone-only power admission", () => {
	it.each(["streaming", "unknown"] as const)(
		"blocks restart while client state is %s",
		(stateValue) => {
			state.status = { phone_box: true, carrying: { state: stateValue } };
			render(PowerDialog, { props: { open: true } });
			expect(
				screen.getByRole("button", { name: REBOOT_LABEL, exact: true }),
			).toHaveProperty("disabled", true);
			expect(
				screen.getByText(
					stateValue === "unknown"
						? "You can restart or power off once the box knows whether a device is sending through it."
						: "Restart is paused while the box protects recent client activity.",
				),
			).toBeTruthy();
			expect(rebootRpc).not.toHaveBeenCalled();
		},
	);
	it("keeps restart available for a ready phone-only box", () => {
		state.status = { phone_box: true, carrying: { state: "idle" } };
		render(PowerDialog, { props: { open: true } });
		expect(
			screen.getByRole("button", { name: REBOOT_LABEL, exact: true }),
		).toHaveProperty("disabled", false);
	});
});
