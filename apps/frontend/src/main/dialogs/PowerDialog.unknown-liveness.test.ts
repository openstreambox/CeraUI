// @vitest-environment jsdom
/**
 * PowerDialog — reboot while the stream state is unknown.
 *
 * A hung stream engine leaves the backend unable to tell whether a stream is
 * running, so it refuses a reboot with `stream_liveness_unknown`. The dialog
 * then asks once and sends the reboot again with `confirmUnknown: true`. Other
 * refusals (a live stream, update work) never offer that ask, and a healthy
 * reboot still sends no input at all.
 */
import { m } from "@ceraui/i18n/svelte";
import {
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
import PowerDialog from "./PowerDialog.svelte";

const state = vi.hoisted(() => ({ streaming: false }));
const markRebooting = vi.hoisted(() => vi.fn());
const rebootRpc = vi.hoisted(() => vi.fn());
const poweroffRpc = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("$lib/rpc/client", () => ({
	rpc: { system: { reboot: rebootRpc, poweroff: poweroffRpc } },
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => undefined,
	getUplinks: () => undefined,
	getIsStreaming: () => state.streaming,
	getUpdating: () => false,
	getIsConnected: () => true,
}));

vi.mock("$lib/stores/connection-ux.svelte", () => ({
	markRebooting,
	clearRebooting: vi.fn(),
	getIsRebooting: () => true,
}));

vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
}));

const POWER_TITLE = m["settings.index.power"]();
const CONFIRM_TITLE = m["dialogs.areYouSure"]();
const REBOOT_LABEL = m["advanced.reboot"]();
const UNKNOWN = { success: false, error: "stream_liveness_unknown" } as const;

async function confirmReboot(): Promise<void> {
	const powerDialog = screen.getByRole("dialog", { name: POWER_TITLE });
	await fireEvent.click(
		within(powerDialog).getByRole("button", {
			name: REBOOT_LABEL,
			exact: true,
		}),
	);
	const confirmDialog = screen.getByRole("dialog", { name: CONFIRM_TITLE });
	await fireEvent.click(
		within(confirmDialog).getByRole("button", {
			name: REBOOT_LABEL,
			exact: true,
		}),
	);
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
	state.streaming = false;
	markRebooting.mockClear();
	rebootRpc.mockReset();
	poweroffRpc.mockReset();
	toastError.mockClear();
	initAsyncOperations();
});

afterEach(() => {
	destroyAsyncOperations();
});

describe("PowerDialog — unknown stream state", () => {
	it("asks once and reboots with confirmUnknown after the operator agrees", async () => {
		rebootRpc.mockResolvedValueOnce(UNKNOWN);
		rebootRpc.mockResolvedValueOnce({ success: true });
		render(PowerDialog, { props: { open: true } });

		await confirmReboot();
		const ask = await screen.findByTestId("reboot-unknown-ask");
		expect(rebootRpc).toHaveBeenCalledWith();
		expect(markRebooting).not.toHaveBeenCalled();
		// The device notification explains the refusal; no extra toast.
		expect(toastError).not.toHaveBeenCalled();
		expect(
			within(ask).getByText(m["settings.dialogs.rebootUnknownBody"]()),
		).toBeTruthy();

		await fireEvent.click(screen.getByTestId("reboot-anyway"));
		await waitFor(() => expect(rebootRpc).toHaveBeenCalledTimes(2));
		expect(rebootRpc).toHaveBeenLastCalledWith({ confirmUnknown: true });
		await waitFor(() => expect(markRebooting).toHaveBeenCalledOnce());
		expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull();
	});

	it("does not ask again when the confirmed reboot is refused too", async () => {
		rebootRpc.mockResolvedValue(UNKNOWN);
		render(PowerDialog, { props: { open: true } });

		await confirmReboot();
		await fireEvent.click(await screen.findByTestId("reboot-anyway"));
		await waitFor(() => expect(rebootRpc).toHaveBeenCalledTimes(2));
		await waitFor(() =>
			expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull(),
		);
	});

	it.each(["streaming", "update_in_progress"])(
		"offers no override when the reboot is refused with %s",
		async (error) => {
			rebootRpc.mockResolvedValue({ success: false, error });
			render(PowerDialog, { props: { open: true } });

			await confirmReboot();
			await waitFor(() => expect(rebootRpc).toHaveBeenCalledOnce());
			expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull();
			expect(markRebooting).not.toHaveBeenCalled();
		},
	);

	it("reboots a healthy box without input, as before", async () => {
		rebootRpc.mockResolvedValue({ success: true });
		render(PowerDialog, { props: { open: true } });

		await confirmReboot();
		await waitFor(() => expect(markRebooting).toHaveBeenCalledOnce());
		expect(rebootRpc).toHaveBeenCalledWith();
		expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull();
	});

	it("drops the ask when the dialog closes", async () => {
		rebootRpc.mockResolvedValue(UNKNOWN);
		const view = render(PowerDialog, { props: { open: true } });
		await confirmReboot();
		await screen.findByTestId("reboot-unknown-ask");

		await view.rerender({ open: false });
		await view.rerender({ open: true });
		expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull();
	});

	it("ignores a refusal that arrives after the dialog was closed and reopened", async () => {
		let refuse: (value: typeof UNKNOWN) => void = () => {};
		rebootRpc.mockReturnValueOnce(
			new Promise<typeof UNKNOWN>((resolve) => {
				refuse = resolve;
			}),
		);
		const view = render(PowerDialog, { props: { open: true } });
		await confirmReboot();
		await waitFor(() => expect(rebootRpc).toHaveBeenCalledOnce());

		await view.rerender({ open: false });
		await view.rerender({ open: true });
		refuse(UNKNOWN);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await view.rerender({ open: true });

		expect(screen.queryByTestId("reboot-unknown-ask")).toBeNull();
		expect(screen.queryByTestId("reboot-anyway")).toBeNull();
		expect(rebootRpc).toHaveBeenCalledOnce();
	});
});
