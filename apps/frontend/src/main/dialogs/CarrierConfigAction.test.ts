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
