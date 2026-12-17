/*
  A ROAMING-MOVE MARK AND THE STREAM SESSION.

  The real `followNetworkChanges` and its adoption check, with a fake sender,
  a fake /proc and the real mark module on a fake clock. What it pins:
  - a restored stream (no general adoption check) still checks a list that
    leaves a link out for a roaming move, and only reports its adoption: the
    move's withdrawal receipt needs it (G19a);
  - a restored stream's other lists stay unchecked, as before;
  - a list the sender never adopts raises no notice and no restart there;
  - a readmission retry reloads the sender even when the list is unchanged;
  - the session's end takes its marks and readmission holds along (G21: a
    mark never outlives the session whose list it changed).
*/

import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import type { SenderStats } from "@ceraui/srtla-send/control";

import * as netif from "../modules/network/network-interfaces.ts";
import {
	applyRoamingMoveMarks,
	cancelRoamingMoveMark,
	MOVE_READMIT_RETRY_MS,
	noteRoamingDeliveryReport,
	resetRoamingMoveMarkForTest,
	roamingMoveMarkState,
	roamingReadmissionHold,
	setRoamingMoveMark,
	setRoamingMoveMarkDepsForTest,
	tickRoamingMoveMarks,
} from "../modules/network/roaming-move-mark.ts";
import type { BindMapPublication } from "../modules/streaming/bind-map-writer.ts";
import { autoRestart } from "../modules/streaming/connection-restart.ts";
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
const SESSION = "0123456789abcdef0123456789abcdef";
const MOVER = { iface: "wlan0", ip: "192.168.178.31" };
const PARTNER = { iface: "wlan1", ip: "192.168.179.32" };

type Observer = (delivered: Promise<boolean>) => void;
let observer: Observer | undefined;
let bound: string[] = [];
let reads = 0;
let hups = 0;
let shown: string[] = [];
let bond: srtla.PublishedBond | undefined;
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

function bondOf(
	entries: ReadonlyArray<{ ip: string; iface: string }>,
	generation: number,
): srtla.PublishedBond {
	return {
		entries,
		publication: {
			ok: true,
			generation,
			changed: true,
			sidecarPath: "/run/test/map.json",
		} as BindMapPublication,
	} as unknown as srtla.PublishedBond;
}

function report(links: ReadonlyArray<{ ip: string; iface: string }>): void {
	noteRoamingDeliveryReport({
		mode: "enhanced",
		delivery_report: 1,
		sender_session_id: SESSION,
		snapshot_mono_ms: clock,
		snapshot_clock: "monotonic",
		links: links.map((link, conn_id) => ({
			conn_id,
			...link,
			connected: true,
			timed_out: false,
			window: 8192,
			in_flight: 10,
			rtt_ms: 30,
			nak_count: 0,
			bitrate_bytes_per_sec: 100_000,
			base_score: 81,
			quality_multiplier: 1,
			incarnation: 1,
			payload_gate: "open",
			last_original_ack_age_ms: 50,
		})),
	} as SenderStats);
}

/** The session's refresh publishes the list the rule leaves, as `generation`. */
function publishMarked(generation: number): void {
	report([MOVER, PARTNER]);
	expect(setRoamingMoveMark(MOVER.iface)).toEqual({ ok: true });
	const decision = applyRoamingMoveMarks([MOVER, PARTNER], () => true);
	decision.settle({ ok: true, generation });
	bond = bondOf(decision.entries, generation);
	bound = decision.entries.map((entry) => entry.ip);
}

const settle = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
	observer = undefined;
	bound = [MOVER.ip, PARTNER.ip];
	reads = 0;
	hups = 0;
	shown = [];
	sourceListeners = [];
	clock = 9_000_000;
	resetRoamingMoveMarkForTest();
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
	bond = bondOf([MOVER, PARTNER], 1);
	spyOn(srtla, "getLastPublishedBond").mockImplementation(() => bond);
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
		ok: true,
		generation: 1,
		changed: false,
		sidecarPath: "bind-map.json",
	});
	spyOn(streaming, "getIsStreaming").mockImplementation(() => true);
});

afterEach(() => {
	session.stopFollowingNetworkChanges(GENERATION);
	jest.restoreAllMocks();
	session.setSenderReloadTimingForTest(null);
	staleLinkNotice.resetForTest();
	resetRoamingMoveMarkForTest();
	setRoamingMoveMarkDepsForTest(null);
});

test("a restored stream checks the adoption of a list that leaves a link out (G19a)", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	publishMarked(2);
	expect(observer).toBeDefined();
	observer?.(Promise.resolve(true));
	await settle(30);
	expect(reads).toBeGreaterThan(0);
	// The sender reports the link gone, sampled after the adoption.
	clock += 100;
	report([PARTNER]);
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		withdrawal: "withdrawn",
	});
});

test("a restored stream leaves its other lists unchecked, as before", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	bond = bondOf([MOVER, PARTNER], 2);
	observer?.(Promise.resolve(true));
	await settle(30);
	expect(reads).toBe(0);
	expect(hups).toBe(0);
});

test("a restored stream's sender that keeps the link gets no notice and no restart", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	publishMarked(2);
	// The sender keeps its socket for the mover.
	bound = [MOVER.ip, PARTNER.ip];
	const restarts = spyOn(autoRestart, "request");
	observer?.(Promise.resolve(true));
	await settle(150);
	expect(shown).toEqual([]);
	expect(restarts).not.toHaveBeenCalled();
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		withdrawal: "out",
	});
});

test("a started stream reports the adoption of a marked list too", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION, {
		checkAdoption: true,
	});
	publishMarked(2);
	observer?.(Promise.resolve(true));
	await settle(30);
	clock += 100;
	report([PARTNER]);
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		withdrawal: "withdrawn",
	});
});

test("a readmission retry reloads the sender with an unchanged list", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	const reloads = spyOn(srtla, "restartSrtla").mockImplementation(() =>
		Promise.resolve(true),
	);
	const refresh = async () => {
		for (const listener of [...sourceListeners]) listener();
		await settle(20);
	};
	publishMarked(2);
	await refresh();
	expect(reloads).toHaveBeenCalledTimes(0);
	// The mark ends: the link goes back, and the sender must bind it again.
	cancelRoamingMoveMark(MOVER.iface);
	await refresh();
	expect(reloads).toHaveBeenCalledTimes(1);
	await refresh();
	expect(reloads).toHaveBeenCalledTimes(1);
	// Not back yet after 5 s: the retry reloads it again, list unchanged.
	clock += MOVE_READMIT_RETRY_MS;
	tickRoamingMoveMarks();
	await refresh();
	expect(reloads).toHaveBeenCalledTimes(2);
});

test("the session's end takes its readmission holds along", () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	publishMarked(2);
	cancelRoamingMoveMark(MOVER.iface);
	expect(roamingReadmissionHold()).toBe(true);
	session.stopFollowingNetworkChanges(GENERATION);
	expect(roamingReadmissionHold()).toBe(false);
});

test("the session's end takes its marks along", () => {
	session.followNetworkChanges("203.0.113.1", GENERATION);
	publishMarked(2);
	session.stopFollowingNetworkChanges(GENERATION);
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		reason: "session-ended",
	});
	expect(roamingReadmissionHold()).toBe(false);
	expect(setRoamingMoveMark(PARTNER.iface)).toEqual({
		ok: false,
		reason: "no-session",
	});
});

test("the adoption check signals no retry while a published mark no longer holds (G19)", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION, {
		checkAdoption: true,
	});
	publishMarked(2);
	// The sender has not adopted the list yet: the check would signal again.
	bound = [MOVER.ip, PARTNER.ip];
	// Meanwhile the survivor's evidence runs out.
	clock += 2_000;
	observer?.(Promise.resolve(true));
	await settle(150);
	expect(hups).toBe(0);
	expect(roamingMoveMarkState(MOVER.iface)).toMatchObject({
		reason: "survivor-lost",
	});
});

test("the adoption check signals no retry after the mark ended, until the list with the link is written (G19)", async () => {
	session.followNetworkChanges("203.0.113.1", GENERATION, {
		checkAdoption: true,
	});
	publishMarked(2);
	// The sender has not adopted the list yet: the check would signal again.
	bound = [MOVER.ip, PARTNER.ip];
	// The mark ends; the list that puts the link back is not written yet.
	cancelRoamingMoveMark(MOVER.iface);
	observer?.(Promise.resolve(true));
	await settle(150);
	expect(hups).toBe(0);
});
