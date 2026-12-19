/**
 * A modem's link that waited for the modem list joins a running sender a few
 * seconds after the Start. That is not an outage.
 *
 * A Start with another link does not wait for the modem: the sender is
 * launched on that link and the modem's link is added to its list when the
 * modem list names it. These tests drive that through the real path: link
 * telemetry fed through the control subscription, the health rollup and the
 * heartbeat's own `broadcastHealthIfChanged`.
 *
 * (A Start whose only links are waiting launches no sender until the wait has
 * ended, `modem-listing-hold.test.ts`, so its sender's settling time starts
 * after the wait.)
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SenderCapabilityDocument } from "@ceraui/srtla-send";
import type { TelemetryControlClient } from "@ceraui/srtla-send/control";
import type { Telemetry } from "@ceraui/srtla-send/telemetry";

import { MODEM_LISTING_HOLD_MS } from "../modules/network/modem-listing-hold.ts";
import { SRTLA_REGISTRATION_GRACE_MS } from "../modules/streaming/constants.ts";
import {
	broadcastHealthIfChanged,
	clearStreamProcessExit,
	resetHealthBroadcastState,
} from "../modules/streaming/health.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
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

const link = (id: number) => ({
	conn_id: String(id),
	rtt_ms: 0,
	nak_count: 0,
	weight_percent: 100,
	window: 20_000,
	in_flight: 0,
	bitrate_bps: 0,
});

/** Milliseconds since the sender was launched. */
let sinceLaunch = 0;
const WALL_EPOCH = 1_800_000_000_000;

/** A stream whose sender was launched just now on the wired link alone. */
async function startedOnTheWiredLink() {
	const events = networkEventsFixture();
	const notices: string[] = [];
	setLifecycleIndicatorDepsForTest({
		notify: (name) => notices.push(name),
		removeNotification: () => {},
	});
	let push:
		| ((
				s: Telemetry | null,
				activeLinks?: number,
				timedOutLinks?: number,
		  ) => void)
		| undefined;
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
		/**
		 * The sender's 1 Hz report: `listed` links, `active` of them connected.
		 * None of them has timed out: the missing ones never registered.
		 */
		report(listed: 1 | 2, active: 0 | 1 | 2) {
			push?.(
				{
					schema_version: 1,
					last_updated_ms: WALL_EPOCH + sinceLaunch,
					connections: [link(0), link(1)].slice(0, listed),
				},
				active,
				0,
			);
		},
		heartbeat: () => broadcastHealthIfChanged(),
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
	setIfaceResolverForTest((id) => (id === "0" ? "eth0" : "wwan0"));
	setTelemetryClockForTest(() => WALL_EPOCH + sinceLaunch);
	resetHealthBroadcastState();
	clearStreamProcessExit();
	updateStatus(true);
});

afterEach(() => {
	stopLinkTelemetry();
	updateStatus(false);
	setIdleStateFilePathForTest(null);
	setControlClientFactoryForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	setIfaceResolverForTest(null);
	setTelemetryClockForTest(null);
	resetHealthBroadcastState();
});

test("the modem's link is listed two seconds after the Start, before any link has registered: no all-links-down alarm, and no recovery follows", async () => {
	const stream = await startedOnTheWiredLink();

	sinceLaunch = 1_000;
	stream.report(1, 0);
	stream.heartbeat();
	// The modem list named the modem: its link is in the sender's list now.
	sinceLaunch = 2_000;
	stream.report(2, 0);
	const settling = stream.heartbeat();
	expect(settling.bond).toEqual({
		linkCount: 2,
		activeLinks: 0,
		activity_unknown: true,
	});
	expect(stream.notices).toEqual([]);

	sinceLaunch = 3_000;
	stream.report(2, 1);
	stream.heartbeat();
	sinceLaunch = 5_000;
	stream.report(2, 2);
	const live = stream.heartbeat();

	expect(live.state).toBe("healthy");
	expect(live.bond).toEqual({ linkCount: 2, activeLinks: 2 });
	expect(stream.notices).toEqual([]);
	expect(stream.events()).toEqual([]);
});

test("the modem's link is listed only at the end of the longest wait, after the sender's settling time: still no all-links-down alarm", async () => {
	expect(MODEM_LISTING_HOLD_MS).toBeGreaterThan(SRTLA_REGISTRATION_GRACE_MS);
	const stream = await startedOnTheWiredLink();

	sinceLaunch = 3_000;
	stream.report(1, 1);
	expect(stream.heartbeat().state).toBe("healthy");

	// Listed, and not registered yet: the wired link is still active.
	sinceLaunch = MODEM_LISTING_HOLD_MS;
	stream.report(2, 1);
	const joining = stream.heartbeat();
	expect(joining.bond).toEqual({ linkCount: 2, activeLinks: 1 });

	sinceLaunch = MODEM_LISTING_HOLD_MS + 3_000;
	stream.report(2, 2);
	expect(stream.heartbeat().state).toBe("healthy");
	expect(stream.notices).toEqual([]);
	expect(stream.events()).toEqual([]);
});
