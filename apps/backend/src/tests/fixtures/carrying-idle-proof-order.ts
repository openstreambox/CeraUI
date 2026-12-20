import { expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as marker from "../../modules/streaming/ota-streaming-marker.ts";

// A crash between raising the marker and withdrawing the proof must not
// leave the proof standing without the marker: the marker owner writes
// streaming.new and renames it, and a restart discards a leftover
// streaming.new. So the proof has to be gone before the marker goes up.
const realSet = marker.setCarryingOtaProtection;
const proofAtRaise: boolean[] = [];
let proofPath = "";
mock.module("../../modules/streaming/ota-streaming-marker.ts", () => ({
	...marker,
	setCarryingOtaProtection: (protect: boolean) => {
		if (protect) proofAtRaise.push(existsSync(proofPath));
		return realSet(protect);
	},
}));

test("going busy withdraws the idle proof before the carrying marker goes up", async () => {
	const { bindStreamLiveness } = await import(
		"../../modules/streaming/stream-liveness.ts"
	);
	const { carryingTracker } = await import("../../modules/system/carrying.ts");
	const { carryingIdleProofPath, initCarrying, tickCarrying } = await import(
		"../../modules/system/carrying-runtime.ts"
	);
	proofPath = carryingIdleProofPath();
	const unbindLiveness = bindStreamLiveness(() => "idle");
	let now = performance.now();
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		initCarrying(true, false);
		await tickCarrying();
		now += 5_000;
		await tickCarrying();
		expect(existsSync(proofPath)).toBe(true);

		const before = proofAtRaise.length;
		carryingTracker.session("synthetic-client", true, now);
		expect(existsSync(marker.otaStreamingMarkerPath())).toBe(true);
		expect(existsSync(proofPath)).toBe(false);
		expect(proofAtRaise.slice(before)).toEqual([false]);
	} finally {
		clock.mockRestore();
		unbindLiveness();
	}
});
