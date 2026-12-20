import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CarryingTracker } from "../modules/system/carrying.ts";
import {
	carryingBootClaimPath,
	carryingIdleProofPath,
	claimFirstStartThisBoot,
} from "../modules/system/carrying-runtime.ts";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "carrying-boot-claim-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("the claim path is boot-scoped by default and overridable for tests", () => {
	const saved = process.env.CERALIVE_CARRYING_BOOT_CLAIM;
	try {
		delete process.env.CERALIVE_CARRYING_BOOT_CLAIM;
		expect(carryingBootClaimPath()).toBe("/run/ceralive/carrying-boot-claim");
	} finally {
		process.env.CERALIVE_CARRYING_BOOT_CLAIM = saved;
	}
});

test("only the first start in a boot creates the claim; later starts are restarts", () => {
	const path = join(scratch(), "claim");
	expect(claimFirstStartThisBoot(path)).toBe(true);
	expect(claimFirstStartThisBoot(path)).toBe(false);
	expect(claimFirstStartThisBoot(path)).toBe(false);
});

test("a claim that cannot be written counts as a restart and keeps the hold", () => {
	const missingParent = join(scratch(), "absent", "claim");
	expect(claimFirstStartThisBoot(missingParent)).toBe(false);
});

test("the first start of a boot takes no startup hold; a restart without the predecessor's idle proof takes the two-minute hold", async () => {
	// initCarrying owns process-lifetime state. Clearing the marker alone leaves
	// the publisher convinced it is protected when the next file starts.
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/carrying-boot-init.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});

for (const scenario of [
	"first-start",
	"legacy",
	"proof",
	"proof-and-marker",
	"proof-not-a-file",
]) {
	test(`the production defaults decide the restart hold from /run: ${scenario}`, async () => {
		// "legacy": a restart that finds no proof, as after a package upgrade
		// from a backend that never wrote one, or a crash before the first
		// measured idle. Each case runs in its own process because the marker
		// owner records presence when it loads.
		const { code, stderr } = await runBackendTestFixture(
			new URL("./fixtures/carrying-idle-proof-start.ts", import.meta.url),
			{ CARRYING_IDLE_PROOF_CASE: scenario },
		);
		expect(code, stderr).toBe(0);
	});
}

test("the proof path is boot-scoped by default and overridable for tests", () => {
	const saved = process.env.CERALIVE_CARRYING_IDLE_PROOF;
	try {
		delete process.env.CERALIVE_CARRYING_IDLE_PROOF;
		expect(carryingIdleProofPath()).toBe("/run/ceralive/carrying-idle");
	} finally {
		process.env.CERALIVE_CARRYING_IDLE_PROOF = saved;
	}
});

test("the backend writes its idle proof only after measuring idle, and withdraws it on any doubt", async () => {
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/carrying-idle-proof-publication.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});

test("going busy withdraws the idle proof before the carrying marker goes up", async () => {
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/carrying-idle-proof-order.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});

test("only a sample with a predecessor in range measures a rate", () => {
	const tracker = new CarryingTracker();
	tracker.upload(0, { wlan0: 0 });
	expect(tracker.measuredRate()).toBe(false);
	tracker.upload(5_000, { wlan0: 0 });
	expect(tracker.measuredRate()).toBe(true);
	tracker.upload(30_000, { wlan0: 0 });
	expect(tracker.measuredRate()).toBe(false);
	tracker.upload(31_000, null);
	expect(tracker.measuredRate()).toBe(false);
});

test("a counter that is new or went backwards measures no rate", () => {
	const tracker = new CarryingTracker();
	tracker.upload(0, {});
	tracker.upload(5_000, { wlan0: 9_000_000 });
	expect(tracker.measuredRate()).toBe(false);
	tracker.upload(10_000, { wlan0: 9_000_000 });
	expect(tracker.measuredRate()).toBe(true);
	tracker.upload(15_000, { wlan0: 100 });
	expect(tracker.measuredRate()).toBe(false);
	tracker.upload(20_000, { wlan0: 100, usb0: 5 });
	expect(tracker.measuredRate()).toBe(false);
});

test("without the hold, one quiet counter sample confirms idle", () => {
	const tracker = new CarryingTracker();
	tracker.upload(0, null);
	expect(tracker.read(0)).toBe("unknown");
	tracker.upload(1_000, { wlan0: 10 });
	expect(tracker.read(1_000)).toBe("idle");
	expect(tracker.startupChecking(1_000)).toBe(false);
});

test("without the hold, client traffic after boot is still caught by the sampler", () => {
	const tracker = new CarryingTracker();
	tracker.upload(0, null);
	tracker.upload(1_000, { wlan0: 0 });
	// 2 Mbit/s of client upload: unknown while it dwells, then carrying.
	let bytes = 0;
	for (let at = 2_000; at <= 25_000; at += 1_000) {
		bytes += 250_000;
		tracker.upload(at, { wlan0: bytes });
		expect(tracker.read(at)).not.toBe("idle");
	}
	expect(tracker.read(25_000)).toBe("streaming");
});

test("a restarted tracker stays unknown for the hold even when quiet", () => {
	const tracker = new CarryingTracker();
	tracker.start(0);
	tracker.upload(0, null);
	tracker.upload(1_000, { wlan0: 10 });
	expect(tracker.read(1_000)).toBe("unknown");
	expect(tracker.startupChecking(1_000)).toBe(true);
	tracker.upload(120_000, { wlan0: 10 });
	tracker.upload(121_000, { wlan0: 10 });
	expect(tracker.read(121_000)).toBe("idle");
});
