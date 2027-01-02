import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import english from "../../../../../packages/i18n/messages-osb/en.json";
import { setup } from "../../modules/setup.ts";
import {
	otaStreamingMarkerPath,
	setCarryingOtaProtection,
} from "../../modules/streaming/ota-streaming-marker.ts";
import { bindStreamLiveness } from "../../modules/streaming/stream-liveness.ts";
import {
	carryingTracker,
	getCarryingLiveness,
} from "../../modules/system/carrying.ts";
import {
	initCarrying,
	tickCarrying,
} from "../../modules/system/carrying-runtime.ts";
import type { StreamLiveness } from "../../modules/system/disruptive-action-gate.ts";
import * as notifications from "../../modules/ui/notifications.ts";
import * as websocket from "../../modules/ui/websocket-server.ts";

test("a backend restart stays protected and repeated reports do not rewrite the marker", async () => {
	const status = spyOn(websocket, "broadcastMsg");
	const write = spyOn(fs, "writeFileSync");
	const broadcast = spyOn(notifications, "notificationSend");
	// The box's own stream is idle here, so only the carrying startup hold applies.
	const unbindLiveness = bindStreamLiveness(() => "idle");
	try {
		// An earlier process ran in this boot: its client evidence is lost.
		initCarrying(false);
		expect(status.mock.calls).toContainEqual([
			"status",
			{ carrying: { state: "unknown", startup: true } },
		]);

		const carryingNotices = () =>
			broadcast.mock.calls.filter(([, name]) => name === "client-carrying");
		// Nothing is sampled yet: the client counters are unknown too.
		expect(carryingNotices()).toHaveLength(1);
		expect(carryingNotices()[0]?.[8]).toBe(
			"notifications.clientCarryingUnknown",
		);
		expect(getCarryingLiveness()).toBe("unknown");
		await tickCarrying();
		expect(getCarryingLiveness()).not.toBe("idle");
		// Sampled and quiet: only the restart hold is left, and it says so.
		expect(carryingNotices()).toHaveLength(2);
		expect(carryingNotices()[1]?.[8]).toBe(
			"notifications.clientCarryingRestartHold",
		);
		expect(carryingNotices()[1]?.[3]).toContain("just restarted");
		for (let i = 0; i < 5; i++)
			carryingTracker.session("rtmp-ingest", false, performance.now());
		// The line is written once, directly or through its renamed sibling.
		expect(
			write.mock.calls.filter(
				([path]) =>
					path === otaStreamingMarkerPath() ||
					path === `${otaStreamingMarkerPath()}.new`,
			),
		).toHaveLength(1);
		const clock = spyOn(performance, "now").mockReturnValue(
			performance.now() + 120000,
		);
		try {
			carryingTracker.session("unconfirmed-client", null, performance.now());
			expect(status.mock.calls).toContainEqual([
				"status",
				{ carrying: { state: "unknown", startup: false } },
			]);
			// Past the hold, an unknown is no longer explained by the restart.
			expect(
				broadcast.mock.calls
					.filter(([, name]) => name === "client-carrying")
					.at(-1)?.[8],
			).toBe("notifications.clientCarryingUnknown");
		} finally {
			carryingTracker.session("unconfirmed-client", false, performance.now());
			clock.mockRestore();
		}
		carryingTracker.session("synthetic-client", true, performance.now());
		expect(status.mock.calls).toContainEqual([
			"status",
			{ carrying: { state: "streaming", startup: false } },
		]);
	} finally {
		carryingTracker.session("synthetic-client", false, performance.now());
		status.mockRestore();
		write.mockRestore();
		broadcast.mockRestore();
		setCarryingOtaProtection(false);
		unbindLiveness();
	}
});

test("the notice of a phone-only box names what can go ahead after a confirmation", () => {
	const engine = setup.engine;
	let state: StreamLiveness = "unknown";
	let startup = true;
	const read = spyOn(carryingTracker, "read").mockImplementation(() => state);
	const checking = spyOn(carryingTracker, "startupChecking").mockImplementation(
		() => startup,
	);
	const send = spyOn(notifications, "notificationSend").mockReturnValue(true);
	const notices = () =>
		send.mock.calls
			.filter(([, name]) => name === "client-carrying")
			.map(([, , , message, , , , , key]) => ({ key, message }));
	const publish = () =>
		carryingTracker.session("synthetic-client", false, performance.now());
	const notice = (
		key: "live.phone.carryingChecking" | "live.phone.carryingNotice",
	) => ({ key, message: english[key] });
	try {
		setup.engine = "none";
		initCarrying(true);
		expect(notices()).toEqual([notice("live.phone.carryingChecking")]);
		// After the startup check a restart can be confirmed, sending or unknown.
		startup = false;
		publish();
		state = "streaming";
		publish();
		expect(notices().slice(1)).toEqual([
			notice("live.phone.carryingNotice"),
			notice("live.phone.carryingNotice"),
		]);
	} finally {
		setup.engine = engine;
		read.mockRestore();
		checking.mockRestore();
		send.mockRestore();
		setCarryingOtaProtection(false);
	}
});
