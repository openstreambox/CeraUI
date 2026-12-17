/**
 * A stream ID override belongs to the destination it was saved for. A save or a
 * Start that moves the destination without naming one must not send the old
 * relay's key to the new receiver.
 */
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import type { RelaysCache } from "../helpers/config-schemas.ts";
import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	getRelays,
	setRelaysCacheMock,
} from "../modules/remote/remote-relays.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import {
	initPipelines,
	setMockHardware,
} from "../modules/streaming/pipelines.ts";
import * as srtla from "../modules/streaming/srtla.ts";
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
const dir = mkdtempSync(join(tmpdir(), "ceraui-stream-id-override-"));

function replaceConfig(next: object): void {
	const config = getConfig();
	for (const key of Object.keys(config)) Reflect.deleteProperty(config, key);
	Object.assign(config, next);
}

const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, { context: makeRpcContext() });

/** Where the box's own Start would send, with which stream ID. */
async function ownStart() {
	const { srtlaAddr, srtlaPort, streamid } = await updateConfig({});
	return [srtlaAddr, srtlaPort, streamid];
}
const OWN = [MANUAL.srtla_addr, MANUAL.srtla_port, MANUAL.srt_streamid];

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

test.each([
	["manual receiver", MANUAL],
	["managed slot", SLOT],
] as const)(
	"a %s saved after a relay gets its own stream ID",
	async (_, next) => {
		await save(RELAY);
		const { applied } = await save(next);
		expect(await ownStart()).toEqual(OWN);
		expect(applied).toMatchObject({
			relay_streamid_override_configured: false,
		});
		expect(
			JSON.parse(readFileSync(getConfigFilePath(), "utf8"))
				.relay_streamid_override ?? "",
		).toBe("");
	},
);

test("saving the same manual receiver again repairs a box with a stale override", async () => {
	Object.assign(getConfig(), MANUAL, {
		relay_streamid_override: "old-relay-key",
	});
	saveConfig();
	await save(MANUAL);
	expect(await ownStart()).toEqual(OWN);
});

test("a stream ID of its own replaces the override", async () => {
	await save(RELAY);
	await save({ srt_streamid: "live/own" });
	expect(await ownStart()).toEqual(["127.0.0.3", 7000, "live/own"]);
});

test.each([
	["relay", { relay_server: "b", relay_account: "one" }, [7001, "key-one"]],
	["account", { relay_server: "a", relay_account: "two" }, [7000, "key-two"]],
] as const)(
	"another %s is used with the account's own key",
	async (_, next, [port, key]) => {
		await save(RELAY);
		await save(next);
		expect((await ownStart()).slice(1)).toEqual([port, key]);
	},
);

test.each([
	["a setting elsewhere", { max_br: 5000 }],
	["the same relay", { relay_server: "a", relay_account: "one" }],
	[
		"the same relay with its provider",
		{ relay_server: "ceralive:a", relay_account: "ceralive:one" },
	],
] as const)("saving %s keeps a typed override", async (_, next) => {
	await save(RELAY);
	const { applied } = await save({ ...next, srt_latency: 3000 });
	expect(applied).not.toHaveProperty("relay_streamid_override_configured");
	expect((await ownStart()).slice(1)).toEqual([7000, "old-relay-key"]);
});

test("an override named with a manual address is kept by later saves and Starts", async () => {
	const { srt_streamid: _, ...address } = MANUAL;
	await save({
		...address,
		srt_streamid: "",
		relay_streamid_override: "typed-key",
	});
	await save({ max_br: 5000 });
	const expected = ["127.0.0.2", 6000, "typed-key"];
	expect(await ownStart()).toEqual(expected);
	// A client's Start names the saved address and cannot name the override.
	expect((await updateConfig(address)).streamid).toBe("typed-key");
	expect(await ownStart()).toEqual(expected);
});

test("an override named with another relay is used", async () => {
	await save(RELAY);
	await save({ relay_server: "b", relay_streamid_override: "typed-key" });
	expect((await ownStart()).slice(1)).toEqual([7001, "typed-key"]);
});

test("a Start with its own manual receiver uses its own stream ID and saves that", async () => {
	await save(RELAY);
	expect((await updateConfig(MANUAL)).streamid).toBe("live/own");
	expect(await ownStart()).toEqual(OWN);
});

test("a Start with another relay uses the account's own key", async () => {
	await save(RELAY);
	const start = await updateConfig({ relay_server: "b", relay_account: "two" });
	expect([start.srtlaPort, start.streamid]).toEqual([7001, "key-two"]);
	expect((await ownStart()).slice(1)).toEqual([7001, "key-two"]);
});

test("a Start that repeats the saved relay keeps a typed override", async () => {
	await save(RELAY);
	const start = await updateConfig({ relay_server: "a", relay_account: "one" });
	expect(start.streamid).toBe("old-relay-key");
	expect((await ownStart()).slice(1)).toEqual([7000, "old-relay-key"]);
});

test("a Start that names only another port uses its own stream ID and saves that", async () => {
	await save({ ...MANUAL, relay_streamid_override: "typed-key" });
	// The saved port again is the saved destination.
	expect((await updateConfig({ srtla_port: 6000 })).streamid).toBe("typed-key");

	const start = await updateConfig({ srtla_port: 6001 });
	const expected = ["127.0.0.2", 6001, "live/own"];
	expect([start.srtlaAddr, start.srtlaPort, start.streamid]).toEqual(expected);
	expect(await ownStart()).toEqual(expected);
});

test("a port alone names a manual receiver also while a relay is saved", async () => {
	await save(RELAY);
	// Older settings can hold a manual receiver next to the relay.
	Object.assign(getConfig(), MANUAL);
	expect((await updateConfig({ srtla_port: 6000 })).streamid).toBe("live/own");
	expect(await ownStart()).toEqual(OWN);
});

test("saving a port without an address moves nothing and keeps the override", async () => {
	await save({ ...MANUAL, relay_streamid_override: "typed-key" });
	await save({ srtla_port: 6001 });
	expect(await ownStart()).toEqual(["127.0.0.2", 6000, "typed-key"]);
});

/** Runs `meanwhile` while a Start of `request` resolves its receiver. */
async function saveDuringStart(
	request: StreamingSetConfigInput,
	meanwhile: StreamingSetConfigInput,
) {
	const looking = Promise.withResolvers<void>();
	const found = Promise.withResolvers<void>();
	const lookup = spyOn(srtla, "resolveSrtla").mockImplementation(
		async (address) => {
			looking.resolve();
			await found.promise;
			return address;
		},
	);
	try {
		const start = updateConfig(request);
		await looking.promise;
		await save(meanwhile);
		found.resolve();
		return await start;
	} finally {
		found.resolve();
		lookup.mockRestore();
	}
}

test("a relay saved during a Start leaves no key behind for the Start's receiver", async () => {
	await save(MANUAL);
	expect((await saveDuringStart(MANUAL, RELAY)).streamid).toBe("live/own");
	expect(await ownStart()).toEqual(OWN);
});

test.each([
	["a first", "", "new-key"],
	["another", "old-key", "new-key"],
	["a cleared", "old-key", ""],
] as const)(
	"%s override saved during a Start of the same relay is the next Start's",
	async (_, before, after) => {
		const relay = { relay_server: "a", relay_account: "one" } as const;
		await save({ ...relay, relay_streamid_override: before });
		const start = await saveDuringStart(
			{ relay_server: "ceralive:a", relay_account: "ceralive:one" },
			{ relay_streamid_override: after },
		);
		// The running stream keeps the stream ID it was started with.
		expect(start.streamid).toBe(before || "key-one");
		expect((await ownStart()).slice(1)).toEqual([7000, after || "key-one"]);
	},
);

test("an override saved during a Start of the same manual receiver is the next Start's", async () => {
	await save(MANUAL);
	const start = await saveDuringStart(MANUAL, {
		relay_streamid_override: "new-key",
	});
	expect(start.streamid).toBe("live/own");
	expect((await ownStart()).slice(1)).toEqual([6000, "new-key"]);
});

test("an override a Start names wins over one saved meanwhile", async () => {
	await save(RELAY);
	const start = await saveDuringStart(
		{ ...RELAY, relay_streamid_override: "start-key" },
		{ relay_streamid_override: "new-key" },
	);
	expect(start.streamid).toBe("start-key");
	expect((await ownStart()).slice(1)).toEqual([7000, "start-key"]);
});

test.each([
	["relay", { relay_server: "b", relay_account: "one" }, [7001, "key-one"]],
	["account", { relay_server: "a", relay_account: "two" }, [7000, "key-two"]],
] as const)(
	"an override saved during a Start of another %s goes with the replaced one",
	async (_, next, expected) => {
		await save(RELAY);
		await saveDuringStart(next, { relay_streamid_override: "new-key" });
		expect((await ownStart()).slice(1)).toEqual([...expected]);
	},
);
