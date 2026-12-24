// @vitest-environment jsdom
/**
 * Sound settings with a second page open. What this page saves is its working
 * copy only until the device has answered: from then on the dialog shows, and
 * Start sends, what the device has now, whoever saved it. Both sides are real:
 * the backend's entrypoint and a whole LiveView with its own client and stores.
 */
import {
	cleanup,
	configure,
	fireEvent,
	render,
	waitFor,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { toast } from "svelte-sonner";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { rpc, rpcClient } from "$lib/rpc/client";
import {
	getConfig,
	getConnectionState,
	getIsStreaming,
	getSources,
	initSubscriptions,
} from "$lib/rpc/subscriptions.svelte";

import LiveView from "../../main/LiveView.svelte";
import { installJsdomShims } from "../fixtures/real-cockpit-harness";
import {
	operator,
	PASSWORD,
	SERVE_MS,
	type ServedDevice,
	serveDevice,
	servedUrl,
} from "./served-device";

vi.mock("svelte-sonner", () => ({
	toast: {
		error: vi.fn(),
		success: vi.fn(),
		info: vi.fn(),
		warning: vi.fn(),
		dismiss: vi.fn(),
	},
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", async () => ({
	default: (await import("../fixtures/PreviewCanvasStub.svelte")).default,
}));

// Bounds on a busy machine: each wait ends on the device's answer, not on these.
configure({ asyncUtilTimeout: 15_000 });
vi.setConfig({ testTimeout: 60_000 });

const RealWebSocket = globalThis.WebSocket;
const BUILD = "0.0.0-test";
const MICROPHONE = "RØDE AI-Micro";
const OTHER_MICROPHONE = "Elgato Wave:3";
const CONFIG = {
	source: "usb",
	pipeline: "libuvch264",
	asrc: MICROPHONE,
	acodec: "aac",
	delay: 20,
	srtla_addr: "127.0.0.1",
	srtla_port: 5000,
	srt_streamid: "e2e",
	max_br: 6000,
};

let device: ServedDevice;
let other: Awaited<ReturnType<typeof operator>>;
let sent: Array<{ call: string; input: unknown }>;
/** What becomes of this page's next `streaming.setConfig`: held back, or lost. */
let nextSave: "hold" | "lose" | undefined;
let release: (() => void) | undefined;

const testId = (id: string) =>
	document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const named = (name: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) =>
			(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
			name,
	);
const shown = <T extends Element>(find: () => T | null | undefined) =>
	waitFor(() => {
		flushSync();
		const found = find();
		expect(found).toBeTruthy();
		return found as T;
	});
const delaySlider = () => document.querySelector("#audioDelay");
const deviceSays = async () =>
	(await other.call("streaming.getConfig")) as Record<string, unknown>;

async function openSound(): Promise<HTMLInputElement> {
	await fireEvent.click(await shown(() => testId("open-audio-dialog")));
	return (await shown(delaySlider)) as HTMLInputElement;
}

async function saveDelay(delay: number): Promise<void> {
	const slider = await openSound();
	await fireEvent.input(slider, { target: { value: String(delay) } });
	await fireEvent.click(await shown(() => named("Save")));
	await waitFor(() => expect(delaySlider()).toBeNull());
}

async function pickMicrophone(name: string): Promise<void> {
	const select = await shown(() => testId("audio-source-select"));
	select.focus();
	await fireEvent.keyDown(select, { key: "ArrowDown" });
	const option = await shown(() =>
		[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
			(entry) => entry.textContent?.trim() === name,
		),
	);
	await fireEvent.pointerMove(option, { pointerType: "mouse" });
	await fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
}

/** The sound settings this page's Start asks the device for. */
async function startedWith(): Promise<Record<string, unknown>> {
	await fireEvent.click(await shown(() => named("Start Stream")));
	const input = await waitFor(() => {
		const start = sent.find(({ call }) => call === "streaming.start");
		expect(start).toBeDefined();
		return start?.input;
	});
	const { asrc, acodec, delay } = input as Record<string, unknown>;
	return { asrc, acodec, delay };
}

beforeAll(async () => {
	installJsdomShims(vi.fn());
	device = await serveDevice(BUILD, CONFIG);
	other = await operator(device, BUILD, RealWebSocket);
	sent = [];
	vi.stubGlobal(
		"WebSocket",
		class extends RealWebSocket {
			constructor(url: string | URL) {
				super(servedUrl(device, url));
			}
			override send(data: string): void {
				const { id, path, input } = JSON.parse(data);
				const call = path?.join(".");
				if (call) sent.push({ call, input });
				const fate = call === "streaming.setConfig" ? nextSave : undefined;
				if (fate === undefined) {
					super.send(data);
					return;
				}
				nextSave = undefined;
				if (fate === "hold") {
					release = () => super.send(data);
					return;
				}
				this.dispatchEvent(
					new MessageEvent("message", {
						data: JSON.stringify({
							id,
							error: { code: "INTERNAL_ERROR", message: "not saved" },
						}),
					}),
				);
			}
		},
	);
	initSubscriptions();
	await waitFor(() => expect(getConnectionState()).toBe("connected"));
	expect(
		await rpc.auth.login({ password: PASSWORD, persistent_token: false }),
	).toMatchObject({ success: true });
	await waitFor(() => expect(getSources()?.sources.length).toBeGreaterThan(0));
}, SERVE_MS);

afterAll(async () => {
	rpcClient.disconnect();
	other?.close();
	vi.unstubAllGlobals();
	await device?.stop();
});

beforeEach(async () => {
	const { source, asrc, acodec, delay } = CONFIG;
	await other.call("streaming.setConfig", { source });
	await other.call("streaming.setConfig", { asrc, audio_pick: true });
	await other.call("streaming.setConfig", { acodec, delay });
	await waitFor(() =>
		expect(getConfig()).toMatchObject({ source, asrc, delay }),
	);
	vi.clearAllMocks();
	sent.length = 0;
	render(LiveView);
});

afterEach(async () => {
	release?.();
	release = undefined;
	nextSave = undefined;
	await other.call("streaming.stop");
	await waitFor(() => expect(getIsStreaming()).toBe(false));
	cleanup();
	document.body.innerHTML = "";
});

describe("another page saves after this one", () => {
	it("its delay is what this page's Start asks for", async () => {
		await saveDelay(50);
		await waitFor(async () => expect((await deviceSays()).delay).toBe(50));

		await other.call("streaming.setConfig", { delay: 120 });
		await waitFor(() => expect(getConfig()?.delay).toBe(120));

		expect(await startedWith()).toEqual({
			asrc: MICROPHONE,
			acodec: "aac",
			delay: 120,
		});
	});

	it("its delay is what this page's dialog opens on", async () => {
		await saveDelay(50);
		await waitFor(async () => expect((await deviceSays()).delay).toBe(50));

		await other.call("streaming.setConfig", { delay: 120 });
		await waitFor(() => expect(getConfig()?.delay).toBe(120));

		expect((await openSound()).value).toBe("120");
	});

	it("its delay is what a dialog left open here shows and leaves alone", async () => {
		await openSound();
		await other.call("streaming.setConfig", { delay: 120 });
		await waitFor(() => expect(getConfig()?.delay).toBe(120));
		await fireEvent.click(await shown(() => named("Save")));
		await waitFor(() => expect(delaySlider()).toBeNull());

		expect(await startedWith()).toMatchObject({ delay: 120 });
		expect((await deviceSays()).delay).toBe(120);
	});

	it("its microphone is what this page's Start asks for", async () => {
		await pickMicrophone(OTHER_MICROPHONE);
		await waitFor(async () =>
			expect((await deviceSays()).asrc).toBe(OTHER_MICROPHONE),
		);

		await other.call("streaming.setConfig", {
			asrc: MICROPHONE,
			audio_pick: true,
		});
		await waitFor(() => expect(getConfig()?.asrc).toBe(MICROPHONE));

		expect(await startedWith()).toMatchObject({ asrc: MICROPHONE });
	});
});

it("a camera with its own sound ends the microphone picked here", async () => {
	await pickMicrophone(OTHER_MICROPHONE);
	await waitFor(() => expect(getConfig()?.asrc).toBe(OTHER_MICROPHONE));

	await fireEvent.click(
		await shown(() => testId("source-network-ingest-select-rtmp")),
	);
	await waitFor(() => expect(getConfig()?.asrc).toBe("Auto"));

	expect(await startedWith()).toMatchObject({ asrc: "Auto" });
	// Nothing sends to that source: the notice about it belongs to this case.
	await waitFor(() => expect(toast.error).toHaveBeenCalled());
});

describe("a save that did not reach the device", () => {
	it("leaves the dialog and Start on what the device has", async () => {
		nextSave = "lose";
		await saveDelay(50);
		await waitFor(() =>
			expect(vi.mocked(toast.error).mock.calls).toEqual([["Failed to save"]]),
		);

		const slider = await openSound();
		expect(slider.value).toBe("20");
		await fireEvent.click(await shown(() => testId("app-dialog-close")));
		await waitFor(() => expect(delaySlider()).toBeNull());
		expect(await startedWith()).toMatchObject({ delay: 20 });
	});
});

describe("Start while this page's own save is still under way", () => {
	it("asks for the delay just typed", async () => {
		nextSave = "hold";
		await saveDelay(50);

		expect(await startedWith()).toMatchObject({ delay: 50 });
	});

	it("waits for the microphone just picked and asks for it", async () => {
		nextSave = "hold";
		await pickMicrophone(OTHER_MICROPHONE);
		await waitFor(() => expect(release).toBeDefined());
		await fireEvent.click(await shown(() => named("Start Stream")));
		expect(sent.map(({ call }) => call)).not.toContain("streaming.start");
		release?.();

		await waitFor(() =>
			expect(
				sent.find(({ call }) => call === "streaming.start")?.input,
			).toMatchObject({ asrc: OTHER_MICROPHONE }),
		);
	});
});
