import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as mockService from "../mocks/mock-service.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as remote from "../modules/remote/remote-relays.ts";
import { restartStart } from "../modules/streaming/connection-restart.ts";
import { savedLaunchesRunning } from "../modules/streaming/network-input-recovery.ts";
import * as pipelines from "../modules/streaming/pipelines.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { withStreamLaunchOwnership } from "../modules/streaming/stream-launch-ownership.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import * as session from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as engine from "../modules/streaming/streamloop/start-stream.ts";

// A destination saved while a Start looks its receiver's address up is the next
// Start's and stays saved. The Start's path is the production one, from its
// origin to the engine; only the supervisor and the lookup are stubbed.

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
	relay_protocol: "srtla",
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
const RELAYS = {
	servers: {
		"0": {
			addr: A.srtla_addr,
			port: A.srtla_port,
			name: "Relay",
			type: "srtla",
		},
	},
	accounts: {},
} as const;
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
let previousRelays: ReturnType<typeof remote.getRelays>;
let spies: Array<{ mockRestore: () => void }> = [];
let looking: PromiseWithResolvers<void>;
let found: PromiseWithResolvers<void>;
/** Receiver and stream ID of every request that reached the engine. */
let launched: unknown[];
/** The destination each of those launches records, as the armed marker does. */
let receivers: Saved[];

function setRelays(relays: unknown): void {
	const mock = spyOn(mockService, "shouldUseMocks").mockReturnValue(true);
	remote.setRelaysCacheMock(relays as never);
	mock.mockRestore();
}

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
	receivers = [];
	previousRelays = remote.getRelays();
	setRelays(undefined);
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
			...rest: unknown[]
		) => {
			launched.push([address, streamid]);
			receivers.push(rest[6] as Saved);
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
	setRelays(previousRelays);
	setConfigFilePath(previousConfigPath);
	for (const key of TOUCHED)
		if (key in previousConfig) saved()[key] = previousConfig[key];
		else delete saved()[key];
	rmSync(dir, { recursive: true, force: true });
});

/** The box's own Start, with `change` saved while it looks A up. */
async function startWhileSaving(change?: Saved): Promise<void> {
	const starting = restartStart(() => true, "link-recovery");
	await looking.promise;
	if (change !== undefined) save(change);
	found.resolve();
	expect((await starting).result).toBe("started");
	expect(launched).toEqual([[A.srtla_addr, A.srt_streamid]]);
}

const savedIsRunning = () =>
	savedLaunchesRunning({ ...saved(), ...receivers[0] } as never, saved());

test("a receiver saved during the lookup stays saved, and the Start still goes to the old one", async () => {
	await startWhileSaving(B);
	expect(getConfig()).toMatchObject(B);
	expect(onDisk()).toMatchObject(B);
	expect(savedIsRunning()).toBe(false);
});

test("a relay saved during the lookup stays saved", async () => {
	await startWhileSaving({
		relay_server: "made-up",
		relay_account: "made-up-account",
		relay_streamid_override: "live/override",
		srtla_addr: undefined,
		srtla_port: undefined,
		srt_streamid: undefined,
	});
	for (const now of [saved(), onDisk()]) {
		expect(now).toMatchObject({
			relay_server: "made-up",
			relay_account: "made-up-account",
			relay_streamid_override: "live/override",
		});
		expect(now.srtla_addr).toBeUndefined();
		expect(now.srtla_port).toBeUndefined();
		expect(now.srt_streamid).toBeUndefined();
	}
});

test("a stream ID saved alone during the lookup stays saved", async () => {
	await startWhileSaving({ srt_streamid: "live/other" });
	const expected = { ...A, srt_streamid: "live/other" };
	expect(getConfig()).toMatchObject(expected);
	expect(onDisk()).toMatchObject(expected);
});

test("a manual address that matches a relay is still saved as that relay", async () => {
	setRelays(RELAYS);
	await startWhileSaving();
	for (const now of [saved(), onDisk()]) {
		expect(now.relay_server).toBe("0");
		expect(now.srtla_addr).toBeUndefined();
		expect(now.srtla_port).toBeUndefined();
		expect(now.srt_streamid).toBe(A.srt_streamid);
	}
	expect(savedIsRunning()).toBe(true);
});

test("a relay list that names the running receiver during the lookup still matches the saved settings", async () => {
	const starting = restartStart(() => true, "link-recovery");
	await looking.promise;
	setRelays(RELAYS);
	remote.convertManualToRemoteRelay();
	saveConfig();
	found.resolve();
	expect((await starting).result).toBe("started");
	expect(saved().relay_server).toBe("0");
	expect(savedIsRunning()).toBe(true);
});

test("a Start that names its destination saves it over one saved during the lookup", async () => {
	const starting = streaming.updateConfig({ ...B });
	await looking.promise;
	save({ srtla_addr: "c.ingest.example", srt_streamid: "live/other" });
	found.resolve();
	expect((await starting).srtlaAddr).toBe(B.srtla_addr);
	expect(getConfig()).toMatchObject(B);
	expect(onDisk()).toMatchObject(B);
});
