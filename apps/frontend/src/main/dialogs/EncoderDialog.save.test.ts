// @vitest-environment jsdom
/**
 * EncoderDialog — the complete request each Save sends.
 *
 * A Save writes exactly the settings the operator changed in this session and
 * nothing else: an untouched Save sends an empty request, and each control sends
 * only its own key. Every case deep-equals the WHOLE request LiveView builds from
 * the dialog's draft (the same mapper, with a pipeline that allows overrides), so
 * an extra key anywhere fails the case.
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	CapabilitiesMessage,
	CaptureStreamSource,
	Pipeline,
	SourcesMessage,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { flushSync } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { updateMaxBitrate } from "$lib/components/streaming/StreamingUtils";
import { buildEncoderSetConfig } from "$lib/streaming/encoderConfig";
import { pipelinesFromSources } from "$lib/streaming/sources-view-model";
import {
	reactiveConfig,
	reactiveSources,
} from "../../tests/fixtures/reactive-subscriptions.svelte";
import { installBackGesture } from "../../tests/helpers/back-gesture";
import type { EncoderConfig } from "./EncoderDialog.svelte";
import EncoderDialog from "./EncoderDialog.svelte";

const live = vi.hoisted(() => ({ streaming: false }));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { reactiveConfig, reactiveSources } = await import(
		"../../tests/fixtures/reactive-subscriptions.svelte"
	);
	return {
		getPipelines: () => ({ hardware: "rk3588", pipelines: {} }),
		getCapabilities: () => ({
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: "2160p",
			},
			encoder: {
				codecs: ["H264", "H265"],
				default_codec: "h265",
				bitrate_range: { min: 500, max: 20000, unit: "kbps" },
			},
			sources: [],
		}),
		getDevices: () => undefined,
		getIsStreaming: () => live.streaming,
		getConfig: () => reactiveConfig.value,
		getSources: () => reactiveSources.value,
	};
});

// Only the write to the device is replaced, the steps are the real ones.
vi.mock("$lib/components/streaming/StreamingUtils", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("$lib/components/streaming/StreamingUtils")
	>()),
	updateMaxBitrate: vi.fn(),
}));
vi.mock("$lib/helpers/SystemHelper", () => ({ updateBitrate: vi.fn() }));

vi.mock("$lib/rpc", () => ({
	rpc: {
		system: {
			mintPreviewToken: vi.fn(async () => ({ token: "tok-1", ttlMs: 30000 })),
		},
	},
}));

const CAMERA: CaptureStreamSource = {
	id: "cam-h265",
	origin: "capture",
	pipelineId: "libuvch265",
	kind: "uvc_h265",
	displayName: "H.265 Cam",
	devicePath: "/dev/video2",
	modes: [
		{ width: 1920, height: 1080, framerates: [30], media_type: "video/x-h265" },
		{ width: 1280, height: 720, framerates: [30], media_type: "video/x-h265" },
	],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

// The pipeline LiveView hands the mapper for this camera: overrides allowed, so a
// resolution or framerate key can only be missing because nothing changed.
const PIPELINE: Pipeline = {
	name: "UVC H.265",
	description: "fixture",
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
};

// LiveView's draft before any save: every field undefined.
const FIRST_OPEN_DRAFT: EncoderConfig = {
	source: undefined,
	resolution: undefined,
	framerate: undefined,
	bitrate: undefined,
	bitrateOverlay: undefined,
};

// The mocked capabilities from an engine that honors `video_passthrough: on`.
const CAMERA_STREAM_CAPS = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["H264", "H265"],
		default_codec: "h265",
		bitrate_range: { min: 500, max: 20000, unit: "kbps" },
	},
	sources: [],
	features: ["video-passthrough", "video-passthrough-on"],
} as unknown as CapabilitiesMessage;

const SAVED = {
	source: "cam-h265",
	pipeline: "libuvch265",
	resolution: "1080p",
	framerate: 30,
	max_br: 6000,
	bitrate_overlay: false,
};

function q(testid: string): HTMLElement {
	const el = document.body.querySelector<HTMLElement>(
		`[data-testid="${testid}"]`,
	);
	if (!el) throw new Error(`${testid} not rendered`);
	return el;
}

function saveButton(): HTMLButtonElement {
	const button = [...document.body.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === m["dialogs.save"](),
	);
	if (!button) throw new Error("save button not rendered");
	return button;
}

function mount(props: Record<string, unknown> = {}) {
	const onSave = vi.fn();
	render(EncoderDialog, {
		props: { open: true, config: { ...FIRST_OPEN_DRAFT }, onSave, ...props },
	});
	flushSync();
	return onSave;
}

async function saveRequest(onSave: ReturnType<typeof vi.fn>) {
	await fireEvent.click(saveButton());
	expect(onSave).toHaveBeenCalledTimes(1);
	return buildEncoderSetConfig(
		onSave.mock.calls[0][0] as EncoderConfig,
		PIPELINE,
	);
}

beforeAll(() => {
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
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
	reactiveConfig.reset();
	reactiveSources.reset();
	reactiveSources.value = {
		hardware: "rk3588",
		sources: [CAMERA],
	} as SourcesMessage;
	reactiveConfig.value = { ...SAVED } as never;
	vi.mocked(updateMaxBitrate).mockClear();
	vi.stubGlobal(
		"VideoDecoder",
		class {
			state = "configured";
			configure(): void {}
			decode(): void {}
			close(): void {}
		},
	);
});

afterEach(() => {
	live.streaming = false;
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

vi.setConfig({ testTimeout: 15000 });

describe("EncoderDialog — Save sends exactly what the operator changed", () => {
	it("an untouched Save sends an empty request", async () => {
		const onSave = mount();
		expect(await saveRequest(onSave)).toEqual({});
		expect(updateMaxBitrate).not.toHaveBeenCalled();
	});

	it("flipping only the adaptive switch sends only the balancer", async () => {
		const onSave = mount();
		await fireEvent.click(q("encoder-adaptive"));
		expect(await saveRequest(onSave)).toEqual({ balancer: "fixed" });
	});

	it("switching adaptive bitrate on from fixed saves the aimd default", async () => {
		reactiveConfig.value = { ...SAVED, balancer: "fixed" } as never;
		const onSave = mount();
		await fireEvent.click(q("encoder-adaptive"));
		expect(await saveRequest(onSave)).toEqual({ balancer: "aimd" });
	});

	it("turning on the format switch and picking H.264 sends only the codec", async () => {
		const onSave = mount();
		await fireEvent.click(q("encoder-format-manual"));
		await fireEvent.click(q("encoder-format-h264"));
		expect(await saveRequest(onSave)).toEqual({ video_codec: "h264" });
	});

	it("turning on the camera's own stream sends only video_passthrough on", async () => {
		reactiveConfig.value = { ...SAVED, balancer: "fixed" } as never;
		const onSave = mount({ capabilities: CAMERA_STREAM_CAPS });
		await fireEvent.click(q("encoder-camera-stream"));
		expect(await saveRequest(onSave)).toEqual({ video_passthrough: "on" });
	});

	it("turning a saved on off sends only video_passthrough auto", async () => {
		reactiveConfig.value = {
			...SAVED,
			balancer: "fixed",
			video_passthrough: "on",
		} as never;
		const onSave = mount({ capabilities: CAMERA_STREAM_CAPS });
		await fireEvent.click(q("encoder-camera-stream"));
		expect(await saveRequest(onSave)).toEqual({ video_passthrough: "auto" });
	});

	it("the legacy reset saves on its own, and a Save after it sends an empty request", async () => {
		reactiveConfig.value = { ...SAVED, video_passthrough: "force" } as never;
		const onResetPassthrough = vi.fn(async () => true);
		const onSave = mount({ onResetPassthrough });

		await fireEvent.click(q("encoder-legacy-passthrough-reset"));
		await Promise.resolve();
		flushSync();
		expect(onResetPassthrough).toHaveBeenCalledTimes(1);

		expect(await saveRequest(onSave)).toEqual({});
	});

	it("changing only the resolution sends only the resolution", async () => {
		const onSave = mount();
		const trigger = document.body.querySelector(
			"#encoder-resolution",
		) as HTMLElement;
		expect(trigger.textContent).toContain("1080p");

		await fireEvent.keyDown(trigger, { key: "ArrowDown" });
		const option = await screen.findByRole("option", { name: /720p/ });
		await fireEvent.pointerUp(option);
		await fireEvent.click(option);
		flushSync();
		expect(trigger.textContent).toContain("720p");

		expect(await saveRequest(onSave)).toEqual({ resolution: "720p" });
	});

	it("changing only the bitrate sends only the bitrate and applies it live", async () => {
		const onSave = mount();
		const input = document.body.querySelector(
			"#encoder-bitrate",
		) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: "7000" } });
		expect(await saveRequest(onSave)).toEqual({ max_br: 7000 });
		expect(updateMaxBitrate).toHaveBeenCalledTimes(1);
	});

	it("turning only the bitrate overlay on sends only the overlay", async () => {
		const onSave = mount();
		const overlay = document.body.querySelector(
			'[aria-label="' + m["settings.enableBitrateOverlay"]() + '"]',
		) as HTMLElement;
		await fireEvent.click(overlay);
		expect(await saveRequest(onSave)).toEqual({ bitrate_overlay: true });
	});
});

describe("EncoderDialog — a bitrate typed digit by digit", () => {
	const field = () =>
		document.body.querySelector("#encoder-bitrate") as HTMLInputElement;
	const thumb = () =>
		q("encoder-bitrate-control").querySelector(
			'[role="slider"]',
		) as HTMLElement;

	/** Types over the selected number: each digit goes behind what the field shows by then. */
	async function type(digits: string) {
		let shown = "";
		for (const digit of digits) {
			await fireEvent.input(field(), { target: { value: shown + digit } });
			shown = field().value;
		}
	}

	// 610 and 1240, on the way to 6100 and 12400, and 3333 lie between two steps of
	// the slider.
	it.each([8000, 3000, 650, 6100, 12400, 3333])(
		"saves %i as typed",
		async (kbps) => {
			const onSave = mount();
			await type(String(kbps));
			expect(field().value).toBe(String(kbps));
			expect(
				document.body.querySelector('[data-testid="bitrate-clamped"]'),
			).toBeNull();
			await fireEvent.change(field());
			expect(field().value).toBe(String(kbps));
			expect(await saveRequest(onSave)).toEqual({ max_br: kbps });
			expect(updateMaxBitrate).toHaveBeenCalledWith(kbps, false);
		},
	);

	it("leaves a saved number between two slider steps alone", async () => {
		reactiveConfig.value = { ...SAVED, max_br: 3333 } as never;
		const onSave = mount();
		expect(field().value).toBe("3333");
		expect(thumb().getAttribute("aria-valuenow")).toBe("3350");
		expect(await saveRequest(onSave)).toEqual({});
	});

	it("moves the slider on from the step nearest to a typed number", async () => {
		const onSave = mount();
		await type("3333");
		await fireEvent.change(field());
		expect(thumb().getAttribute("aria-valuenow")).toBe("3350");
		await fireEvent.keyDown(thumb(), { key: "ArrowRight" });
		expect(field().value).toBe("3400");
		expect(await saveRequest(onSave)).toEqual({ max_br: 3400 });
	});

	it("lifts a number below the board's range when the field is left, and says so", async () => {
		const onSave = mount();
		await type("8");
		expect(field().value).toBe("8");
		await fireEvent.change(field());
		expect(field().value).toBe("500");
		expect(q("bitrate-clamped")).toBeTruthy();
		expect(await saveRequest(onSave)).toEqual({ max_br: 500 });
	});

	it("lifts it on Save when the field was never left", async () => {
		const onSave = mount();
		await type("80");
		expect(await saveRequest(onSave)).toEqual({ max_br: 500 });
	});

	it("shows the number that counts again after the field was left empty or too high", async () => {
		reactiveConfig.value = { ...SAVED, max_br: 20000 } as never;
		const onSave = mount();
		await fireEvent.input(field(), { target: { value: "" } });
		await fireEvent.change(field());
		expect(field().value).toBe("20000");
		await fireEvent.input(field(), { target: { value: "200000" } });
		await fireEvent.change(field());
		expect(field().value).toBe("20000");
		expect(await saveRequest(onSave)).toEqual({});
	});
});

// An HDMI receiver locked to 1080p59.94, as an RK3588 HDMI-RX input reports it.
const HDMI_RX: CaptureStreamSource = {
	id: "/dev/video0",
	origin: "capture",
	pipelineId: "hdmi",
	kind: "hdmi",
	displayName: "HDMI input",
	devicePath: "/dev/video0",
	modes: [{ width: 1920, height: 1080, framerates: [59.94] }],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

const HDMI_SAVED = {
	source: "/dev/video0",
	pipeline: "hdmi",
	max_br: 12000,
	bitrate_overlay: true,
	balancer: "fixed",
};

/** The request LiveView sends, gated on the pipeline it derives from sources. */
async function liveViewRequest(onSave: ReturnType<typeof vi.fn>) {
	await fireEvent.click(saveButton());
	expect(onSave).toHaveBeenCalledTimes(1);
	const pipeline = pipelinesFromSources(reactiveSources.value)?.["hdmi"];
	return buildEncoderSetConfig(
		onSave.mock.calls[0][0] as EncoderConfig,
		pipeline,
	);
}

describe("EncoderDialog — an axis with nothing stored is written on Save", () => {
	beforeEach(() => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [HDMI_RX],
		} as SourcesMessage;
	});

	it("saves the resolution the dialog shows when config has none", async () => {
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		const onSave = mount();
		const trigger = document.body.querySelector(
			"#encoder-resolution",
		) as HTMLElement;
		expect(trigger.textContent).toContain("1080p");

		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: {
				source: "/dev/video0",
				resolution: null,
				framerate: 59.94,
			},
		});
	});

	it("saves both axes the dialog shows when config has neither", async () => {
		reactiveConfig.value = { ...HDMI_SAVED } as never;
		const onSave = mount();
		const shownRate =
			document.body.querySelector("#encoder-framerate")?.textContent;
		const request = await liveViewRequest(onSave);
		expect(request).toEqual({
			resolution: "1080p",
			framerate: expect.any(Number),
			unset_only: ["resolution", "framerate"],
			encode_seen: { source: "/dev/video0", resolution: null, framerate: null },
		});
		expect(shownRate).toContain(String(request.framerate));
	});

	it("still sends nothing once both axes are stored", async () => {
		reactiveConfig.value = {
			...HDMI_SAVED,
			resolution: "1080p",
			framerate: 59.94,
		} as never;
		const onSave = mount();
		expect(await liveViewRequest(onSave)).toEqual({});
	});

	it("never writes a resolution for a source that cannot take one", async () => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [
				{
					...HDMI_RX,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
				},
			],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED } as never;
		const onSave = mount();
		expect(await liveViewRequest(onSave)).toEqual({});
	});

	it("badges the unsaved resolution while live, and saves it for the next start", async () => {
		live.streaming = true;
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		const onSave = mount();
		expect(
			document.body.querySelector(
				'[data-testid="resolution-applies-next-start"]',
			),
		).not.toBeNull();
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: {
				source: "/dev/video0",
				resolution: null,
				framerate: 59.94,
			},
		});
	});

	it("shows no badge while live for a source that cannot take an override", async () => {
		live.streaming = true;
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [
				{
					...HDMI_RX,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
				},
			],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED } as never;
		const onSave = mount();
		for (const testid of [
			"resolution-applies-next-start",
			"framerate-applies-next-start",
			"encoder-apply-choice",
		]) {
			expect(
				document.body.querySelector(`[data-testid="${testid}"]`),
			).toBeNull();
		}
		expect(await liveViewRequest(onSave)).toEqual({});
	});

	it("keeps writing the resolution after a refused save left it on the draft", async () => {
		// LiveView keeps the draft of a save the device refused; the device still
		// stores no resolution, so the next untouched Save must try again.
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		const onSave = mount({
			config: { ...FIRST_OPEN_DRAFT, resolution: "1080p" },
		});
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: {
				source: "/dev/video0",
				resolution: null,
				framerate: 59.94,
			},
		});
	});

	it("does not overwrite a resolution another session stores while open", async () => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [
				{
					...HDMI_RX,
					modes: [
						{ width: 1920, height: 1080, framerates: [59.94] },
						{ width: 1280, height: 720, framerates: [59.94] },
					],
				},
			],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		const onSave = mount();
		reactiveConfig.value = {
			...HDMI_SAVED,
			framerate: 59.94,
			resolution: "720p",
		} as never;
		flushSync();
		expect(await liveViewRequest(onSave)).toEqual({});
	});

	it("writes the resolution after a source switch to a device with none stored", async () => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [CAMERA, HDMI_RX],
		} as SourcesMessage;
		reactiveConfig.value = { ...SAVED } as never;
		const onSave = mount();
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		flushSync();
		expect(q("encoder-source-changed-note")).not.toBeNull();
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: {
				source: "/dev/video0",
				resolution: null,
				framerate: 59.94,
			},
		});
	});

	it("offers no apply-now choice for a fill-in alone and saves it for the next start", async () => {
		live.streaming = true;
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		const onSave = mount();
		expect(
			document.body.querySelector('[data-testid="encoder-apply-choice"]'),
		).toBeNull();
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: {
				source: "/dev/video0",
				resolution: null,
				framerate: 59.94,
			},
		});
	});

	async function pickResolution(label: RegExp) {
		const trigger = document.body.querySelector(
			"#encoder-resolution",
		) as HTMLElement;
		await fireEvent.keyDown(trigger, { key: "ArrowDown" });
		const option = await screen.findByRole("option", { name: label });
		await fireEvent.pointerUp(option);
		await fireEvent.click(option);
		flushSync();
	}

	it("sends apply now only when chosen, and a Cancel drops the choice", async () => {
		live.streaming = true;
		reactiveConfig.value = {
			...HDMI_SAVED,
			resolution: "1080p",
			framerate: 59.94,
		} as never;
		const onSave = vi.fn();
		const view = render(EncoderDialog, {
			props: { open: true, config: { ...FIRST_OPEN_DRAFT }, onSave },
		});
		flushSync();
		await pickResolution(/720p/);
		await fireEvent.click(q("encoder-apply-now"));
		await view.rerender({ open: false });
		flushSync();
		await view.rerender({ open: true });
		flushSync();
		await pickResolution(/720p/);
		expect((q("encoder-apply-next-start") as HTMLInputElement).checked).toBe(
			true,
		);
		await fireEvent.click(q("encoder-apply-now"));
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "720p",
			apply_now: true,
		});
	});

	it("leaves a fill-in for a later save when the operator applies an edit now", async () => {
		live.streaming = true;
		reactiveConfig.value = { ...HDMI_SAVED, resolution: "1080p" } as never;
		const onSave = mount();
		await pickResolution(/720p/);
		await fireEvent.click(q("encoder-apply-now"));
		expect(await liveViewRequest(onSave)).toEqual({
			resolution: "720p",
			apply_now: true,
		});
	});

	it("shows no badge or timing choice while live before sources arrive", () => {
		live.streaming = true;
		reactiveSources.value = { hardware: "rk3588", sources: [] } as never;
		reactiveConfig.value = { ...HDMI_SAVED, framerate: 59.94 } as never;
		mount();
		expect(
			document.body.querySelector(
				'[data-testid="resolution-applies-next-start"]',
			),
		).toBeNull();
		expect(
			document.body.querySelector('[data-testid="encoder-apply-choice"]'),
		).toBeNull();
	});

	it("writes nothing for an unplugged camera with neither axis stored", async () => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [{ ...HDMI_RX, modes: [], available: false, lost: true }],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED } as never;
		const onSave = mount();
		expect(await liveViewRequest(onSave)).toEqual({});
	});

	// Another model came up on the chosen camera's device node: its row has the
	// saved id, but the sizes in it are not the chosen camera's.
	const ON_THE_NODE = {
		...CAMERA,
		stableId: "usb:0001:0003:Example",
	} satisfies CaptureStreamSource;
	const CHOSEN_CAMERA = {
		...SAVED,
		resolution: undefined,
		framerate: undefined,
		source_stable_id: "usb:0001:0002:Example",
	};
	const bitrateSave = async (row: CaptureStreamSource) => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [row],
		} as SourcesMessage;
		reactiveConfig.value = { ...CHOSEN_CAMERA } as never;
		const onSave = mount();
		const input = document.body.querySelector(
			"#encoder-bitrate",
		) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: "7000" } });
		return saveRequest(onSave);
	};

	it("fills nothing in from another camera on the chosen camera's node", async () => {
		expect(await bitrateSave(ON_THE_NODE)).toEqual({ max_br: 7000 });
	});

	it("fills both axes in from the chosen camera itself", async () => {
		expect(
			await bitrateSave({
				...ON_THE_NODE,
				stableId: CHOSEN_CAMERA.source_stable_id,
			}),
		).toEqual({
			max_br: 7000,
			resolution: "1080p",
			framerate: 30,
			unset_only: ["resolution", "framerate"],
			encode_seen: {
				source_stable_id: CHOSEN_CAMERA.source_stable_id,
				source: "cam-h265",
				resolution: null,
				framerate: null,
			},
		});
	});
});

// A camera whose menu pairs 1080p only with 30 fps and 720p only with 60 fps.
const MENU_CAMERA: CaptureStreamSource = {
	...CAMERA,
	modes: [
		{ width: 1920, height: 1080, framerates: [30], media_type: "video/x-h265" },
		{ width: 1280, height: 720, framerates: [60], media_type: "video/x-h265" },
	],
};

describe("EncoderDialog — a missing axis is written only with the companion the device keeps", () => {
	beforeEach(() => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [MENU_CAMERA],
		} as SourcesMessage;
	});

	const STORED_1080 = {
		source: "cam-h265",
		pipeline: "libuvch265",
		resolution: "1080p",
		max_br: 6000,
		bitrate_overlay: false,
	};

	it("writes the missing framerate that pairs with the stored resolution", async () => {
		reactiveConfig.value = { ...STORED_1080 } as never;
		const onSave = mount();
		expect(await saveRequest(onSave)).toEqual({
			framerate: 30,
			unset_only: ["framerate"],
			encode_seen: { source: "cam-h265", resolution: "1080p", framerate: null },
		});
	});

	it("keeps the fallback out when another session stores a different resolution", async () => {
		reactiveConfig.value = { ...STORED_1080 } as never;
		const onSave = mount();
		reactiveConfig.value = { ...STORED_1080, resolution: "720p" } as never;
		flushSync();
		await fireEvent.click(q("encoder-adaptive"));
		expect(await saveRequest(onSave)).toEqual({ balancer: "fixed" });
	});

	it("keeps the fallback out when the draft shows a refused resolution", async () => {
		reactiveConfig.value = { ...STORED_1080 } as never;
		const onSave = mount({
			config: { ...FIRST_OPEN_DRAFT, resolution: "720p", framerate: 60 },
		});
		await fireEvent.click(q("encoder-adaptive"));
		expect(await saveRequest(onSave)).toEqual({ balancer: "fixed" });
	});

	// A camera with an H.264 and an MJPEG ladder, H.264 selected.
	function dualFormat(
		h264: CaptureStreamSource["modes"],
		mjpeg: CaptureStreamSource["modes"],
	): CaptureStreamSource {
		return {
			...CAMERA,
			id: "cam-dual",
			pipelineId: "libuvch264",
			kind: "uvc_h264",
			modes: [...h264, ...mjpeg],
			inputModes: [
				{
					inputMode: "uvc_h264",
					mediaType: "video/x-h264",
					pipelineId: "libuvch264",
					modes: [...h264],
				},
				{
					inputMode: "mjpeg",
					mediaType: "image/jpeg",
					pipelineId: "usb_mjpeg",
					modes: [...mjpeg],
				},
			],
			selectedInputMode: "uvc_h264",
		};
	}

	async function balancerOnlySave(source: CaptureStreamSource) {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [source],
		} as SourcesMessage;
		reactiveConfig.value = {
			source: source.id,
			pipeline: source.pipelineId,
			max_br: 6000,
			bitrate_overlay: false,
		} as never;
		const onSave = mount();
		await fireEvent.click(q("encoder-adaptive"));
		return saveRequest(onSave);
	}

	it("keeps a fallback pair out that the save path would refuse", async () => {
		// H.264 delivers 1080p only at 60 fps. The save path checks the exact H.264
		// pair, so a fallback of 1080p30 would take the balancer edit down with it;
		// 1080p alone is delivered and stays.
		const request = await balancerOnlySave(
			dualFormat(
				[
					{
						width: 1920,
						height: 1080,
						framerates: [60],
						media_type: "video/x-h264",
					},
				],
				[
					{
						width: 1280,
						height: 720,
						framerates: [30],
						media_type: "image/jpeg",
					},
				],
			),
		);
		expect(request).toEqual({
			balancer: "fixed",
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: { source: "cam-dual", resolution: null, framerate: null },
		});
	});

	it("checks a fallback against the selected format's ladder, not every format", async () => {
		// MJPEG offers 1080p30; H.264, the selected format, does not.
		const request = await balancerOnlySave(
			dualFormat(
				[
					{
						width: 1920,
						height: 1080,
						framerates: [60],
						media_type: "video/x-h264",
					},
				],
				[
					{
						width: 1920,
						height: 1080,
						framerates: [30],
						media_type: "image/jpeg",
					},
				],
			),
		);
		expect(request).toEqual({
			balancer: "fixed",
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: { source: "cam-dual", resolution: null, framerate: null },
		});
	});

	it("writes no fallback rate a single-mode camera does not enumerate", async () => {
		// One reported mode is a ceiling only for an HDMI receiver; a camera
		// negotiates what it enumerates, so 30 fps is not written for a 60-only one.
		const request = await balancerOnlySave({
			...CAMERA,
			modes: [
				{
					width: 1920,
					height: 1080,
					framerates: [60],
					media_type: "video/x-h265",
				},
			],
		});
		expect(request).toEqual({
			balancer: "fixed",
			resolution: "1080p",
			unset_only: ["resolution"],
			encode_seen: { source: "cam-h265", resolution: null, framerate: null },
		});
	});

	it("keeps the fallback out for a receiver that reports no ladder yet", async () => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [{ ...HDMI_RX, modes: [] }],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED, balancer: "adaptive" } as never;
		const onSave = mount();
		await fireEvent.click(q("encoder-adaptive"));
		expect(await liveViewRequest(onSave)).toEqual({ balancer: "fixed" });
	});

	it("closes an open resolution list on Back without closing the sheet or losing the draft", async () => {
		const gesture = installBackGesture();
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [HDMI_RX],
		} as SourcesMessage;
		reactiveConfig.value = { ...HDMI_SAVED, max_br: 6000 } as never;
		mount();

		const bitrate = document.body.querySelector(
			"#encoder-bitrate",
		) as HTMLInputElement;
		await fireEvent.input(bitrate, { target: { value: "4000" } });
		expect(bitrate.value).toBe("4000");

		const trigger = document.body.querySelector(
			"#encoder-resolution",
		) as HTMLElement;
		await fireEvent.keyDown(trigger, { key: "ArrowDown" });
		await screen.findByRole("listbox");

		expect(gesture.back()).toBe("closed");
		await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
		expect(screen.getByRole("dialog")).toBeDefined();
		expect(
			(document.body.querySelector("#encoder-bitrate") as HTMLInputElement)
				.value,
		).toBe("4000");

		expect(gesture.back()).toBe("closed");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(gesture.back()).toBe("left");
	});
});
