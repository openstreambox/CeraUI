import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as network from "../modules/network/network-interfaces.ts";
import {
	ARMED_STREAM_FIELDS,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinLaunchedCapture,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as connection from "../modules/streaming/connection-restart.ts";
import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import { armStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as links from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { getPersistentNotifications } from "../modules/ui/notifications.ts";

// The HDMI refresh opens a reconnect window with a check that keeps settings
// saved since off air. After a `no_link` end the box may promise that a
// returning link resumes the stream only while that check would allow it. These
// cases save through the production path, with the production window and marker.

const SAVED = {
	srtla_addr: "a.ingest.example",
	srtla_port: 5001,
	srt_streamid: "live/made-up",
	srt_latency: 2000,
	max_br: 6000,
	delay: 0,
	acodec: "opus",
	asrc: "USB microphone",
	pipeline: "hdmi",
	resolution: "1080p",
	framerate: 30,
	auto_reconnect: true,
	auto_reconnect_max_s: 30,
	auto_reconnect_link_wait_s: 1800,
} as const;

const RESUMES = "notifications.reconnectExpiredNoLinkResumes";
const KEEP_TRYING = "notifications.reconnectExpiredNoLink";

type Saved = Record<string, unknown>;
type Result = { result: string };
let dir: string;
let previousConfigPath: string;
let previousConfig: Saved;
let previousDeps: typeof defaultArmedStreamMarkerDeps;
let spies: Array<{ mockRestore: () => void }> = [];
let up: string[];
let linkListeners: Set<() => void>;
let starts: number;
/** What the engine answers to an attempt that the checks let through. */
let engine: () => Promise<Result>;

function save(change: Saved): void {
	Object.assign(getConfig() as unknown as Saved, change);
	saveConfig();
}

/** As the refresh reads them: the saved settings a Start would launch. */
const intent = (): string => {
	const saved: Saved = getConfig();
	return JSON.stringify(ARMED_STREAM_FIELDS.map((key) => saved[key] ?? null));
};

async function settle(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function linkReturns(): Promise<void> {
	up = ["10.0.0.2"];
	for (const listener of [...linkListeners]) listener();
	await settle();
}

const shown = () =>
	getPersistentNotifications(true)?.show?.find(
		({ name }) => name === "connection_restart_failed",
	);

/** The refresh's window runs out without a link, under its check. */
async function windowEnds(current = intent): Promise<void> {
	pinLaunchedAudio({ ...getConfig() } as never);
	armStreamRestoration();
	const launched = current();
	await wiring.streamReconnect();
	jest.useFakeTimers();
	await wiring.reconnectAfterRestartFailure(
		{
			totalLoss: false,
			inputReturned: true,
			launchCurrent: () => current() === launched,
		},
		() => true,
	);
	await settle();
	jest.advanceTimersByTime(30_000);
	await settle();
	jest.advanceTimersByTime(1);
	await settle();
}

async function waitForLink(): Promise<string> {
	await windowEnds();
	const status = wiring.getStreamReconnectStatus();
	expect(status).toMatchObject({ reason: "no_link", resumes: true });
	expect(shown()?.key).toBe(RESUMES);
	starts = 0;
	return status?.token ?? "";
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ceraui-reconnect-promise-"));
	previousConfigPath = getConfigFilePath();
	setConfigFilePath(join(dir, "config.json"));
	previousDeps = { ...defaultArmedStreamMarkerDeps };
	Object.assign(defaultArmedStreamMarkerDeps, {
		markerPath: join(dir, "stream.armed.json"),
		readBootId: () => "11111111-1111-4111-8111-111111111111",
	});
	const config = getConfig() as unknown as Saved;
	previousConfig = Object.fromEntries(
		Object.keys(SAVED)
			.filter((key) => key in config)
			.map((key) => [key, config[key]]),
	);
	save(SAVED);
	up = [];
	linkListeners = new Set();
	starts = 0;
	engine = async () => ({ result: "failed" });
	spies = [
		spyOn(links, "receiverLinkSources").mockImplementation(() => up),
		spyOn(network, "onNetworkInterfaceSourcesChange").mockImplementation(((
			listener: () => void,
		) => {
			linkListeners.add(listener);
			return () => linkListeners.delete(listener);
		}) as never),
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue(undefined),
		// Asks both checks like the real Start: first its caller's, then, after
		// the admission, the one right before the launch.
		spyOn(connection, "restartStart").mockImplementation((async (
			wanted: () => boolean,
			_origin: unknown,
			launchWanted?: () => boolean,
		) => {
			starts++;
			if (!wanted()) return { result: "cancelled" };
			const answer = await engine();
			return launchWanted?.() === false ? { result: "cancelled" } : answer;
		}) as never),
	];
	wiring.resetStreamReconnectForTest();
});

afterEach(() => {
	noteOperatorStopIntent();
	wiring.resetStreamReconnectForTest();
	jest.useRealTimers();
	pinLaunchedAudio(undefined);
	pinLaunchedCapture(undefined);
	setConfigFilePath(previousConfigPath);
	for (const spy of spies) spy.mockRestore();
	const config = getConfig() as unknown as Saved;
	for (const key of Object.keys(SAVED))
		if (key in previousConfig) config[key] = previousConfig[key];
		else delete config[key];
	Object.assign(defaultArmedStreamMarkerDeps, previousDeps);
	rmSync(dir, { recursive: true, force: true });
});

describe("a resume the restart's check would refuse is not promised", () => {
	test("a bitrate saved during the wait withdraws the promise at the save", async () => {
		const token = await waitForLink();
		save({ max_br: 4000 });
		expect(wiring.getStreamReconnectStatus()).toEqual({
			state: "expired",
			reason: "no_link",
			token,
		} as never);
		expect(shown()).toMatchObject({
			key: KEEP_TRYING,
			action: { command: "keep-reconnecting", token },
		});

		await linkReturns();
		// Nothing starts, and the end state stays with Keep trying.
		expect(starts).toBe(0);
		expect(readArmedStreamMarker()).toBeUndefined();
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
			token,
		});
		expect(shown()?.key).toBe(KEEP_TRYING);

		engine = async () => ({ result: "started" });
		expect(await wiring.keepReconnecting(token)).toBe("reconnecting");
		await settle();
		expect(starts).toBe(1);
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});

	test("the old bitrate saved back restores the promise, and the link keeps it", async () => {
		await waitForLink();
		save({ max_br: 4000 });
		expect(shown()?.key).toBe(KEEP_TRYING);
		save({ max_br: SAVED.max_br });
		expect(wiring.getStreamReconnectStatus()).toHaveProperty("resumes", true);
		expect(shown()?.key).toBe(RESUMES);
		engine = async () => ({ result: "started" });
		await linkReturns();
		expect(starts).toBe(1);
		expect(wiring.getStreamReconnectStatus()).toBeNull();
	});

	test("the old receiver saved back does not restore it while the bitrate differs", async () => {
		await waitForLink();
		save({ max_br: 4000, srtla_addr: "b.ingest.example" });
		save({ srtla_addr: SAVED.srtla_addr });
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("resumes");
		expect(shown()?.key).toBe(KEEP_TRYING);
		await linkReturns();
		expect(starts).toBe(0);
	});

	test("a bitrate saved while the returning link's attempt is on its way ends with Keep trying", async () => {
		await waitForLink();
		const answer = Promise.withResolvers<Result>();
		engine = () => answer.promise;
		await linkReturns();
		expect(starts).toBe(1);
		save({ max_br: 4000 });
		answer.resolve({ result: "started" });
		await settle();
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
		});
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("resumes");
		expect(shown()).toMatchObject({ action: { command: "keep-reconnecting" } });
		expect(readArmedStreamMarker()).toBeUndefined();
	});

	test("a bitrate saved between two attempts after the link returned ends with Keep trying at the save", async () => {
		await waitForLink();
		await linkReturns();
		expect(starts).toBe(1);
		expect(wiring.getStreamReconnectStatus()?.state).toBe("reconnecting");
		save({ max_br: 4000 });
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
		});
		expect(shown()).toMatchObject({ action: { command: "keep-reconnecting" } });
		expect(readArmedStreamMarker()).toBeUndefined();
	});

	test("a check that answers differently once the marker is gone never leaves the promise", async () => {
		// The audio part of the production check falls back to the marker, which
		// the end of the window takes down.
		await windowEnds(
			() => `${intent()} ${readArmedStreamMarker() !== undefined}`,
		);
		expect(readArmedStreamMarker()).toBeUndefined();
		expect(wiring.getStreamReconnectStatus()).toMatchObject({
			state: "expired",
			reason: "no_link",
		});
		expect(wiring.getStreamReconnectStatus()).not.toHaveProperty("resumes");
		expect(shown()?.key).toBe(KEEP_TRYING);
	});
});
