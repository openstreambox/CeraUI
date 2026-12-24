// @vitest-environment jsdom
/**
 * The chosen USB camera was unplugged and another model took its device node:
 * the kernel hands out the lowest free number. The backend refuses to start that
 * one in place of the chosen camera, so the list must not call it selected, and
 * a tap on it has to select it.
 */
import type {
	CaptureStreamSource,
	SourcesMessage,
	StreamSource,
} from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/helpers/NetworkHelper", () => ({
	generateDeviceAccessQr: vi.fn(async () => ""),
}));
vi.mock("svelte-sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
const setConfig = vi.hoisted(() =>
	vi.fn(async () => ({ success: true, applied: {} }) as unknown),
);
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig } },
	rpcClient: {},
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getAudioLevel: () => undefined,
	getConfig: () => undefined,
}));

import { destroyFieldSyncState } from "$lib/rpc/field-sync-state.svelte";
import SourceSection from "./SourceSection.svelte";

const NODE = "/dev/video1";
const FIRST = "usb:1111:0001:first";
const SECOND = "usb:2222:0002:second";

function camera(stableId: string | undefined): CaptureStreamSource {
	return {
		origin: "capture",
		id: NODE,
		pipelineId: "usb_mjpeg",
		kind: "mjpeg",
		displayName: "Second camera",
		devicePath: NODE,
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "selectable",
		available: true,
		...(stableId !== undefined && { stableId }),
	};
}

function mount(list: StreamSource[], config: Record<string, unknown>) {
	const sources: SourcesMessage = { hardware: "rk3588", sources: list };
	const { container } = render(SourceSection, { props: { sources, config } });
	const find = <T extends Element>(id: string) =>
		container.querySelector<T>(`[data-testid="${id}"]`);
	return {
		row: find(`source-row-${NODE}`),
		chip: find(`source-selected-${NODE}`),
		button: find<HTMLButtonElement>(`source-select-${NODE}`),
		settings: find("active-config-value"),
	};
}

afterEach(() => {
	setConfig.mockClear();
	destroyFieldSyncState();
});

describe("another camera on the chosen camera's device node", () => {
	it("is not shown as selected", () => {
		const { row, chip } = mount([camera(SECOND)], {
			source: NODE,
			source_stable_id: FIRST,
		});
		expect(row?.getAttribute("data-selected")).toBe("false");
		expect(chip).toBeNull();
	});

	it("is not named in the saved settings above the list", () => {
		const { settings } = mount([camera(SECOND)], {
			source: NODE,
			source_stable_id: FIRST,
			resolution: "1080p",
			framerate: 30,
		});
		expect(settings?.textContent).toContain("1080p");
		expect(settings?.textContent).not.toContain("Second camera");
	});

	it("is selected by a tap", async () => {
		const { button } = mount([camera(SECOND)], {
			source: NODE,
			source_stable_id: FIRST,
		});
		if (button) await fireEvent.click(button);
		expect(setConfig).toHaveBeenCalledWith(
			expect.objectContaining({ source: NODE }),
		);
	});
});

describe("the chosen camera itself", () => {
	it.each([
		["with its own identity", SECOND, SECOND],
		["without a saved identity", SECOND, undefined],
		["without an identity of its own", undefined, SECOND],
	])("stays selected %s, and a tap does nothing", async (_, live, saved) => {
		const { row, chip, button } = mount([camera(live)], {
			source: NODE,
			...(saved !== undefined && { source_stable_id: saved }),
		});
		expect(row?.getAttribute("data-selected")).toBe("true");
		expect(chip).not.toBeNull();
		if (button) await fireEvent.click(button);
		expect(setConfig).not.toHaveBeenCalled();
	});
});
