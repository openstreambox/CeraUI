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

import {
	broadcastHealthIfChanged,
	clearStreamProcessExit,
	resetHealthBroadcastState,
} from "../modules/streaming/health.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
	buildLinkTelemetry,
	SENDER_LINK_SETTLE_MS,
	setControlClientFactoryForTest,
	setIfaceResolverForTest,
	setMockLinkTelemetryProvider,
	setSenderSettleClockForTest,
	setTelemetryClockForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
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

/** Milliseconds since the sender was launched, on both clocks the path reads. */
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

	let push: ((s: Telemetry | null, activeLinks?: number) => void) | undefined;
	const subscribed = Promise.withResolvers<void>();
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
	startLinkTelemetry("/nonexistent/ceralive-test/stats.json", ["192.0.2.1"], {
		watch: () => ({ stop: () => {} }),
		controlSocket: "/nonexistent/ceralive-test/control.sock",
	});
	await subscribed.promise;

	return {
		notices,
		removed,
		/** The sender's 1 Hz report: one listed link, `active` of them connected. */
		report(active: 0 | 1) {
			push?.(
				{
					schema_version: 1,
					last_updated_ms: WALL_EPOCH + sinceLaunch,
					connections: [
						{
							conn_id: "0",
							rtt_ms: 0,
							nak_count: 0,
							weight_percent: 100,
							window: 20_000,
							in_flight: 0,
							bitrate_bps: 0,
						},
					],
				},
				active,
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
	setSenderSettleClockForTest(() => sinceLaunch);
	resetHealthBroadcastState();
	clearStreamProcessExit();
	updateStatus(true);
});

afterEach(() => {
	stopLinkTelemetry();
	updateStatus(false);
	setControlClientFactoryForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	setIfaceResolverForTest(null);
	setTelemetryClockForTest(null);
	setSenderSettleClockForTest(null);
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

	sinceLaunch = SENDER_LINK_SETTLE_MS - 1;
	stream.report(0);
	stream.heartbeat();
	expect(stream.notices).toEqual([]);

	sinceLaunch = SENDER_LINK_SETTLE_MS;
	stream.report(0);
	const down = stream.heartbeat();

	expect(stream.notices).toMatchObject([DOWN_NOTICE]);
	expect(down.state).toBe("degraded");
	expect(down.reason?.component).toBe("links");
	expect(down.bond).toEqual({ linkCount: 1, activeLinks: 0 });
	expect(buildLinkTelemetry()).toMatchObject({ active_links: 0 });

	// The alarm was shown, so the link coming up is a recovery.
	sinceLaunch = SENDER_LINK_SETTLE_MS + 5_000;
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
	stream.report(0);
	const down = stream.heartbeat();

	expect(stream.notices).toMatchObject([DOWN_NOTICE]);
	expect(down.state).toBe("degraded");
	expect(down.reason).toEqual({
		component: "links",
		detail: "All 1 link down \u2014 no data can be sent",
	});
	expect(stream.events()).toEqual([DOWN_EVENT]);
});

test("a relaunched sender gets its own settling time and inherits no active link", async () => {
	const first = await startedStream();
	sinceLaunch = 2_500;
	first.report(1);
	first.heartbeat();

	// The stream is started again: a new sender, registering from scratch.
	stopLinkTelemetry();
	sinceLaunch = 60_000;
	const second = await startedStream();
	sinceLaunch = 61_500;
	second.report(0);
	second.heartbeat();
	expect(second.notices).toEqual([]);

	// It still ends: no link by the end of its own settling time is an outage.
	sinceLaunch = 60_000 + SENDER_LINK_SETTLE_MS;
	second.report(0);
	second.heartbeat();
	expect(second.notices).toMatchObject([DOWN_NOTICE]);
	expect(second.events()).toEqual([DOWN_EVENT]);
});
