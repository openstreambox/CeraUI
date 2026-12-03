/*
  THE LIST THE SENDER WORKS WITH, AND THE STREAM SESSION.

  The real list writer, the hook that tells of every list on disk, the real
  `followNetworkChanges` and its adoption check, with files in memory, a fake
  sender, a fake /proc and fake timers. What it pins:
  - a started stream repeats its adoption check's result for every list;
  - a restored stream, which checks no ordinary list, takes a report sampled
    after the delivered reload instead, and still checks nothing more;
  - a list the sender never takes, or a reload that was refused, stays pending;
  - a queued refresh is pending until it is done;
  - the session's end takes it along.
*/

import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";

import * as netif from "../modules/network/network-interfaces.ts";
import {
	listAdoption,
	resetListAdoptionForTest,
} from "../modules/network/roaming-list-adoption.ts";
import {
	resetRoamingMoveMarkForTest,
	setRoamingMoveMarkDepsForTest,
} from "../modules/network/roaming-move-mark.ts";
import {
	type BindMapWriterDeps,
	resetBindMapWriter,
} from "../modules/streaming/bind-map-writer.ts";
import * as sockets from "../modules/streaming/sender-sockets.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { staleLinkNotice } from "../modules/streaming/stale-link-notice.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { srtlaSendExec } from "../modules/streaming/streamloop/exec-paths.ts";
import * as runner from "../modules/streaming/streamloop/process-runner.ts";
import * as session from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as notifications from "../modules/ui/notifications.ts";

const GENERATION = 9120;
const IPS = "/test/ips";
const MOVER = { iface: "wlan0", ip: "192.168.178.31" };
const PARTNER = { iface: "wlan1", ip: "192.168.179.32" };

type Observer = (delivered: Promise<boolean>) => void;
let observer: Observer | undefined;
let bound: string[] = [];
let reads = 0;
let hups = 0;
let shown: string[] = [];
let sourceListeners: Array<() => void> = [];
let clock = 9_000_000;

const fakeSender = {
	spawnfile: srtlaSendExec,
	proc: {
		pid: 515151,
		kill: (signal: string) => {
			if (signal === "SIGHUP") hups++;
		},
		exited: new Promise<number>(() => undefined),
	},
	exitListeners: [],
} as unknown as runner.StreamingProcess;

/** The writer's files. */
function memoryFiles(): BindMapWriterDeps {
	const files = new Map<string, string>();
	return {
		ipsFile: IPS,
		sidecarFile: "/test/map",
		writeFile: async (path, bytes) => void files.set(path, bytes),
		renameFile: async (from, to) => {
			files.set(to, files.get(from) ?? "");
			files.delete(from);
		},
		removeFile: async (path) => void files.delete(path),
	};
}
let files = memoryFiles();

/** A list is written. The rows are synthetic, so no netdev is replaced. */
async function write(
	entries: ReadonlyArray<{ ip: string; iface: string }>,
): Promise<void> {
	const { changed } = await srtla.publishSrtlaBond(entries, files, {
		isStreaming: async () => false,
		current: Object.assign(() => true, { rows: () => true }),
		registerBond: () => undefined,
	});
	expect(changed).toBe(true);
}

/** A sender report sampled now. */
const report = (
	links: ReadonlyArray<{ ip: string; iface: string }> = [MOVER, PARTNER],
) => ({ sampledMs: clock, links });

/** A list reaches disk, and its reload is sent. */
async function publish(
	entries: ReadonlyArray<{ ip: string; iface: string }>,
	delivered: Promise<boolean> = Promise.resolve(true),
): Promise<void> {
	await write(entries);
	observer?.(delivered);
}

/** The timers run, and what they start. */
async function settle(ms: number): Promise<void> {
	for (let at = 0; at <= ms; at += 5) {
		for (let n = 0; n < 50; n++) await Promise.resolve();
		jest.advanceTimersByTime(5);
	}
}

beforeEach(async () => {
	jest.useFakeTimers();
	observer = undefined;
	bound = [MOVER.ip, PARTNER.ip];
	reads = 0;
	hups = 0;
	shown = [];
	sourceListeners = [];
	clock = 9_000_000;
	resetRoamingMoveMarkForTest();
	resetListAdoptionForTest(() => clock);
	setRoamingMoveMarkDepsForTest({
		now: () => clock,
		setInterval: () => 1,
		clearInterval: () => undefined,
	});
	staleLinkNotice.resetForTest();
	session.setSenderReloadTimingForTest({
		windowMs: 60,
		pollMs: 5,
		carryWindowMs: 100,
	});
	resetBindMapWriter();
	srtla.resetPublishedBond();
	srtla.resetSrtlaReloadForTest();
	files = memoryFiles();
	await write([MOVER, PARTNER]);
	spyOn(srtla, "observeSenderReload").mockImplementation((next) => {
		observer = next;
		return () => {
			if (observer === next) observer = undefined;
		};
	});
	spyOn(srtla, "restartSrtla").mockImplementation(() => Promise.resolve(true));
	spyOn(runner, "getStreamingProcesses").mockImplementation(() => [fakeSender]);
	spyOn(sockets, "senderSocketSources").mockImplementation(async () => {
		reads++;
		return [...bound];
	});
	spyOn(netif, "onNetworkInterfaceSourcesChange").mockImplementation(
		(listener) => {
			sourceListeners.push(listener);
			return () => {
				sourceListeners = sourceListeners.filter((l) => l !== listener);
			};
		},
	);
	spyOn(notifications, "notificationBroadcast").mockImplementation((name) => {
		shown.push(name);
	});
	spyOn(preparation, "prepareSrtlaIpAddresses").mockResolvedValue({
		changed: false,
	} as never);
	spyOn(streaming, "getIsStreaming").mockImplementation(() => true);
});

afterEach(() => {
	session.stopFollowingNetworkChanges(GENERATION);
	jest.restoreAllMocks();
	session.setSenderReloadTimingForTest(null);
	staleLinkNotice.resetForTest();
	resetRoamingMoveMarkForTest();
	resetListAdoptionForTest();
	setRoamingMoveMarkDepsForTest(null);
	resetBindMapWriter();
	srtla.resetPublishedBond();
	srtla.resetSrtlaReloadForTest();
	jest.useRealTimers();
});

const started = () =>
	session.followNetworkChanges("203.0.113.1", GENERATION, {
		checkAdoption: true,
	});
const restored = () => session.followNetworkChanges("203.0.113.1", GENERATION);

test("a started stream repeats the check's result for an ordinary list", async () => {
	started();
	const first = clock;
	clock += 10;
	expect(listAdoption(report())).toEqual({ adoptedMs: first, pending: false });
	bound = [PARTNER.ip];
	await publish([PARTNER]);
	clock += 1_000;
	// The report alone is not the check's result.
	expect(listAdoption(report([PARTNER])).pending).toBe(true);
	await settle(30);
	expect(listAdoption(report([PARTNER]))).toEqual({
		adoptedMs: clock,
		pending: false,
	});
});

test("a started stream's sender that keeps the old links leaves the list pending", async () => {
	started();
	await publish([PARTNER]);
	await settle(150);
	clock += 1_000;
	expect(listAdoption(report([PARTNER])).pending).toBe(true);
});

test("a restored stream takes a report sampled after the delivered reload, and checks nothing", async () => {
	restored();
	await publish([PARTNER]);
	await settle(10);
	expect(listAdoption(report([PARTNER])).pending).toBe(true);
	const delivered = clock;
	clock += 1;
	expect(listAdoption(report()).pending).toBe(true);
	expect(listAdoption(report([PARTNER]))).toEqual({
		adoptedMs: delivered,
		pending: false,
	});
	expect(reads).toBe(0);
	expect(hups).toBe(0);
	expect(shown).toEqual([]);
});

test("a reload that was refused, or failed, proves nothing", async () => {
	restored();
	await publish([PARTNER], Promise.resolve(false));
	await settle(10);
	clock += 1_000;
	expect(listAdoption(report([PARTNER])).pending).toBe(true);
	await publish([MOVER], Promise.reject(new Error("no sender")));
	await settle(10);
	clock += 1_000;
	expect(listAdoption(report([MOVER])).pending).toBe(true);
});

test("a delivery that arrives after a newer list proves nothing about it", async () => {
	restored();
	const late = Promise.withResolvers<boolean>();
	await publish([PARTNER], late.promise);
	await write([MOVER, PARTNER]);
	late.resolve(true);
	await settle(10);
	clock += 1_000;
	expect(listAdoption(report()).pending).toBe(true);
});

test("a refresh in flight is pending until it is done", async () => {
	restored();
	clock += 10;
	expect(listAdoption(report()).pending).toBe(false);
	const write = Promise.withResolvers<never>();
	spyOn(preparation, "prepareSrtlaIpAddresses").mockReturnValue(write.promise);
	for (const listener of sourceListeners) listener();
	expect(listAdoption(report()).pending).toBe(true);
	write.resolve({ changed: false } as never);
	await settle(10);
	expect(listAdoption(report()).pending).toBe(false);
});

test("a refresh that failed is not pending for ever", async () => {
	restored();
	clock += 10;
	spyOn(preparation, "prepareSrtlaIpAddresses").mockRejectedValue(
		new Error("no list"),
	);
	for (const listener of sourceListeners) listener();
	expect(listAdoption(report()).pending).toBe(true);
	await settle(10);
	expect(listAdoption(report()).pending).toBe(false);
});

test("the session's end takes it along, and a late delivery changes nothing", async () => {
	restored();
	clock += 10;
	expect(listAdoption(report()).pending).toBe(false);
	session.stopFollowingNetworkChanges(GENERATION);
	expect(listAdoption(report())).toEqual({ adoptedMs: null, pending: true });
	restored();
	const late = Promise.withResolvers<boolean>();
	await publish([PARTNER], late.promise);
	session.stopFollowingNetworkChanges(GENERATION);
	late.resolve(true);
	await settle(10);
	clock += 1_000;
	expect(listAdoption(report([PARTNER]))).toEqual({
		adoptedMs: null,
		pending: true,
	});
});
