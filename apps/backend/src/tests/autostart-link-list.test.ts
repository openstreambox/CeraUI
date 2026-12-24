import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

// The Start at boot on a box that has not started a stream since it booted.
// The sender reads its links from a file that nothing has written on such a
// box: a launch does, before it spawns the sender. These drive the real
// autoStartStream and the real startStream through a real session owner. The
// engine, the sender process, the config validation, the box's links and the
// file write of the list are test doubles, and the list goes to a directory
// of the test's own.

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
import {
	type LaunchedCapture,
	pinLaunchedCapture,
	pinnedLaunchedCapture,
} from "../modules/streaming/armed-stream-marker.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import { setPreviewEncodeReplayTransport } from "../modules/streaming/preview-encode-replay.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import type { EndedStart } from "../modules/streaming/start-without-input.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import * as streamloop from "../modules/streaming/streamloop/session.ts";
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
let savedCapture: LaunchedCapture | undefined;
let dispose: (() => void) | undefined;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "autostart-links-"));
	savedIps = setup.ips_file;
	// Not written: nothing has started a stream since this box booted.
	setup.ips_file = join(directory, "srtla_ips");
	savedConfig = { ...getConfig() };
	savedCapture = pinnedLaunchedCapture();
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
		// A launch that reached the engine pinned the capture it started.
		pinLaunchedCapture(savedCapture);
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
	const endings: EndedStart[] = [];
	const generations: number[] = [];
	// Whoever follows the box's networks right now.
	const followers = new Set<() => unknown>();
	let engine: () => Promise<void> = async () => {};
	let resolved: () => Promise<string> = async () => RECEIVER;
	let engineStop: () => Promise<void> = async () => {};
	let live = false;
	let written = 0;
	const list = () =>
		existsSync(setup.ips_file ?? "")
			? readFileSync(setup.ips_file ?? "", "utf8")
			: undefined;
	// The file write of the list, as the writer reports it.
	let writer = async (
		entries: readonly BondEntry[],
	): Promise<BindMapPublication> => {
		const before = list();
		const next = entries.map((entry) => entry.ip).join("\n");
		writeFileSync(setup.ips_file ?? "", next);
		return {
			ok: true,
			generation: ++written,
			changed: before !== next,
			sidecarPath: `${setup.ips_file}.bindmap.json`,
		};
	};
	setStartStreamDepsForTest({
		// The sender's record would name this test's directory after it is gone.
		recordSenderIntent: async () => null,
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
		stopRuntime: () => engineStop(),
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
				writeList: (entries) => writer(entries),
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
	// The real follower, watched for how the launch asks for it.
	const followed = spyOn(streamloop, "followNetworkChanges");
	const spies = [
		prepared,
		reloads,
		closedLeases,
		warned,
		followed,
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
				endings.push(ended);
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
		spyOn(srtla, "resolveSrtla").mockImplementation(() => resolved()),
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
			streamloop.stopFollowingNetworkChanges(generation);
		for (const spy of spies) spy.mockRestore();
	};
	return {
		links,
		starts,
		senderRead,
		list,
		endings,
		generations,
		followers,
		followed,
		reloads,
		closedLeases,
		prepared,
		/** What the box logged as a warning, by message. */
		warnings: () => warned.mock.calls.map(([message]) => message),
		/** The engine's answer to the Start it is given. */
		engineAnswers: (answer: () => Promise<void>) => {
			engine = answer;
		},
		/** What stopping the engine does for a Stop. */
		engineStops: (answer: () => Promise<void>) => {
			engineStop = answer;
		},
		/** The lookup of the receiver's address. */
		receiverResolves: (answer: () => Promise<string>) => {
			resolved = answer;
		},
		/** The file write of the list, in place of the one that succeeds. */
		listWrites: (
			answer: (
				write: () => Promise<BindMapPublication>,
			) => Promise<BindMapPublication>,
		) => {
			const write = writer;
			writer = (entries) => answer(() => write(entries));
		},
		autostart: () => autoStartStream(1, () => true),
		operatorStops: () => session.stop("operator"),
		/** The network module says an address came or went. */
		networksChanged: async () => {
			// Each follower answers with the republication it started.
			await Promise.all([...followers].map((changed) => changed()));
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

	test("the Start at boot follows the networks with the check that the sender adopts each list", async () => {
		const b = box();

		await b.autostart();

		expect(b.starts).toEqual(["started"]);
		expect(b.followed.mock.calls).toEqual([
			[RECEIVER, b.generations[0], { checkAdoption: true }],
		]);
	});

	test("a link that comes up after the Start at boot reaches the list, and the sender is asked to reload it", async () => {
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
		// The reconnect window would follow them next, to try this Start again.
		getConfig().auto_reconnect = false;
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
		expect(b.closedLeases).toHaveBeenCalledTimes(1);
		b.links.push(link("198.51.100.4", "wwan0"));
		await b.networksChanged();
		expect(b.list()).toBe("192.0.2.1");
	});

	test("Start at boot refuses a failed publication instead of using an old IP list", async () => {
		const b = box();
		writeFileSync(setup.ips_file ?? "", "198.51.100.4");
		// The writer answers that the list did not reach the disk.
		b.listWrites(async () => ({
			ok: false,
			reason: "ips_write_failed",
			changed: false,
		}));

		await b.autostart();

		expect(b.starts).toEqual(["failed"]);
		expect(b.endings[0]?.failure).toMatchObject({
			phase: "params",
			code: "ip_list_write_failed",
			retriable: false,
		});
		expect(b.senderRead).toEqual([]);
		expect(b.followed).not.toHaveBeenCalled();
		expect(b.followers.size).toBe(0);
		expect(b.closedLeases).toHaveBeenCalledTimes(1);
	});

	test("an operator Stop while the receiver is looked up: no list is written and nothing follows the networks", async () => {
		const b = box();
		const lookup = Promise.withResolvers<string>();
		const asked = Promise.withResolvers<void>();
		b.receiverResolves(() => {
			asked.resolve();
			return lookup.promise;
		});

		const starting = b.autostart();
		await asked.promise;
		const stopping = b.operatorStops();
		lookup.resolve(RECEIVER);
		await Promise.all([starting, stopping]);

		expect(b.starts).toEqual(["cancelled"]);
		expect(b.prepared).not.toHaveBeenCalled();
		expect(b.list()).toBeUndefined();
		expect(b.followed).not.toHaveBeenCalled();
		expect(b.senderRead).toEqual([]);
	});

	test("an operator Stop while the list is written: nothing follows the networks and the adapter holders are closed", async () => {
		const b = box();
		const landed = Promise.withResolvers<void>();
		const writing = Promise.withResolvers<void>();
		b.listWrites(async (write) => {
			const publication = await write();
			writing.resolve();
			await landed.promise;
			return publication;
		});

		const starting = b.autostart();
		await writing.promise;
		const stopping = b.operatorStops();
		landed.resolve();
		await Promise.all([starting, stopping]);

		expect(b.starts).toEqual(["cancelled"]);
		expect(b.followed).not.toHaveBeenCalled();
		expect(b.followers.size).toBe(0);
		expect(b.closedLeases).toHaveBeenCalledTimes(1);
		expect(b.senderRead).toEqual([]);
	});

	test("an operator Stop that retired the session leaves the adapter holders to it", async () => {
		const b = box();
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		b.engineAnswers(() => {
			asked.resolve();
			return answer.promise;
		});
		// As the session's own retirement does once the engine has stopped.
		b.engineStops(async () => {
			for (const generation of b.generations)
				streamloop.stopFollowingNetworkChanges(generation);
		});

		const starting = b.autostart();
		await asked.promise;
		const stopping = b.operatorStops();
		// The Stop ends the Start the engine was given.
		answer.reject(new Error("start interrupted by stop"));
		await Promise.all([starting, stopping]);

		expect(b.starts).toEqual(["cancelled"]);
		expect(b.followers.size).toBe(0);
		// The holders open by now are not this launch's to close.
		expect(b.closedLeases).not.toHaveBeenCalled();
	});

	test("without a link for the receiver the Start at boot fails before a sender is started", async () => {
		// The reconnect window would follow the networks next.
		getConfig().auto_reconnect = false;
		const b = box();
		// The link check passed, and the link was gone when the launch chose.
		b.prepared.mockImplementationOnce(async () => {
			throw new Error("no_available_network_connections");
		});

		await b.autostart();

		expect(b.starts).toEqual(["failed"]);
		// A failure of the setup, not of the engine's Start.
		expect(b.endings[0]?.failure?.phase).toBe("params");
		expect(b.senderRead).toEqual([]);
		expect(b.list()).toBeUndefined();
		expect(b.followed).not.toHaveBeenCalled();
		expect(b.closedLeases).toHaveBeenCalledTimes(1);
	});
});
