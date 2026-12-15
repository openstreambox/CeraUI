import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { restartStart } from "../modules/streaming/connection-restart.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import * as pipelines from "../modules/streaming/pipelines.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { withStreamLaunchOwnership } from "../modules/streaming/stream-launch-ownership.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as session from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as engine from "../modules/streaming/streamloop/start-stream.ts";

// A destination saved while a Start looks its receiver's address up. The box's
// own Starts must leave it saved. The Start's path is the production one, from
// its origin to the engine; only the supervisor and the lookup are held.

const A = {
	srtla_addr: "a.ingest.example",
	srtla_port: 5001,
	srt_streamid: "live/a",
} as const;
const B = {
	srtla_addr: "b.ingest.example",
	srtla_port: 5002,
	srt_streamid: "live/b",
} as const;
const SAVED = {
	...A,
	pipeline: "rtmp",
	max_br: 6000,
	srt_latency: 2000,
	delay: 0,
};
const TOUCHED = [
	...Object.keys(SAVED),
	"relay_server",
	"relay_account",
	"relay_streamid_override",
];
const PIPELINE = {
	source: "rtmp",
	name: "Host",
	hardware: "generic",
	description: "Host",
	supportsAudio: false,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audio_kind: "none",
} as const;

type Saved = Record<string, unknown>;
const saved = () => getConfig() as unknown as Saved;
const onDisk = () => JSON.parse(readFileSync(getConfigFilePath(), "utf8"));

let dir: string;
let previousConfigPath: string;
let previousConfig: Saved;
let spies: Array<{ mockRestore: () => void }> = [];
let looking: PromiseWithResolvers<void>;
let found: PromiseWithResolvers<void>;
/** Receiver and stream ID of every request that reached the engine. */
let launched: unknown[];

function save(change: Saved): void {
	Object.assign(saved(), change);
	saveConfig();
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ceraui-automatic-start-"));
	previousConfigPath = getConfigFilePath();
	setConfigFilePath(join(dir, "config.json"));
	previousConfig = Object.fromEntries(
		TOUCHED.filter((key) => key in saved()).map((key) => [key, saved()[key]]),
	);
	for (const key of TOUCHED) delete saved()[key];
	save(SAVED);
	looking = Promise.withResolvers();
	found = Promise.withResolvers();
	launched = [];
	spies = [
		spyOn(pipelines, "searchPipelines").mockReturnValue(PIPELINE as never),
		spyOn(srtla, "resolveSrtla").mockImplementation(async (address) => {
			looking.resolve();
			await found.promise;
			return address;
		}),
		spyOn(preparation, "prepareSrtlaIpAddresses").mockResolvedValue({
			ok: true,
			generation: 1,
			changed: false,
			sidecarPath: join(dir, "bind-map.json"),
		} as never),
		spyOn(session, "prepareSrtlaIpAddresses").mockResolvedValue({
			ok: true,
			generation: 1,
			changed: false,
			sidecarPath: join(dir, "bind-map.json"),
		} as never),
		spyOn(session, "followNetworkChanges").mockReturnValue(undefined as never),
		spyOn(engine, "startStream").mockImplementation((async (
			_pipeline: unknown,
			address: unknown,
			_port: unknown,
			streamid: unknown,
		) => {
			launched.push([address, streamid]);
			return { success: true };
		}) as never),
		spyOn(owner, "startStreamSession").mockImplementation((async (request: {
			origin: string;
			launch: (context: unknown) => Promise<void>;
		}) => {
			const context = {
				attemptId: "attempt-1",
				generation: 1,
				origin: request.origin,
				cancelled: () => false,
			};
			try {
				await withStreamLaunchOwnership(context as never, () =>
					request.launch(context),
				);
				return { result: "started", attemptId: "attempt-1" };
			} catch (error) {
				return { result: "failed", attemptId: "attempt-1", error };
			}
		}) as never),
	];
});

afterEach(() => {
	found.resolve();
	for (const spy of spies) spy.mockRestore();
	setConfigFilePath(previousConfigPath);
	for (const key of TOUCHED)
		if (key in previousConfig) saved()[key] = previousConfig[key];
		else delete saved()[key];
	rmSync(dir, { recursive: true, force: true });
});

test("a Start of the window sends to A and leaves B, saved during the lookup, saved", async () => {
	// As with no wait for a link set: nothing asks again after the lookup.
	const starting = restartStart(() => true, "link-recovery");
	await looking.promise;
	save(B);
	found.resolve();
	expect((await starting).result).toBe("started");
	expect(launched).toEqual([[A.srtla_addr, A.srt_streamid]]);
	expect(getConfig()).toMatchObject(B);
	expect(onDisk()).toMatchObject(B);
});

test("a relay saved during the lookup stays saved as well", async () => {
	const starting = restartStart(() => true, "link-recovery");
	await looking.promise;
	const relay = {
		relay_server: "made-up",
		relay_account: "made-up-account",
		srtla_addr: undefined,
		srtla_port: undefined,
		srt_streamid: undefined,
	};
	save(relay);
	found.resolve();
	expect((await starting).result).toBe("started");
	expect(getConfig()).toMatchObject(relay);
});

test("a Start that asks again after the lookup is refused before it writes", async () => {
	const wanted = () => getConfig().srtla_addr === A.srtla_addr;
	const starting = restartStart(() => true, "link-recovery", wanted, wanted);
	await looking.promise;
	save({ ...B, max_br: 4000 });
	const before = onDisk();
	found.resolve();
	expect(await starting).toEqual({ result: "cancelled" });
	expect(launched).toEqual([]);
	expect(onDisk()).toEqual(before);
	expect(getConfig()).toMatchObject({ ...B, max_br: 4000 });
});

test("a Start by a person still saves the destination it starts", async () => {
	const starting = streaming.updateConfig({ ...B });
	await looking.promise;
	save({ srt_streamid: "live/other" });
	found.resolve();
	expect((await starting).srtlaAddr).toBe(B.srtla_addr);
	expect(getConfig()).toMatchObject(B);
});

test("restoration asks again after its lookup whether it is still wanted", async () => {
	const markerPath = join(dir, "armed.json");
	const marker = {
		markerPath,
		readBootId: () => "11111111-1111-4111-8111-111111111111",
		readMarker: (file: string) =>
			existsSync(file) ? readFileSync(file, "utf8") : undefined,
		writeMarker: (file: string, contents: string) =>
			writeFileSync(file, contents),
		removeMarker: (file: string) => rmSync(file, { force: true }),
	};
	writeFileSync(
		markerPath,
		JSON.stringify({
			armedAt: 1,
			bootId: marker.readBootId(),
			config: { ...SAVED },
		}),
	);
	const restoring = runStreamRestoration({
		marker,
		awaitRecovery: async () => undefined,
		runtimeState: async () => "idle",
		lifecycleState: () => "idle",
		publish: () => undefined,
	});
	await looking.promise;
	noteOperatorStopIntent();
	found.resolve();
	expect(await restoring).toEqual({
		result: "blocked",
		reason: "start_cancelled",
	});
	expect(launched).toEqual([]);
});
