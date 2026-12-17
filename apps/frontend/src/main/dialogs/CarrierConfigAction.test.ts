import { fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { modemBoundMs } from "$lib/modem/async-surface";
import CarrierConfigAction from "./CarrierConfigAction.svelte";

const modemRpc = vi.hoisted(() => ({
	getCarrierConfigOptions: vi.fn(),
	getCarrierConfigStatus: vi.fn(),
	cancelCarrierConfig: vi.fn(),
}));

vi.mock("$lib/rpc", () => ({ rpc: { modems: modemRpc } }));

afterEach(() => {
	vi.useRealTimers();
});

it("releases Restore at its request bound while still following device status", async () => {
	vi.useFakeTimers();
	const stableKey = "test-modem";
	const operationId = "a358a251-8797-4731-9af0-494aa66b382b";
	modemRpc.getCarrierConfigOptions.mockResolvedValue({ status: "unsupported" });
	modemRpc.getCarrierConfigStatus.mockResolvedValue({
		status: "switching",
		operationId,
	});
	modemRpc.cancelCarrierConfig.mockReturnValue(new Promise(() => {}));
	render(CarrierConfigAction, { props: { device: "0", stableKey } });
	await vi.advanceTimersByTimeAsync(0);

	const restore = screen.getByRole<HTMLButtonElement>("button", {
		name: /restore/i,
	});
	await fireEvent.click(restore);
	expect(modemRpc.cancelCarrierConfig).toHaveBeenCalledWith({
		stableKey,
		operationId,
	});
	await vi.advanceTimersByTimeAsync(modemBoundMs("cancelCarrierConfig") - 1);
	expect(restore.disabled).toBe(true);
	await vi.advanceTimersByTimeAsync(1);
	expect(restore.disabled).toBe(false);
	expect(modemRpc.getCarrierConfigStatus.mock.calls.length).toBeGreaterThan(1);
});

it("reports an options timeout and retries the read on request", async () => {
	vi.useFakeTimers();
	modemRpc.getCarrierConfigStatus.mockResolvedValue({ status: "idle" });
	modemRpc.getCarrierConfigOptions
		.mockReturnValueOnce(new Promise(() => {}))
		.mockResolvedValueOnce({
			status: "available",
			options: [{ id: "current", name: "GCF", revision: "08E0000D" }],
			activeId: "current",
		});
	render(CarrierConfigAction, {
		props: { device: "0", stableKey: "test-modem" },
	});
	await vi.advanceTimersByTimeAsync(modemBoundMs("getCarrierConfigOptions"));
	expect(screen.getByRole("status").textContent).toMatch(/answer in time/i);
	await fireEvent.click(screen.getByRole("button", { name: /retry/i }));
	await vi.advanceTimersByTimeAsync(0);
	expect(
		screen.getByRole("combobox", { name: /change carrier configuration/i }),
	).toBeTruthy();
});

it("explains why an unverified physical identity prevents switching", async () => {
	modemRpc.getCarrierConfigStatus.mockResolvedValue({ status: "idle" });
	modemRpc.getCarrierConfigOptions.mockResolvedValue({
		status: "identity_unavailable",
	});
	render(CarrierConfigAction, {
		props: { device: "0", stableKey: "test-modem" },
	});
	expect((await screen.findByRole("status")).textContent).toMatch(
		/unique modem identity could not be verified/i,
	);
	expect(screen.queryByRole("combobox")).toBeNull();
});

it("shows the saved remap as soon as the rebooted modem registers while the dialog is open", async () => {
	vi.useFakeTimers();
	modemRpc.getCarrierConfigOptions.mockResolvedValue({ status: "unsupported" });
	modemRpc.getCarrierConfigStatus
		.mockClear()
		.mockResolvedValueOnce({ status: "checking_remap" })
		.mockResolvedValueOnce({ status: "checking_remap" })
		.mockResolvedValue({ status: "switched_back", name: "GCF" });
	render(CarrierConfigAction, {
		props: { device: "0", stableKey: "test-modem" },
	});
	await vi.advanceTimersByTimeAsync(10_000);
	expect(screen.getByRole("status").textContent).toMatch(
		/switched it back to GCF/i,
	);
	expect(modemRpc.getCarrierConfigStatus).toHaveBeenCalledTimes(3);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(modemRpc.getCarrierConfigStatus).toHaveBeenCalledTimes(3);
});
