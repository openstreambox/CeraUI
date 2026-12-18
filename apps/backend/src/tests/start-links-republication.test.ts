/**
 * A START WHILE THE BOND'S LINKS LIST IS REPUBLISHED.
 *
 * A launch takes the published bond record, reads the list, resolves the
 * sender's arguments and records its intent before it spawns the sender, and
 * the spawn is refused when the record is no longer the published one. While
 * a session is open the list follower republishes on every network event, and
 * a USB scan that commits with nothing about any link changed is one of them.
 *
 * The suite drives the REAL session owner, the REAL `startStream`, the REAL
 * follower and the REAL bond writer (real files in a scratch directory): only
 * the sender process and the engine are stand-ins. The racing publication is
 * made where it happens on a running device: between the record being taken
 * and the spawn.
 *
 * - a republication that changes nothing does not refuse the Start;
 * - a list that changes during the launch ends in one sender on the new list;
 * - a list that keeps changing ends in the typed failure, and says why;
 * - a relay choice that goes stale while the list is reread ends the Start;
 * - a change after the spawn still reaches the running sender.
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../helpers/logger.ts";
import { getConfig } from "../modules/config.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import * as networkInterfaces from "../modules/network/network-interfaces.ts";
import {
	getNetworkInterfaces,
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	setQueueUpdateGwHook,
} from "../modules/network/network-interfaces.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/usb-net-scan-state.ts";
import { setup } from "../modules/setup.ts";
import { closeAdapterLeases } from "../modules/streaming/adapter-leases.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	oweBindMapReload,
	resetBindMapWriter,
	whenBindMapWriterIdle,
} from "../modules/streaming/bind-map-writer.ts";
import { resetBondRowAgesForTest } from "../modules/streaming/bond-row-age.ts";
import type { Pipeline } from "../modules/streaming/pipelines.ts";
import { setPreviewEncodeReplayTransport } from "../modules/streaming/preview-encode-replay.ts";
import {
	getLastPublishedBond,
	onSrtlaListLanded,
	publishSrtlaBond,
	resetPublishedBond,
	resetSrtlaReloadForTest,
	runWithCurrentBond,
	setBondIdentityResolverForTest,
} from "../modules/streaming/srtla.ts";
import * as senderCapabilities from "../modules/streaming/srtla-capabilities.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as processRunner from "../modules/streaming/streamloop/process-runner.ts";
import {
	followNetworkChanges,
	stopFollowingNetworkChanges,
} from "../modules/streaming/streamloop/session.ts";
import { prepareSrtlaIpAddresses } from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	LAUNCH_BOND_TRIES,
	setStartStreamDepsForTest,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";
import { evidenceHarness } from "./helpers/stream-engine-evidence.ts";

const RECEIVER = "198.51.100.20";
const FIRST = { name: "eth7", ip: "192.0.2.10", mac: "02:00:00:00:00:07" };
const SECOND = { name: "eth8", ip: "203.0.113.10", mac: "02:00:00:00:00:08" };
/** A port without carrier: the netif poll names it, no row and no bond entry. */
const IDLE = "eth9";

function stanza(link: { name: string; ip: string; mac: string }): string {
	return [
		`${link.name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${link.ip}  netmask 255.255.255.0  broadcast ${link.ip.replace(/\.\d+$/, ".255")}`,
		`        ether ${link.mac}  txqueuelen 1000  (Ethernet)`,
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

/** What the netif poll publishes when these links are up. */
function poll(...links: (typeof FIRST)[]): void {
	processIfconfigOutput(links.map(stanza).join("\n\n"));
}

/** A sysfs tree with no USB device behind any name. */
const emptySysfs = {
	sysfsRoot: "/nonexistent-sysfs",
	udevDataRoot: "/nonexistent-udev",
	listDir: async () => [],
	readAttr: async () => undefined,
	resolveLink: async () => undefined,
	readLinkName: async () => undefined,
};

/** The list file as a sender reading it now would see it. */
const listOnDisk = () =>
	readFileSync(setup.ips_file ?? "", "utf8")
		.split("\n")
		.filter(Boolean);

/** Room for a slow disk under the writer's fsyncs; a quiet host needs ms. */
const PATIENT = 20_000;

async function eventually(condition: () => boolean, withinMs = 10_000) {
	const until = performance.now() + withinMs;
	while (!condition()) {
		if (performance.now() > until) throw new Error("condition not reached");
		await Bun.sleep(2);
	}
}

let directory = "";
let previousMarker: string | undefined;
let savedIps: string | undefined;
let savedBindMap: string | undefined;
let savedPreview: ReturnType<typeof getConfig>["previewEncode"];
let followed: number | undefined;
let landed = 0;
let stopCountingLandings: () => void = () => undefined;
const engines: ReturnType<typeof evidenceHarness>[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];

// A refused effect asks for a reread of the interfaces 100 ms later. The rows
// here are the fixture's: that reread must not poll the host running the suite.
let hostPolls = 0;
let hostPoll: { mockRestore(): void } | undefined;
beforeAll(() => {
	hostPoll = spyOn(networkInterfaces, "updateNetif").mockImplementation(() => {
		hostPolls++;
		return undefined;
	});
});
afterAll(async () => {
	// Rereads are coalesced into one pending timer. Ask for one more and wait
	// for it to run: none is pending when the stand-in goes.
	const before = hostPolls;
	expect(() =>
		runWithCurrentBond(
			{
				entries: [],
				publication: { ok: false, reason: "unmappable", changed: false },
			},
			() => undefined,
		),
	).toThrow(InterfaceReplacedError);
	await eventually(() => hostPolls > before);
	hostPoll?.mockRestore();
});

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "links-republication-"));
	previousMarker = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
	savedIps = setup.ips_file;
	savedBindMap = setup.bind_map_file;
	setup.ips_file = join(directory, "ips");
	setup.bind_map_file = undefined;
	savedPreview = getConfig().previewEncode;
	getConfig().previewEncode = undefined;
	setPreviewEncodeReplayTransport(async () => undefined);
	// The fixture's interface events go nowhere: no store, no log, no timers left.
	resetEventEmitterForTest({
		appendEvent: () => undefined,
		log: () => undefined,
	});
	// Fixture links resolve by name and register nothing in the identity registry.
	setBondIdentityResolverForTest((ifname) => ({
		identityKey: `ifname:${ifname}`,
		anchor: "ifname",
		linkId: mintLinkId(`ifname:${ifname}`),
		ifname,
		displayName: ifname,
	}));
	resetNetifSnapshotForTest();
	const netif = getNetworkInterfaces();
	for (const name of Object.keys(netif)) delete netif[name];
	setNetifState({});
	resetBondOptOut();
	setQueueUpdateGwHook(null);
	resetUsbNetMarkers();
	resetBondRowAgesForTest();
	resetBindMapWriter();
	// The adapter holders count generations with the writer: both start over.
	await closeAdapterLeases();
	resetPublishedBond();
	resetSrtlaReloadForTest();
	landed = 0;
	stopCountingLandings = onSrtlaListLanded(() => {
		landed++;
	});
});

afterEach(async () => {
	if (followed !== undefined) stopFollowingNetworkChanges(followed);
	followed = undefined;
	stopCountingLandings();
	await whenBindMapWriterIdle();
	processIfconfigOutput("");
	resetNetifSnapshotForTest();
	setNetifState({});
	resetUsbNetMarkers();
	resetBindMapWriter();
	await closeAdapterLeases();
	resetPublishedBond();
	resetSrtlaReloadForTest();
	resetBondRowAgesForTest();
	resetEventEmitterForTest();
	setBondIdentityResolverForTest(null);
	if (previousMarker === undefined)
		delete process.env.CERALIVE_STREAMING_MARKER;
	else process.env.CERALIVE_STREAMING_MARKER = previousMarker;
	setup.ips_file = savedIps;
	setup.bind_map_file = savedBindMap;
	getConfig().previewEncode = savedPreview;
	setPreviewEncodeReplayTransport(null);
	setStartStreamDepsForTest(null);
	for (const engine of engines.splice(0)) engine.dispose();
	await Promise.all(children.splice(0).map((child) => child.exited));
	await rm(directory, { recursive: true, force: true });
});

/** Make a network event and wait until the follower's publication is on disk. */
async function republished(event: () => unknown) {
	const before = landed;
	await event();
	await eventually(() => landed > before);
	await whenBindMapWriterIdle();
}

/**
 * A session with one link in the bond, launched the way a restored stream is:
 * the list is published, the follower is started, then `startStream` runs.
 * `beforeSpawn` runs after the launch has taken the record and read the list,
 * right before its guarded spawn; `afterSpawn` right after the spawn.
 */
async function launchWith(hooks: {
	beforeSpawn?: (attempt: number) => Promise<void>;
	afterSpawn?: () => Promise<void>;
	/** The launch's guard that the operator's relay choice still stands. */
	relaySelectionCurrent?: () => boolean;
}) {
	const spawns: { args: string[]; list: string[] }[] = [];
	const telemetryLists: string[][] = [];
	let attempts = 0;
	// The launch record's writer swallows what its observer throws: a hook that
	// fails is reported by the harness instead.
	let hookFailure: unknown;
	const engine = evidenceHarness();
	engines.push(engine);
	// A sender that takes a bind map, asked without starting a process.
	const probe = spyOn(
		senderCapabilities,
		"probeSrtlaSenderCapabilities",
	).mockResolvedValue({ bindMap: true, bindMapSchemaVersion: 1 });
	setStartStreamDepsForTest({
		getStreamingBackend: () => engine.backend,
		recordSenderIntent: async () => {
			attempts++;
			try {
				await hooks.beforeSpawn?.(attempts);
			} catch (error) {
				hookFailure ??= error;
			}
			return null;
		},
		spawnStreamingLoop: (_command, args) => {
			spawns.push({ args, list: listOnDisk() });
			const proc = Bun.spawn(["/usr/bin/true"], {
				stdin: "inherit",
				stdout: "inherit",
				stderr: "pipe",
			});
			children.push(proc);
			return { proc, spawnfile: "srtla_send", exitListeners: [] };
		},
		startLinkTelemetry: (_path, ips) => {
			telemetryLists.push(ips.filter(Boolean));
		},
		stopLinkTelemetry: () => undefined,
		stopProcessAndWait: async (sender) => {
			await sender.proc.exited;
		},
	});
	const session = createStreamSessionOrchestrator({
		...streamSessionProductionDeps,
		createAttemptId: () => "links-republication",
		setStreamingStatus: () => undefined,
		getStreamingStatus: () => false,
		setLifecycleState: () => undefined,
		queryRuntime: () => new Promise<"unknown">(() => undefined),
		stopRuntime: async () => {
			await engine.backend.confirmStop();
		},
		awaitRecovery: async () => undefined,
		recoveryPending: () => false,
		blockingMutation: () => undefined,
		admitUpdate: async () => ({ allowed: true }),
		onStreamArmed: () => undefined,
		onStreamStopped: () => undefined,
	});
	poll(FIRST);
	await prepareSrtlaIpAddresses(RECEIVER);
	const admitted = getLastPublishedBond();
	const result = await session.start({
		origin: "restoration",
		launch: async ({ attemptId, generation }) => {
			followNetworkChanges(RECEIVER, generation);
			followed = generation;
			const pipeline = {
				source: "hdmi",
				name: "Host test",
				hardware: "generic",
				description: "Host test",
				supportsAudio: false,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audio_kind: "none",
			} satisfies Pipeline;
			const launched = await startStream(
				pipeline,
				RECEIVER,
				5000,
				"test",
				{},
				attemptId,
				{
					pipeline: "hdmi",
					max_br: 8000,
					balancer: "adaptive",
					srt_latency: 2000,
				},
				acceptStartAudio(),
				undefined,
				hooks.relaySelectionCurrent,
			).catch(async (error: unknown) => {
				stopFollowingNetworkChanges(generation);
				throw error;
			});
			if (hooks.afterSpawn) await hooks.afterSpawn();
			if (!launched.success) {
				stopFollowingNetworkChanges(generation);
				throw new StreamStartFailure(
					launched.failureClass !== undefined
						? typedStartFailure(
								attemptId,
								launched.phase,
								launched.failureClass,
								launched.error,
							)
						: classifyStartFailure(launched.phase, launched.error, attemptId),
				);
			}
		},
	});
	const probes = probe.mock.calls.length;
	probe.mockRestore();
	if (hookFailure !== undefined) throw hookFailure;
	return {
		result,
		spawns,
		telemetryLists,
		admitted,
		probes,
		attempts: () => attempts,
	};
}

describe("a Start while the links list is republished", () => {
	test(
		"a publication for another receiver before spawn refuses the launch",
		async () => {
			const h = await launchWith({
				beforeSpawn: async (attempt) => {
					if (attempt !== 1) return;
					await publishSrtlaBond(
						getLastPublishedBond()?.entries ?? [],
						undefined,
						{ receiver: "192.0.2.55" },
					);
				},
			});
			expect(h.spawns).toEqual([]);
			expect(h.result).toMatchObject({
				result: "failed",
				failure: { phase: "params", code: "ip_list_write_failed" },
			});
		},
		PATIENT,
	);

	test(
		"a republication that changes nothing does not refuse the Start",
		async () => {
			let rewrites = 0;
			const h = await launchWith({
				beforeSpawn: async (attempt) => {
					if (attempt > 1) return;
					// One netif poll's worth of USB scans, with a port that has no
					// carrier: the scan commits and the follower republishes the list.
					await republished(() =>
						refreshUsbNetMarkers([FIRST.name, IDLE], emptySysfs),
					);
					rewrites++;
				},
			});
			expect(rewrites).toBe(1);
			expect(h.result).toMatchObject({ result: "started" });
			expect(h.spawns.map((spawn) => spawn.list)).toEqual([[FIRST.ip]]);
			// The record the launch admitted is still the published one.
			expect(getLastPublishedBond()).toBe(h.admitted);
			expect(h.attempts()).toBe(1);
		},
		PATIENT,
	);

	test(
		"a relay choice that goes stale while the list is reread ends the Start",
		async () => {
			let current = true;
			const h = await launchWith({
				relaySelectionCurrent: () => current,
				beforeSpawn: async (attempt) => {
					// The first read still has the operator's relay; the second does not.
					if (attempt === 1) await republished(() => poll(FIRST, SECOND));
					else current = false;
				},
			});
			expect(h.attempts()).toBe(2);
			expect(h.spawns).toEqual([]);
			expect(h.result).toMatchObject({
				result: "failed",
				failure: { phase: "params", class: "start_invalid" },
			});
		},
		PATIENT,
	);

	test(
		"a list that changes during the launch ends in one sender on the new list",
		async () => {
			const h = await launchWith({
				beforeSpawn: async (attempt) => {
					if (attempt === 1) await republished(() => poll(FIRST, SECOND));
				},
			});
			expect(h.result).toMatchObject({ result: "started" });
			// One spawn, and the list it read is the one on disk now.
			expect(h.spawns.map((spawn) => spawn.list)).toEqual([
				[FIRST.ip, SECOND.ip],
			]);
			expect(h.telemetryLists).toEqual([[FIRST.ip, SECOND.ip]]);
			expect(getLastPublishedBond()).not.toBe(h.admitted);
			expect(h.attempts()).toBe(2);
			// It is given the bind map of that list, and the sender's capabilities
			// were asked once for both reads.
			const args = h.spawns[0]?.args ?? [];
			expect(args[args.indexOf("--bind-map") + 1]).toBe(
				`${setup.ips_file}.bindmap.json`,
			);
			expect(h.probes).toBe(1);
		},
		PATIENT,
	);

	test(
		"a list that keeps changing ends in the typed failure and says why",
		async () => {
			const warn = spyOn(logger, "warn");
			try {
				const h = await launchWith({
					beforeSpawn: async (attempt) => {
						// The second link gets another address on every read.
						await republished(() =>
							poll(FIRST, { ...SECOND, ip: `203.0.113.${10 + attempt}` }),
						);
					},
				});
				expect(h.spawns).toEqual([]);
				expect(h.attempts()).toBe(LAUNCH_BOND_TRIES);
				expect(h.probes).toBe(1);
				expect(h.result).toMatchObject({
					result: "failed",
					failure: {
						phase: "start-rpc",
						class: "engine_internal",
						retriable: false,
						message: expect.stringContaining("kept changing"),
					},
				});
				expect(
					warn.mock.calls.some((call) => {
						const [message, meta] = call as unknown[];
						return (
							String(message).includes("kept changing") &&
							(meta as { tries?: number } | undefined)?.tries ===
								LAUNCH_BOND_TRIES
						);
					}),
				).toBe(true);
			} finally {
				warn.mockRestore();
			}
		},
		PATIENT,
	);

	test(
		"a change after the spawn still reaches the running sender",
		async () => {
			const signal = spyOn(processRunner, "signalSenders").mockReturnValue(1);
			try {
				const h = await launchWith({
					afterSpawn: () => republished(() => poll(FIRST, SECOND)),
				});
				expect(h.result).toMatchObject({ result: "started" });
				// The sender was spawned on the list of that moment,
				expect(h.spawns.map((spawn) => spawn.list)).toEqual([[FIRST.ip]]);
				expect(listOnDisk()).toEqual([FIRST.ip, SECOND.ip]);
				// and is told to read the new one once the launch has committed.
				await eventually(() => signal.mock.calls.length > 0);
				expect(signal.mock.calls.map(([name]) => name)).toEqual(["SIGHUP"]);
			} finally {
				signal.mockRestore();
			}
		},
		PATIENT,
	);
});

describe("the published bond record and a rewrite of the same list", () => {
	const entries = (): BondEntry[] => [
		{
			ip: FIRST.ip,
			iface: FIRST.name,
			linkId: mintLinkId(`ifname:${FIRST.name}`),
		},
	];
	/** A row check the test turns: the netdevs behind the rows, as captured. */
	const rowsCheck = () => {
		const state = { ok: true };
		const check = Object.assign(() => state.ok, { rows: () => state.ok });
		return { state, check };
	};
	const guarded = (bond: ReturnType<typeof getLastPublishedBond>) =>
		runWithCurrentBond(bond, () => "spawned");

	test("the same list written again keeps the record", async () => {
		const first = await publishSrtlaBond(entries(), undefined, {
			current: rowsCheck().check,
		});
		const record = getLastPublishedBond();
		const again = await publishSrtlaBond(entries(), undefined, {
			current: rowsCheck().check,
		});
		expect(first).toMatchObject({ ok: true, changed: true });
		expect(again).toMatchObject({ ok: true, changed: false });
		expect(getLastPublishedBond()).toBe(record);
		expect(guarded(record)).toBe("spawned");
		// Its receipt is the newest one, as a reader of the record saw it before.
		expect(record?.publication).toBe(again);
	});

	test("a kept record answers with the newest check of its rows", async () => {
		const older = rowsCheck();
		await publishSrtlaBond(entries(), undefined, { current: older.check });
		const record = getLastPublishedBond();
		// The netdev behind the row is replaced; the reread publishes the same row.
		older.state.ok = false;
		expect(() => guarded(record)).toThrow(InterfaceReplacedError);
		const newer = rowsCheck();
		await publishSrtlaBond(entries(), undefined, { current: newer.check });
		expect(getLastPublishedBond()).toBe(record);
		expect(guarded(record)).toBe("spawned");
		newer.state.ok = false;
		expect(() => guarded(record)).toThrow(InterfaceReplacedError);
	});

	test("two writes that did not land do not keep the record or adopt the newer check", async () => {
		// The IP list write never settles: both publications time out.
		const stuck = {
			ipsFile: join(directory, "ips"),
			sidecarFile: join(directory, "ips.bindmap.json"),
			deadlineMs: 25,
			writeFile: () => new Promise<void>(() => undefined),
			renameFile: async () => undefined,
			removeFile: async () => undefined,
		};
		try {
			const options = { retryDelayMs: 60_000 };
			const older = rowsCheck();
			const first = await publishSrtlaBond(entries(), stuck, {
				...options,
				current: older.check,
			});
			const record = getLastPublishedBond();
			const newer = rowsCheck();
			const second = await publishSrtlaBond(entries(), stuck, {
				...options,
				current: newer.check,
			});
			expect(first).toMatchObject({ ok: false, reason: "timed_out" });
			expect(second).toMatchObject({
				ok: false,
				reason: "timed_out",
				changed: false,
			});
			const later = getLastPublishedBond();
			expect(later).not.toBe(record);
			// The list on disk is still the one the older check covers.
			newer.state.ok = false;
			expect(guarded(later)).toBe("spawned");
			older.state.ok = false;
			expect(() => guarded(later)).toThrow(InterfaceReplacedError);
		} finally {
			// The writer would keep trying the stuck write: end its session here.
			resetBindMapWriter();
		}
	});

	test("a list that changes replaces the record, and so does an owed reload", async () => {
		await publishSrtlaBond(entries(), undefined, {
			current: rowsCheck().check,
		});
		const first = getLastPublishedBond();
		// A reload is owed (a refused or failed one): the same bytes are `changed`.
		oweBindMapReload();
		const owed = await publishSrtlaBond(entries(), undefined, {
			current: rowsCheck().check,
		});
		const second = getLastPublishedBond();
		expect(owed).toMatchObject({ ok: true, changed: true });
		expect(second).not.toBe(first);
		expect(() => guarded(first)).toThrow(InterfaceReplacedError);
		// Another row is another list.
		await publishSrtlaBond(
			[
				...entries(),
				{
					ip: SECOND.ip,
					iface: SECOND.name,
					linkId: mintLinkId(`ifname:${SECOND.name}`),
				},
			],
			undefined,
			{ current: rowsCheck().check },
		);
		expect(getLastPublishedBond()).not.toBe(second);
		expect(() => guarded(second)).toThrow(InterfaceReplacedError);
	});
});
