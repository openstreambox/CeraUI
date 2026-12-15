import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { call } from "@orpc/server";

import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as network from "../modules/network/network-interfaces.ts";
import {
	clearArmedStreamMarker,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinLaunchedCapture,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as connection from "../modules/streaming/connection-restart.ts";
import * as recovery from "../modules/streaming/network-input-recovery.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import { destinationOf } from "../modules/streaming/stream-destination.ts";
import * as wiring from "../modules/streaming/stream-reconnect-wiring.ts";
import { armStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as links from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";

// Which destination an automatic resume may start, for every state a window can
// be in and every event that can change the answer. A streamed; B is saved by
// the procedure a client calls. Each row runs for a window that retries from the
// saved settings and for one that holds restoration's snapshot of A.

const A = {
	srtla_addr: "a.ingest.example",
	srtla_port: 5001,
	srt_streamid: "live/a",
} as const;
const B = {
	srtla_addr: "b.ingest.example",
	srtla_port: 5001,
	srt_streamid: "live/b",
} as const;
const WAIT_S = 1800;
const SAVED = {
	...A,
	srt_latency: 2000,
	max_br: 6000,
	delay: 0,
	acodec: "opus",
	asrc: "USB microphone",
	pipeline: "rtmp",
	resolution: "1080p",
	framerate: 30,
	auto_reconnect: true,
	auto_reconnect_max_s: 30,
	auto_reconnect_link_wait_s: WAIT_S,
} as const;
/** Settings a commit may add to the saved ones. */
const TOUCHED = [
	...Object.keys(SAVED),
	"relay_server",
	"relay_account",
	"relay_streamid_override",
	"selected_ingest_endpoint",
];

type Saved = Record<string, unknown>;
type Kind = "saved settings" | "restoration snapshot";
const KINDS: readonly Kind[] = ["saved settings", "restoration snapshot"];
const saved = () => getConfig() as unknown as Saved;

let dir: string;
let previousConfigPath: string;
let previousConfig: Saved;
let previousDeps: typeof defaultArmedStreamMarkerDeps;
let spies: Array<{ mockRestore: () => void }> = [];
let up: string[];
let linkListeners: Set<() => void>;
let cameraAway: boolean;
/** The receiver of every Start that passed all its checks. */
let dialled: string[];
/** Holds a Start in its address lookup. */
let lookup: Promise<void> | undefined;

const rpc = (input: Saved) =>
	call(setConfigProcedure, input as never, {
		context: {
			ws: { send: () => {}, data: { isAuthenticated: true, lastActive: 0 } },
			isAuthenticated: () => true,
			markActive: () => {},
		} as never,
	});
async function save(input: Saved): Promise<void> {
	expect(await rpc(input)).toMatchObject({ success: true });
	await settle();
}

async function settle(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}
async function pass(ms: number): Promise<void> {
	jest.advanceTimersByTime(ms);
	await settle();
}
async function linkReturns(): Promise<void> {
	up = ["10.0.0.2"];
	for (const listener of [...linkListeners]) listener();
	await settle();
}
/** The window runs out; its probes may still be on their way then. */
async function runsOut(): Promise<void> {
	await pass(30_000);
	await pass(1);
}

const status = () => wiring.getStreamReconnectStatus();
const armed = () => readArmedStreamMarker()?.config.srtla_addr;
const promised = () => {
	const now = status();
	return now?.state === "expired" && now.resumes === true;
};

/** The launch of the saved settings went on air. */
function commit(): void {
	pinLaunchedAudio({ ...getConfig() } as never);
	armStreamRestoration();
	wiring.noteStreamCommittedForReconnect();
}

/** Every Start asks in the production order: admission, launch, after lookup. */
async function goOut(
	receiver: () => string | undefined,
	...checks: Array<(() => boolean) | undefined>
) {
	for (const [i, check] of checks.entries()) {
		if (check?.() === false) return { result: "cancelled" };
		if (i === checks.length - 2) await lookup;
	}
	dialled.push(receiver() ?? "");
	return { result: "failed" };
}

/** The stream that ran stopped, and its window opens. */
async function opens(kind: Kind): Promise<void> {
	const snapshot = readArmedStreamMarker()?.config;
	await wiring.streamReconnect();
	jest.useFakeTimers();
	if (kind === "saved settings") {
		await wiring.reconnectAfterRestartFailure({ totalLoss: true }, () => true);
	} else {
		const config = snapshot ?? ({ ...SAVED } as never);
		await wiring.reconnectAfterRestorationFailure(
			{
				receiver: () => config.srtla_addr,
				pipeline: () => config.pipeline,
				destination: () => destinationOf(config),
				start: (wanted) => goOut(() => config.srtla_addr, wanted, wanted),
				rearm: () => armStreamRestoration({ captureConfig: () => config }),
			},
			() => true,
			{ cause: "no_link" },
		);
	}
	await settle();
}

/** A streamed, every link went away, and the window ran out without one. */
async function waitsForLink(kind: Kind, whileStreaming?: Saved) {
	commit();
	if (whileStreaming !== undefined) await save(whileStreaming);
	await opens(kind);
	await runsOut();
	expect(status()).toMatchObject({ state: "expired", reason: "no_link" });
	expect(armed()).toBeUndefined();
	dialled = [];
}

/** The link returned, the window it reopened failed once and tries again. */
async function reopened(kind: Kind) {
	await waitsForLink(kind);
	await linkReturns();
	expect(status()?.state).toBe("reconnecting");
	expect(dialled).toEqual([A.srtla_addr]);
	expect(armed()).toBe(A.srtla_addr);
	dialled = [];
}

/** The reopened window lost the camera as well and waits for it. */
async function waitsForCamera(kind: Kind) {
	await reopened(kind);
	cameraAway = true;
	await runsOut();
	expect(status()).toMatchObject({ state: "expired", reason: "no_input" });
	expect(promised()).toBe(true);
	dialled = [];
}
async function cameraReturns() {
	cameraAway = false;
	const result = wiring.noteInputReturnedForReconnect();
	await settle();
	return result;
}

/** The returning link starts A and arms it. */
async function resumesA() {
	expect(promised()).toBe(true);
	await linkReturns();
	expect(dialled).toEqual([A.srtla_addr]);
	expect(armed()).toBe(A.srtla_addr);
}
/** Nothing is promised, and whatever returns starts, writes and arms nothing. */
async function startsNothing() {
	const before = saved().srtla_addr;
	expect(promised()).toBe(false);
	await linkReturns();
	await cameraReturns();
	await pass(60_000);
	expect(dialled).toEqual([]);
	expect(armed()).toBeUndefined();
	expect(saved().srtla_addr).toBe(before);
}
async function keepTrying() {
	const token = status()?.token ?? "";
	expect(await wiring.keepReconnecting(token)).toBe("reconnecting");
	await settle();
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ceraui-reconnect-destination-"));
	previousConfigPath = getConfigFilePath();
	setConfigFilePath(join(dir, "config.json"));
	previousDeps = { ...defaultArmedStreamMarkerDeps };
	Object.assign(defaultArmedStreamMarkerDeps, {
		markerPath: join(dir, "stream.armed.json"),
		readBootId: () => "11111111-1111-4111-8111-111111111111",
	});
	previousConfig = Object.fromEntries(
		TOUCHED.filter((key) => key in saved()).map((key) => [key, saved()[key]]),
	);
	for (const key of TOUCHED) delete saved()[key];
	Object.assign(saved(), SAVED);
	saveConfig();
	up = [];
	linkListeners = new Set();
	cameraAway = false;
	dialled = [];
	lookup = undefined;
	spies = [
		spyOn(links, "receiverLinkSources").mockImplementation(() => up),
		spyOn(network, "onNetworkInterfaceSourcesChange").mockImplementation(((
			listener: () => void,
		) => {
			linkListeners.add(listener);
			return () => linkListeners.delete(listener);
		}) as never),
		spyOn(recovery, "networkInputOfPipeline").mockReturnValue("rtmp"),
		spyOn(recovery, "networkInputPublisherAway").mockImplementation(() =>
			cameraAway ? "empty" : undefined,
		),
		spyOn(connection, "restartStart").mockImplementation(((
			wanted: () => boolean,
			_origin: unknown,
			launchWanted?: () => boolean,
			sendWanted?: () => boolean,
		) => {
			// The launch reads the settings before the lookup.
			let receiver: string | undefined;
			return goOut(
				() => receiver,
				wanted,
				() => {
					receiver = getConfig().srtla_addr;
					return launchWanted?.() !== false;
				},
				sendWanted,
			);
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
	for (const key of TOUCHED)
		if (key in previousConfig) saved()[key] = previousConfig[key];
		else delete saved()[key];
	Object.assign(defaultArmedStreamMarkerDeps, previousDeps);
	rmSync(dir, { recursive: true, force: true });
});

type Row = readonly [name: string, run: (kind: Kind) => Promise<void>];
const ROWS: readonly Row[] = [
	[
		"waits for a link, nothing saved: A",
		async (kind) => {
			await waitsForLink(kind);
			await resumesA();
		},
	],
	[
		"waits for a link, B saved: nothing",
		async (kind) => {
			await waitsForLink(kind);
			expect(promised()).toBe(true);
			await save(B);
			await startsNothing();
		},
	],
	[
		"waits for a link, B saved and A saved back: A",
		async (kind) => {
			await waitsForLink(kind);
			await save(B);
			expect(promised()).toBe(false);
			await save(A);
			await resumesA();
		},
	],
	[
		"waits for a link, saving B fails on disk: A",
		async (kind) => {
			await waitsForLink(kind);
			const rename = fs.renameSync;
			const failing = spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to === join(dir, "config.json")) throw new Error("write failed");
				rename(from, to);
			});
			Object.assign(saved(), B);
			try {
				expect(() => saveConfig()).toThrow("write failed");
			} finally {
				// The caller puts its change back; no save is announced for it.
				Object.assign(saved(), A);
				failing.mockRestore();
			}
			await resumesA();
		},
	],
	[
		"waits for a link, another bitrate saved: A",
		async (kind) => {
			await waitsForLink(kind);
			await save({ max_br: 4000 });
			await resumesA();
		},
	],
	[
		"B saved while A streamed: nothing",
		async (kind) => {
			await waitsForLink(kind, B);
			await startsNothing();
		},
	],
	[
		"no record of what streamed: nothing",
		async (kind) => {
			await opens(kind);
			await runsOut();
			expect(status()).toMatchObject({ reason: "no_link" });
			dialled = [];
			await startsNothing();
		},
	],
	[
		"the wait for a link expires: nothing",
		async (kind) => {
			await waitsForLink(kind);
			await pass(WAIT_S * 1000);
			await startsNothing();
		},
	],
	[
		"Stop while it waits for a link: nothing, and no window",
		async (kind) => {
			await waitsForLink(kind);
			noteOperatorStopIntent();
			expect(status()).toBeNull();
			await startsNothing();
		},
	],
	[
		"waits for a link, B saved, Keep trying: B",
		async (kind) => {
			await waitsForLink(kind);
			await save(B);
			await keepTrying();
			await linkReturns();
			await pass(2_000);
			expect(new Set(dialled)).toEqual(new Set([B.srtla_addr]));
			expect(armed()).toBe(B.srtla_addr);
		},
	],
	[
		"waits for a link, B saved and started by a person: later waits are B's",
		async (kind) => {
			await waitsForLink(kind);
			await save(B);
			commit();
			expect(status()).toBeNull();
			jest.useRealTimers();
			await opens(kind);
			await runsOut();
			dialled = [];
			expect(promised()).toBe(true);
			await linkReturns();
			expect(dialled).toEqual([B.srtla_addr]);
			expect(armed()).toBe(B.srtla_addr);
		},
	],
	[
		"the backend restarts during the wait for a link: nothing",
		async (kind) => {
			await waitsForLink(kind);
			wiring.resetStreamReconnectForTest();
			await startsNothing();
		},
	],
	[
		"reopened by a link, B saved between attempts: ends, nothing",
		async (kind) => {
			await reopened(kind);
			await save(B);
			expect(status()?.state).toBe("expired");
			expect(armed()).toBeUndefined();
			await startsNothing();
		},
	],
	[
		"reopened by a link, B saved during the address lookup: refused, nothing",
		async (kind) => {
			await waitsForLink(kind);
			const answer = Promise.withResolvers<void>();
			lookup = answer.promise;
			await linkReturns();
			expect(status()?.state).toBe("reconnecting");
			await save(B);
			answer.resolve();
			await settle();
			expect(status()?.state).toBe("expired");
			await startsNothing();
		},
	],
	[
		"reopened by a link, B saved and A saved back during the lookup: A",
		async (kind) => {
			await waitsForLink(kind);
			const answer = Promise.withResolvers<void>();
			lookup = answer.promise;
			await linkReturns();
			await save(B);
			await save(A);
			answer.resolve();
			await settle();
			expect(dialled).toEqual([A.srtla_addr]);
			expect(armed()).toBe(A.srtla_addr);
		},
	],
	[
		"reopened by a link, waits for the camera, B saved: nothing",
		async (kind) => {
			await waitsForCamera(kind);
			await save(B);
			expect(promised()).toBe(false);
			expect(await cameraReturns()).toBe("ignored");
			await startsNothing();
		},
	],
	[
		"reopened by a link, waits for the camera, nothing saved: A",
		async (kind) => {
			await waitsForCamera(kind);
			expect(await cameraReturns()).toBe("reopened");
			expect(dialled).toEqual([A.srtla_addr]);
			expect(armed()).toBe(A.srtla_addr);
		},
	],
	...[WAIT_S, 0].map(
		(wait): Row => [
			`never waited for a link (wait ${wait} s), B saved: B from saved settings, A from the snapshot`,
			async (kind) => {
				await neverWaited(kind, wait);
				await save(B);
				await pass(10_000);
				const now = kind === "saved settings" ? B : A;
				expect(new Set(dialled)).toEqual(new Set([now.srtla_addr]));
				expect(armed()).toBe(now.srtla_addr);
			},
		],
	),
	...[WAIT_S, 0].map(
		(wait): Row => [
			`never waited for a link (wait ${wait} s), B saved, Keep trying: ${wait > 0 ? "B" : "B from saved settings, A from the snapshot"}`,
			async (kind) => {
				await neverWaited(kind, wait);
				await save(B);
				await keepTrying();
				await pass(10_000);
				// Without the wait, the snapshot's Keep trying is what it always was.
				const now = wait > 0 || kind === "saved settings" ? B : A;
				expect(new Set(dialled)).toEqual(new Set([now.srtla_addr]));
				expect(armed()).toBe(now.srtla_addr);
			},
		],
	),
	[
		"the marker is missing and the backend kept running, nothing saved: A",
		async (kind) => {
			commit();
			if (kind === "saved settings") clearArmedStreamMarker();
			await opens(kind);
			clearArmedStreamMarker();
			await runsOut();
			dialled = [];
			await resumesA();
		},
	],
	[
		"the marker is missing and the backend kept running, B saved: nothing",
		async (kind) => {
			commit();
			if (kind === "saved settings") clearArmedStreamMarker();
			await save(B);
			await opens(kind);
			await runsOut();
			dialled = [];
			await startsNothing();
		},
	],
	[
		"the backend restarted under A, so only the marker tells: A",
		async (kind) => {
			commit();
			wiring.resetStreamReconnectForTest();
			await opens(kind);
			await runsOut();
			dialled = [];
			await resumesA();
		},
	],
];

/** A window with a link up whose first attempt failed. */
async function neverWaited(kind: Kind, wait: number) {
	saved().auto_reconnect_link_wait_s = wait;
	saveConfig();
	commit();
	up = ["10.0.0.2"];
	await opens(kind);
	await pass(2_000);
	expect(dialled).toEqual([A.srtla_addr]);
	dialled = [];
}

describe.each(KINDS)("a window that retries from the %s", (kind) => {
	test.each(ROWS)("%s", async (_name, run) => {
		await run(kind);
	});
});
