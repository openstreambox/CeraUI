/*
 * A settings save whose write fails changes nothing: the live config that the
 * next Start, a reconnect or any later save reads is what it was before.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StreamingConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";

import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { bitratePreferenceToken } from "../modules/streaming/encoder.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import { broadcastConfig } from "../rpc/config-broadcast.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

let dir: string;
let file: string;
let priorPath: string;
let priorConfig: Record<string, unknown>;

const live = () => getConfig() as Record<string, unknown>;
const onDisk = () => JSON.parse(readFileSync(file, "utf8"));

function replaceLive(next: Record<string, unknown>): void {
	const config = live();
	for (const key of Object.keys(config)) delete config[key];
	Object.assign(config, next);
}

function save(input: StreamingConfigInput) {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	const context: RPCContext = {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
	return call(setConfigProcedure, input, { context });
}

/** The target is a directory, so the atomic write refuses it. */
async function failedSave(input: StreamingConfigInput): Promise<void> {
	setConfigFilePath(dir);
	try {
		await expect(save(input)).rejects.toThrow();
	} finally {
		setConfigFilePath(file);
	}
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "config-save-rollback-"));
	file = join(dir, "config.json");
	priorPath = getConfigFilePath();
	priorConfig = { ...live() };
	setConfigFilePath(file);
	replaceLive({
		relay_server: "relay-1",
		relay_account: "account-1",
		srt_latency: 2000,
		max_br: 5000,
		delay: 0,
	});
	saveConfig();
});

afterEach(() => {
	setConfigFilePath(priorPath);
	replaceLive(priorConfig);
	rmSync(dir, { recursive: true, force: true });
	// Forget the keys these saves told clients.
	broadcastConfig({});
});

describe("streaming.setConfig with a write that fails", () => {
	const CHANGE: StreamingConfigInput = {
		srtla_addr: "receiver.example",
		srtla_port: 5000,
		srt_streamid: "stream-b",
		srt_latency: 3000,
		max_br: 7000,
		delay: 120,
	};

	test("leaves the live settings and the file as they were", async () => {
		const before = structuredClone(live());
		const saved = onDisk();

		await failedSave(CHANGE);

		expect(live()).toEqual(before);
		// The manual address was never set, so it is absent again, not undefined.
		expect(Object.keys(live()).sort()).toEqual(Object.keys(before).sort());
		expect(onDisk()).toEqual(saved);
	});

	test("a later save of something else does not write the refused settings", async () => {
		await failedSave(CHANGE);

		expect(await save({ srt_latency: 2500 })).toMatchObject({ success: true });

		expect(onDisk()).toMatchObject({
			relay_server: "relay-1",
			relay_account: "account-1",
			srt_latency: 2500,
			max_br: 5000,
			delay: 0,
		});
		expect(onDisk()).not.toHaveProperty("srtla_addr");
		expect(onDisk()).not.toHaveProperty("srt_streamid");
	});

	test("clients are not told the refused settings", async () => {
		const received: string[] = [];
		const client = {
			data: { isAuthenticated: true, lastActive: Date.now() },
			send: (message: string) => received.push(message),
		} as unknown as AppWebSocket;
		addClient(client);
		try {
			await failedSave(CHANGE);
			await Bun.sleep(0);
		} finally {
			removeClient(client);
		}
		expect(received.join("\n")).not.toContain("receiver.example");
	});

	test("does not outrank a Start that is still in progress", async () => {
		const start = acceptStartAudio({ delay: 80 });
		const bitrate = bitratePreferenceToken(getConfig());

		await failedSave(CHANGE);

		expect(start.unsaved()).toMatchObject({ delay: 80 });
		expect(bitratePreferenceToken(getConfig())).toBe(bitrate);
	});

	test("the same save goes through once the file can be written", async () => {
		const start = acceptStartAudio({ delay: 80 });
		const bitrate = bitratePreferenceToken(getConfig());
		await failedSave(CHANGE);

		expect(await save(CHANGE)).toMatchObject({ success: true });

		expect(onDisk()).toMatchObject(CHANGE);
		expect(onDisk()).not.toHaveProperty("relay_server");
		expect(live()).toMatchObject(CHANGE);
		expect(start.unsaved()).not.toHaveProperty("delay");
		expect(bitratePreferenceToken(getConfig())).not.toBe(bitrate);
	});
});
