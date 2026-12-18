import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import {
	modemLending,
	watchLendingUse,
} from "../../modules/moblink/runtime.ts";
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
import { getDisruptiveActionDecision } from "../../modules/system/disruptive-action-runtime.ts";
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

test("a stream through a lent modem protects the box as client traffic does", async () => {
	const carrying = spyOn(modemLending(), "carrying").mockReturnValue(false);
	const unbindLiveness = bindStreamLiveness(() => "idle");
	const start = Math.ceil(performance.now()) + 1_000_000;
	const clock = spyOn(performance, "now").mockReturnValue(start);
	const marker = () => fs.readFileSync(otaStreamingMarkerPath(), "utf8");
	const unwatch = watchLendingUse();
	try {
		await tickCarrying();
		expect(getCarryingLiveness()).toBe("idle");
		expect(fs.existsSync(otaStreamingMarkerPath())).toBe(false);
		// The main line is cut right after that tick. An update or restart asked
		// for before the next one already waits.
		carrying.mockReturnValue(true);
		clock.mockReturnValue(start + 2_000);
		expect(getDisruptiveActionDecision().allowed).toBe(false);
		// What was seen then counts, though it is over at the next tick.
		carrying.mockReturnValue(false);
		clock.mockReturnValue(start + 5_000);
		await tickCarrying();
		expect(getCarryingLiveness()).toBe("streaming");
		// The lending service goes on only beside exactly this line.
		expect(marker()).toBe("carrying\n");
		clock.mockReturnValue(start + 121_999);
		expect(getCarryingLiveness()).toBe("streaming");
		clock.mockReturnValue(start + 122_000);
		carryingTracker.upload(performance.now(), {});
		expect(getCarryingLiveness()).toBe("idle");
	} finally {
		unwatch();
		setCarryingOtaProtection(false);
		clock.mockRestore();
		carrying.mockRestore();
		unbindLiveness();
	}
});
