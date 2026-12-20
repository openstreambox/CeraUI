import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { otaStreamingMarkerPath } from "../../modules/streaming/ota-streaming-marker.ts";
import { bindStreamLiveness } from "../../modules/streaming/stream-liveness.ts";
import { carryingTracker } from "../../modules/system/carrying.ts";
import {
	carryingIdleProofPath,
	initCarrying,
	tickCarrying,
} from "../../modules/system/carrying-runtime.ts";

test("the idle proof stands only while a measured client rate is idle and the carrying marker is gone", async () => {
	const unbindLiveness = bindStreamLiveness(() => "idle");
	let now = performance.now();
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const proof = () => existsSync(carryingIdleProofPath());
	const marker = () => existsSync(otaStreamingMarkerPath());
	try {
		// First start of a boot: no hold, counters not read yet.
		initCarrying(true, false);
		expect(proof()).toBe(false);
		// One sample is only a baseline: idle, but nothing measured.
		await tickCarrying();
		expect(carryingTracker.read(now)).toBe("idle");
		expect(proof()).toBe(false);
		now += 5_000;
		await tickCarrying();
		expect(proof()).toBe(true);
		expect(marker()).toBe(false);

		// Client evidence: the marker goes up and the proof goes away.
		carryingTracker.session("synthetic-client", true, now);
		expect(marker()).toBe(true);
		expect(proof()).toBe(false);
		carryingTracker.session("synthetic-client", false, now);
		now += 125_000;
		// A sample after a gap is a new baseline, not a measured rate.
		await tickCarrying();
		expect(carryingTracker.read(now)).toBe("idle");
		expect(marker()).toBe(false);
		expect(proof()).toBe(false);
		now += 5_000;
		await tickCarrying();
		expect(proof()).toBe(true);

		// Unreadable counters are not idle: the proof goes away again. (In
		// production tickCarrying publishes after the failed read.)
		carryingTracker.upload(now, null);
		carryingTracker.session("synthetic-client", false, now);
		expect(carryingTracker.read(now)).toBe("unknown");
		expect(proof()).toBe(false);
	} finally {
		clock.mockRestore();
		unbindLiveness();
	}
});
