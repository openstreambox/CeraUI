import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

// The Start at boot on a box that has not started a stream since it booted.
// The sender reads its links from a file that only a launch writes, so on
// such a box the file is not there yet. These drive the real autoStartStream
// and the real startStream through a real session owner. The engine, the
// sender process, the config validation and the box's links are stood in for,
// and the list is written to a directory of the test's own.

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import { getConfig } from "../modules/config.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import * as netif from "../modules/network/network-interfaces.ts";
import { setup } from "../modules/setup.ts";
import * as adapterLeases from "../modules/streaming/adapter-leases.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import { setPreviewEncodeReplayTransport } from "../modules/streaming/preview-encode-replay.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import { stopFollowingNetworkChanges } from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { setStartStreamDepsForTest } from "../modules/streaming/streamloop/start-stream.ts";

const RECEIVER = "192.0.2.2";

const link = (ip: string, iface: string): BondEntry => ({
	ip,
	iface,
	linkId: mintLinkId(`ifname:${iface}`),
});

const fakeSender = {
	proc: { exited: new Promise<number>(() => {}) },
	spawnfile: "srtla_send",
	exitListeners: [],
} as unknown as StreamingProcess;

let directory = "";
let savedIps: string | undefined;
let savedConfig: RuntimeConfig;
let dispose: (() => void) | undefined;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "autostart-links-"));
	savedIps = setup.ips_file;
	// Not written: nothing has started a stream since this box booted.
	setup.ips_file = join(directory, "srtla_ips");
	savedConfig = { ...getConfig() };
	getConfig().asrc = "No audio";
	setPreviewEncodeReplayTransport(async () => {});
});

afterEach(() => {
	try {
		dispose?.();
	} finally {
		dispose = undefined;
		const config = getConfig();
		for (const key of Object.keys(config))
			delete (config as Record<string, unknown>)[key];
		Object.assign(config, savedConfig);
		setPreviewEncodeReplayTransport(null);
		setStartStreamDepsForTest(null);
		setup.ips_file = savedIps;
		rmSync(directory, { recursive: true, force: true });
	}
});

/** An idle box with one link and Start at boot on. */
function box() {
	const links = [link("192.0.2.1", "eth0")];
	// What the sender found in the list file when it was started.
	const senderRead: (string | undefined)[] = [];
	// How each Start that reached the session owner ended.
	const starts: string[] = [];
	const generations: number[] = [];
	// Whoever follows the box's networks right now.
	const followers = new Set<() => void>();
	let engine: () => Promise<void> = async () => {};
	let live = false;
	let written = 0;
	const list = () =>
		existsSync(setup.ips_file ?? "")
			? readFileSync(setup.ips_file ?? "", "utf8")
			: undefined;
	setStartStreamDepsForTest({
		getStreamingBackend: () => ({
			setBitrate: () => undefined,
			start: () => engine(),
		}),
		spawnStreamingLoop: () => {
			senderRead.push(list());
			return fakeSender;
		},
		startLinkTelemetry: () => {},
		stopLinkTelemetry: () => {},
		stopProcessAndWait: async () => {},
	});
	const session = orchestrator.createStreamSessionOrchestrator({
		createAttemptId: () => "boot-autostart",
		setStreamingStatus: (value) => {
			live = value;
		},
		getStreamingStatus: () => live,
		queryRuntime: async () => "idle",
		stopRuntime: async () => {},
	});
	const prepare = preparation.prepareSrtlaIpAddresses;
	const prepared = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockImplementation((receiver, _deps, purpose, options) =>
		// The real choice of links for the receiver, over this box's links.
		prepare(
			receiver,
			{
				isLocal: () => false,
				localList: () => [],
				bondedList: () => [...links],
				writeList: async (entries): Promise<BindMapPublication> => {
					const before = list();
					const next = entries.map((entry) => entry.ip).join("\n");
					writeFileSync(setup.ips_file ?? "", next);
					return {
						ok: true,
						generation: ++written,
						changed: before !== next,
						sidecarPath: `${setup.ips_file}.bindmap.json`,
					};
				},
			},
			purpose,
			options,
		),
	);
	const reloads = spyOn(srtla, "restartSrtla").mockResolvedValue(true);
	const closedLeases = spyOn(
		adapterLeases,
		"closeAdapterLeases",
	).mockResolvedValue(undefined);
	const warned = spyOn(logger, "warn").mockImplementation(() => {});
	const spies = [
		prepared,
		reloads,
		closedLeases,
		warned,
		spyOn(logger, "error").mockImplementation(() => {}),
		spyOn(logger, "info").mockImplementation(() => {}),
		spyOn(netif, "onNetworkInterfaceSourcesChange").mockImplementation(
			(changed) => {
				followers.add(changed);
				return () => {
					followers.delete(changed);
				};
			},
		),
		spyOn(orchestrator, "startStreamSession").mockImplementation(
			async (request) => {
				const ended = await session.start({
					...request,
					launch: (context) => {
						generations.push(context.generation);
						return request.launch(context);
					},
				});
				starts.push(ended.result);
				return ended;
			},
		),
		spyOn(orchestrator, "getStreamSessionSnapshot").mockImplementation(() =>
			session.snapshot(),
		),
		spyOn(streaming, "getIsStreaming").mockImplementation(() => live),
		spyOn(srtla, "genSrtlaIpList").mockImplementation(() =>
			links.map((entry) => entry.ip),
		),
		spyOn(srtla, "resolveSrtla").mockResolvedValue(RECEIVER),
		spyOn(streaming, "validateConfig").mockResolvedValue({
			pipeline: {
				source: "test",
				name: "Test pattern",
				description: "Test pattern",
				hardware: "generic",
				supportsAudio: false,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audio_kind: "none",
			},
			srtlaAddr: "receiver.example",
			srtlaPort: 5000,
			streamid: "test",
		}),
	];
	dispose = () => {
		for (const generation of generations)
			stopFollowingNetworkChanges(generation);
		for (const spy of spies) spy.mockRestore();
	};
	return {
		links,
		starts,
		senderRead,
		list,
		followers,
		reloads,
		closedLeases,
		prepared,
		/** What the box logged as a warning, by message. */
		warnings: () => warned.mock.calls.map(([message]) => message),
		/** The engine's answer to the Start it is given. */
		engineAnswers: (answer: () => Promise<void>) => {
			engine = answer;
		},
		autostart: () => autoStartStream(1, () => true),
		/** The network module says an address came or went. */
		networksChanged: async () => {
			for (const changed of [...followers]) changed();
			// The follower republishes behind a promise of its own.
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			await new Promise<void>((done) => setImmediate(done));
		},
	};
}

describe("the list of links at a Start at boot", () => {
	test("the Start at boot writes the list the sender is about to read", async () => {
		const b = box();
		expect(b.list()).toBeUndefined();

		await b.autostart();

		// What the device logs when the list is not there.
		expect(b.warnings()).not.toContain(
			"startStream: IP list read failed; aborting start",
		);
		expect(b.starts).toEqual(["started"]);
		expect(b.senderRead).toEqual(["192.0.2.1"]);
		expect(b.prepared.mock.calls.map(([receiver]) => receiver)).toEqual([
			RECEIVER,
		]);
	});

	test("a link that comes up after the Start at boot reaches the list, and the sender is told", async () => {
		const b = box();
		await b.autostart();
		expect(b.starts).toEqual(["started"]);
		expect(b.reloads).not.toHaveBeenCalled();

		b.links.push(link("198.51.100.4", "wwan0"));
		await b.networksChanged();

		expect(b.list()).toBe("192.0.2.1\n198.51.100.4");
		expect(b.reloads).toHaveBeenCalledTimes(1);
	});

	test("a Start at boot that the engine refuses stops following the networks", async () => {
		const b = box();
		b.engineAnswers(async () => {
			throw new StreamStartFailure({
				attemptId: "boot-autostart",
				phase: "start-rpc",
				class: "engine_internal",
				code: -32603,
				message: "refused",
				retriable: false,
			});
		});

		await b.autostart();

		expect(b.starts).toEqual(["failed"]);
		expect(b.senderRead).toEqual(["192.0.2.1"]);
		expect(b.followers.size).toBe(0);
		b.links.push(link("198.51.100.4", "wwan0"));
		await b.networksChanged();
		expect(b.list()).toBe("192.0.2.1");
	});

	test("without a link for the receiver the Start at boot fails before a sender is started", async () => {
		const b = box();
		// The link check passed, and the link was gone when the launch chose.
		b.prepared.mockImplementationOnce(async () => {
			throw new Error("no_available_network_connections");
		});

		await b.autostart();

		expect(b.starts).toEqual(["failed"]);
		expect(b.senderRead).toEqual([]);
		expect(b.list()).toBeUndefined();
		expect(b.followers.size).toBe(0);
		expect(b.closedLeases).toHaveBeenCalled();
	});
});
