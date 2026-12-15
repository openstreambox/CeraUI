/**
 * The relay preload fills an empty receiver choice. A changed relay list must
 * not replace a manual receiver, a managed slot or a stream ID saved for a
 * relay.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import type { RelaysCache, RuntimeConfig } from "../helpers/config-schemas.ts";
import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	autoPreloadSubscriptionRelays,
	computeSubscriptionPreload,
	convertManualToRemoteRelay,
	getRelays,
	setRelaysCacheMock,
} from "../modules/remote/remote-relays.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import {
	initPipelines,
	setMockHardware,
} from "../modules/streaming/pipelines.ts";
import { updateConfig } from "../modules/streaming/streaming.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const RELAYS: RelaysCache = {
	bcrp_key: "k",
	servers: {
		a: { type: "srtla", name: "A", addr: "127.0.0.3", port: 7000 },
		b: { type: "srtla", name: "B", addr: "127.0.0.4", port: 7001 },
	},
	accounts: {
		one: { name: "One", ingest_key: "key-one" },
		two: { name: "Two", ingest_key: "key-two" },
	},
};
const RELAY = {
	relay_server: "a",
	relay_account: "one",
	relay_streamid_override: "old-relay-key",
} as const;
const MANUAL = {
	srtla_addr: "127.0.0.2",
	srtla_port: 6000,
	srt_streamid: "live/own",
} as const;
const SLOT = { ...MANUAL, selected_ingest_endpoint: "slot-a" } as const;

const savedMockMode = process.env.MOCK_MODE;
const previousConfig = structuredClone(getConfig());
const previousRelays = structuredClone(getRelays());
const previousPath = getConfigFilePath();
const dir = mkdtempSync(join(tmpdir(), "ceraui-relay-preload-"));

function replaceConfig(next: object): void {
	const config = getConfig();
	for (const key of Object.keys(config)) Reflect.deleteProperty(config, key);
	Object.assign(config, next);
}

const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, { context: makeRpcContext() });

/** What a changed relay list does to the saved settings of a paired box. */
function relayListChanged(): boolean {
	Object.assign(getConfig(), { remote_key: "k", remote_provider: "ceralive" });
	const converted = convertManualToRemoteRelay();
	return autoPreloadSubscriptionRelays() || converted;
}

const preload = (config: RuntimeConfig) =>
	computeSubscriptionPreload(config, RELAYS, "ceralive");

beforeAll(async () => {
	process.env.MOCK_MODE = "true";
	setConfigFilePath(join(dir, "config.json"));
	initMockService("caps-full");
	setMockHardware("rk3588");
	await initPipelines();
});

beforeEach(() => {
	setRelaysCacheMock(structuredClone(RELAYS));
	replaceConfig({
		pipeline: "test",
		delay: 0,
		max_br: 4000,
		srt_latency: 2500,
		bitrate_overlay: false,
		acodec: "aac",
		asrc: "Auto",
		relay_protocol: "srtla",
	});
});

afterAll(async () => {
	replaceConfig(previousConfig);
	setRelaysCacheMock(previousRelays);
	setConfigFilePath(previousPath);
	rmSync(dir, { recursive: true, force: true });
	stopMockService();
	setMockHardware("rk3588");
	await initPipelines();
	clearCapabilitiesCache();
	if (savedMockMode === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = savedMockMode;
});

for (const [name, receiver] of [
	["manual receiver", MANUAL],
	["managed slot", SLOT],
] as const) {
	test(`a changed relay list keeps a saved ${name}`, async () => {
		await save(receiver);

		expect(relayListChanged()).toBe(false);

		expect(getConfig()).toMatchObject(receiver);
		expect(getConfig().detectionMethod).toBeUndefined();
		expect(await updateConfig({})).toMatchObject({
			srtlaAddr: MANUAL.srtla_addr,
			srtlaPort: MANUAL.srtla_port,
			streamid: MANUAL.srt_streamid,
		});
	});

	test(`a changed relay list keeps a ${name} saved after a relay`, async () => {
		await save(RELAY);
		await save(receiver);

		expect(relayListChanged()).toBe(false);

		expect(getConfig()).toMatchObject(receiver);
		expect(getConfig().relay_server).toBeUndefined();
		expect(getConfig().relay_account).toBeUndefined();
		expect(await updateConfig({})).toMatchObject({
			srtlaAddr: MANUAL.srtla_addr,
			srtlaPort: MANUAL.srtla_port,
		});
	});
}

test("a stream ID typed for a relay outlives the account filled in next to it", async () => {
	await save({ relay_server: "a", relay_streamid_override: "typed" });

	expect(relayListChanged()).toBe(true);

	expect(getConfig().relay_account).toBe("ceralive:one");
	expect(await updateConfig({})).toMatchObject({
		srtlaAddr: "127.0.0.3",
		streamid: "typed",
	});
});

test("a manual address that matches a relay becomes that relay and keeps its own stream ID", async () => {
	await save({
		srtla_addr: "127.0.0.4",
		srtla_port: 7001,
		srt_streamid: "live/own",
	});

	expect(relayListChanged()).toBe(true);

	expect(getConfig()).toMatchObject({
		relay_server: "b",
		srt_streamid: "live/own",
	});
	expect(getConfig().relay_account).toBeUndefined();
	expect(getConfig().detectionMethod).toBeUndefined();
	expect(await updateConfig({})).toMatchObject({
		srtlaAddr: "127.0.0.4",
		streamid: "live/own",
	});
});

test("an address without its port is still a choice", () => {
	const config: RuntimeConfig = { srtla_addr: "127.0.0.2" };
	expect(preload(config)).toBe(false);
	expect(config).toEqual({ srtla_addr: "127.0.0.2" });
});

test("a relay without account and stream ID gets the account", () => {
	const config: RuntimeConfig = { relay_server: "b" };
	expect(preload(config)).toBe(true);
	expect(config).toMatchObject({
		relay_server: "b",
		relay_account: "ceralive:one",
		detectionMethod: "subscription",
	});
});

for (const [name, saved] of [
	["an empty choice", {}],
	["a stream ID without any receiver", { srt_streamid: "left-over" }],
	["an override without any receiver", { relay_streamid_override: "old" }],
	["a port without an address", { srtla_port: 6000 }],
] as const) {
	test(`${name} gets server and account`, () => {
		const config: RuntimeConfig = { ...saved };
		expect(preload(config)).toBe(true);
		expect(config).toMatchObject({
			relay_server: "ceralive:a",
			relay_account: "ceralive:one",
			detectionMethod: "subscription",
		});
	});
}

test("a provider switch picks the new relay also next to old manual fields", () => {
	const config: RuntimeConfig = {
		...MANUAL,
		relay_server: "belabox:a",
		relay_account: "belabox:one",
	};
	expect(preload(config)).toBe(true);
	expect(config).toMatchObject({
		relay_server: "ceralive:a",
		relay_account: "ceralive:one",
	});
});
