/**
 * A sender that has just started has no active link yet. That is not an outage.
 *
 * Seen on two boards: a heartbeat that fell into the first second after
 * `stream_started` read "1 link listed, 0 active" from a sender that was still
 * registering, raised "All bonded links are down. Your stream can't send data
 * until a link recovers." and wrote `bond_all_links_down` to the device log.
 * The next heartbeat cleared it with "Bonded links recovered." Nothing had
 * been down.
 *
 * These tests drive the real path: link telemetry fed through the control
 * subscription, the health rollup, and the heartbeat's own
 * `broadcastHealthIfChanged`.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SenderCapabilityDocument } from "@ceraui/srtla-send";
import type { TelemetryControlClient } from "@ceraui/srtla-send/control";
import type { Telemetry } from "@ceraui/srtla-send/telemetry";

import { SRTLA_REGISTRATION_GRACE_MS } from "../modules/streaming/constants.ts";
import {
	broadcastHealthIfChanged,
	clearStreamProcessExit,
	resetHealthBroadcastState,
} from "../modules/streaming/health.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
	buildLinkTelemetry,
	setControlClientFactoryForTest,
	setIfaceResolverForTest,
	setMockLinkTelemetryProvider,
	setTelemetryClockForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { setIdleStateFilePathForTest } from "../modules/system/idle-state.ts";
import { networkEventsFixture } from "./events-network-fixture.ts";

const DOWN_NOTICE = {
	name: "all-links-down",
	type: "error",
	key: "notifications.allLinksDown",
};
const RECOVERED_NOTICE = {
	name: "all-links-down-recovered",
	type: "success",
	key: "notifications.linksRecovered",
};
const DOWN_EVENT = { code: "bond_all_links_down", params: { linkCount: 1 } };
const RECOVERED_EVENT = {
	code: "bond_links_recovered",
	params: { linkCount: 1 },
};

const LISTED_LINK = {
	conn_id: "0",
	rtt_ms: 0,
	nak_count: 0,
	weight_percent: 100,
	window: 20_000,
	in_flight: 0,
	bitrate_bps: 0,
};

/** Milliseconds since the sender was launched. */
let sinceLaunch = 0;
const WALL_EPOCH = 1_800_000_000_000;

/**
 * A stream whose sender was launched just now, with one listed link. `report`
 * is one `stats.update` from the sender; `heartbeat` is one heartbeat tick.
 */
async function startedStream() {
	const events = networkEventsFixture();
	const notices: Array<{ name: string; type: string; key?: string }> = [];
	const removed: string[] = [];
	setLifecycleIndicatorDepsForTest({
		notify: (name, type, _msg, _dur, _persistent, _dismissable, _authed, key) =>
			notices.push({ name, type, ...(key === undefined ? {} : { key }) }),
		removeNotification: (name) => {
			removed.push(name);
		},
	});

	let push:
		| ((
				s: Telemetry | null,
				activeLinks?: number,
				timedOutLinks?: number,
		  ) => void)
		| undefined;
	let subscribed = Promise.withResolvers<void>();
	const client: TelemetryControlClient = {
		getCapabilities: async (): Promise<SenderCapabilityDocument> => ({
			schema_version: 1,
			binary: "srtla_send",
			version: "4.1.0",
			capabilities: {
				bind_map: true,
				stats_file: true,
				dry_run: true,
				control_socket_jsonrpc: true,
				conn_timeout_ms: true,
				modes: ["classic"],
			},
			methods: ["subscribe", "unsubscribe"],
		}),
		subscribeStats: (onEvent) => {
			push = onEvent;
			subscribed.resolve();
			return () => {
				push = undefined;
			};
		},
		close: () => {},
	};
	setControlClientFactoryForTest(async () => client);
	/** Launch a sender. A second call replaces the running one, as a restart does. */
	const launch = async () => {
		subscribed = Promise.withResolvers<void>();
		startLinkTelemetry("/nonexistent/ceralive-test/stats.json", ["192.0.2.1"], {
			watch: () => ({ stop: () => {} }),
			controlSocket: "/nonexistent/ceralive-test/control.sock",
		});
		await subscribed.promise;
	};
	await launch();

	return {
		notices,
		removed,
		relaunch: launch,
		/**
		 * The sender's 1 Hz report: one listed link, `active` of them connected,
		 * or no link listed at all. A link that had registered and went away is
		 * one the sender reports as timed out.
		 */
		report(active: 0 | 1, listed: 0 | 1 = 1, timedOut: 0 | 1 = 0) {
			push?.(
				{
					schema_version: 1,
					last_updated_ms: WALL_EPOCH + sinceLaunch,
					connections: listed === 1 ? [LISTED_LINK] : [],
				},
				active,
				timedOut,
			);
		},
		heartbeat: () => broadcastHealthIfChanged(),
		/** Device-log events, after the emitter's coalescing window has closed. */
		events() {
			events.advance();
			return events.events();
		},
	};
}

beforeEach(() => {
	sinceLaunch = 0;
	stopLinkTelemetry();
	setMockLinkTelemetryProvider(null);
	setIfaceResolverForTest(() => "eth0");
	setTelemetryClockForTest(() => WALL_EPOCH + sinceLaunch);
	resetHealthBroadcastState();
	clearStreamProcessExit();
	updateStatus(true);
});

afterEach(() => {
	stopLinkTelemetry();
	updateStatus(false);
	// Ending the stream stamped a real-clock end time; do not leave it behind.
	setIdleStateFilePathForTest(null);
	setControlClientFactoryForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	setIfaceResolverForTest(null);
	setTelemetryClockForTest(null);
	resetHealthBroadcastState();
});

test("a heartbeat in the sender's first seconds raises no all-links-down alarm, and no recovery follows", async () => {
	const stream = await startedStream();

	// The sender lists its link and has not registered it yet.
	sinceLaunch = 1_500;
	stream.report(0);
	const settling = stream.heartbeat();

	expect(stream.notices).toEqual([]);
	expect(settling.reason).toBeUndefined();
	expect(settling.state).toBe("unknown");
	expect(settling.bond).toEqual({
		linkCount: 1,
		activeLinks: 0,
		activity_unknown: true,
	});
	// The page's own all-links-down band reads this field.
	expect(buildLinkTelemetry()).toMatchObject({ links: [{ iface: "eth0" }] });
	expect(buildLinkTelemetry()).not.toHaveProperty("active_links");

	// Registration completes; the next heartbeat sees the link.
	sinceLaunch = 2_500;
	stream.report(1);
	sinceLaunch = 6_500;
	stream.report(1);
	const live = stream.heartbeat();

	expect(live.state).toBe("healthy");
	expect(live.bond).toEqual({ linkCount: 1, activeLinks: 1 });
	// No alarm was shown, so nothing recovered.
	expect(stream.notices).toEqual([]);
	expect(stream.removed).toEqual([]);
	expect(stream.events()).toEqual([]);
});

test("a sender that brings no link up within its settling time is reported", async () => {
	const stream = await startedStream();

	sinceLaunch = SRTLA_REGISTRATION_GRACE_MS - 1;
	stream.report(0);
	stream.heartbeat();
	expect(stream.notices).toEqual([]);

	// The bound passes between two reports: the zero the sender sent a
	// millisecond ago is now a verdict, with no further report needed.
	sinceLaunch = SRTLA_REGISTRATION_GRACE_MS;
	const down = stream.heartbeat();

	expect(stream.notices).toMatchObject([DOWN_NOTICE]);
	expect(down.state).toBe("degraded");
	expect(down.reason?.component).toBe("links");
	expect(down.bond).toEqual({ linkCount: 1, activeLinks: 0 });
	expect(buildLinkTelemetry()).toMatchObject({ active_links: 0 });

	// The alarm was shown, so the link coming up is a recovery.
	sinceLaunch = SRTLA_REGISTRATION_GRACE_MS + 5_000;
	stream.report(1);
	stream.heartbeat();
	expect(stream.notices).toMatchObject([DOWN_NOTICE, RECOVERED_NOTICE]);
	expect(stream.removed).toEqual(["all-links-down"]);
	// The emitter holds a recovery to the end of its window and counts it.
	expect(stream.events()).toEqual([
		DOWN_EVENT,
		{ ...RECOVERED_EVENT, suppressed: 1 },
	]);
});

test("losing every link after one was active alarms at once, inside the settling time", async () => {
	const stream = await startedStream();

	sinceLaunch = 2_500;
	stream.report(1);
	expect(stream.heartbeat().state).toBe("healthy");

	// One second later the only link is gone: no settling time applies.
	sinceLaunch = 3_500;
	stream.report(0, 1, 1);
	const down = stream.heartbeat();

	expect(stream.notices).toMatchObject([DOWN_NOTICE]);
	expect(down.state).toBe("degraded");
	expect(down.reason).toEqual({
		component: "links",
		detail: "All 1 link down \u2014 no data can be sent",
	});
	expect(stream.events()).toEqual([DOWN_EVENT]);
});

test("a sender that replaces a running one gets its own settling time and inherits no active link", async () => {
	const stream = await startedStream();
	sinceLaunch = 2_500;
	stream.report(1);
	stream.heartbeat();

	// The stream is restarted: a new sender takes over, registering from scratch.
	sinceLaunch = 60_000;
	await stream.relaunch();
	sinceLaunch = 61_500;
	stream.report(0);
	stream.heartbeat();
	expect(stream.notices).toEqual([]);

	// No link by the end of its own settling time is an outage.
	sinceLaunch = 60_000 + SRTLA_REGISTRATION_GRACE_MS - 1;
	stream.report(0);
	stream.heartbeat();
	expect(stream.notices).toEqual([]);
	sinceLaunch = 60_000 + SRTLA_REGISTRATION_GRACE_MS;
	stream.heartbeat();
	expect(stream.notices).toMatchObject([DOWN_NOTICE]);
	expect(stream.events()).toEqual([DOWN_EVENT]);
});

test("a new sender that lists no link is reported at once", async () => {
	const stream = await startedStream();

	sinceLaunch = 1_500;
	stream.report(0, 0);
	const none = stream.heartbeat();

	expect(none.state).toBe("degraded");
	expect(none.reason).toEqual({
		component: "links",
		detail: "No bonded links configured",
	});
	expect(none.bond).toEqual({ linkCount: 0, activeLinks: 0 });
	// Nothing is listed, so there is no link to call down.
	expect(stream.notices).toEqual([]);
	expect(stream.events()).toEqual([]);
});
