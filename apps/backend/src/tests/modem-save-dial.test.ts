/*
 * What a modem save reports about the dial around it.
 *
 * The answer is the profile's state in NetworkManager after the dial, not the
 * exit code of `nmcli conn up`. NetworkManager dials a changed profile by
 * itself, so an Up sent in that moment can fail while the profile comes up
 * anyway, `nmcli -w` gives up while the activation carries on, and a
 * connection can drop right after it came up. In each of these the exit code
 * and the modem disagree, and the dialog would show the wrong one.
 */
import { expect, test } from "bun:test";

import {
	dialModemProfile,
	type ProfileActivation,
	readProfileActivationWithin,
	SAVE_DIAL_WAIT_S,
	type SaveDialDeps,
	watchModemProfile,
} from "../modules/modems/save-dial.ts";

const UUID = "00000000-0000-4000-8000-000000000a01";

/** `states` is what each read returns in turn; the last one repeats. */
function harness(
	states: ProfileActivation[],
	up: { answer: boolean; takesMs?: number } = { answer: true },
) {
	let now = 0;
	const calls: string[] = [];
	const readLimits: number[] = [];
	const deps: SaveDialDeps = {
		up: async (_uuid, waitS) => {
			calls.push(`up -w ${waitS}`);
			now += up.takesMs ?? 300;
			return up.answer;
		},
		read: async (_uuid, withinMs) => {
			readLimits.push(withinMs);
			const state = states.length > 1 ? states.shift() : states[0];
			calls.push(`read ${state}@${now}`);
			return state ?? "unknown";
		},
		sleep: async (ms) => {
			now += ms;
		},
		now: () => now,
	};
	return { deps, calls, readLimits, elapsed: () => now };
}

test("a dial that came up is read once and reported up", async () => {
	const h = harness(["up"]);

	expect(await dialModemProfile(UUID, h.deps)).toBe(true);
	expect(h.calls).toEqual([`up -w ${SAVE_DIAL_WAIT_S}`, "read up@300"]);
});

test("an Up that failed while NetworkManager's own dial came up is reported up", async () => {
	const h = harness(["changing", "changing", "up"], { answer: false });

	expect(await dialModemProfile(UUID, h.deps)).toBe(true);
});

test("an Up that succeeded on a connection that is gone again is not reported up", async () => {
	const h = harness(["idle"], { answer: true });

	expect(await dialModemProfile(UUID, h.deps)).toBe(false);
});

test("one idle read is not the end: NetworkManager retries between attempts", async () => {
	const h = harness(["idle", "changing", "up"], { answer: false });

	expect(await dialModemProfile(UUID, h.deps)).toBe(true);
});

test("a failed dial is reported after two idle reads, half a second apart", async () => {
	const h = harness(["idle"], { answer: false });

	expect(await dialModemProfile(UUID, h.deps)).toBe(false);
	expect(h.calls).toEqual([
		`up -w ${SAVE_DIAL_WAIT_S}`,
		"read idle@300",
		"read idle@800",
	]);
});

test("an activation still running when the wait is over is reported not up", async () => {
	const h = harness(["changing"], { answer: false });

	expect(await dialModemProfile(UUID, h.deps)).toBe(false);
	// The wait counts from the start of the dial, not from the Up's return:
	// the Up took 0.3 s of it, and the last read falls on the first half
	// second after the wait.
	expect(h.elapsed()).toBe(SAVE_DIAL_WAIT_S * 1000 + 300);
});

test("the wait counts from the start of the dial, not from the Up's return", async () => {
	// An Up that takes nearly the whole wait leaves one more read, not another
	// ten seconds: the dialog waits 25 s in all and the writes come first.
	const h = harness(["changing"], {
		answer: false,
		takesMs: SAVE_DIAL_WAIT_S * 1000 - 200,
	});

	expect(await dialModemProfile(UUID, h.deps)).toBe(false);
	expect(h.elapsed()).toBe(SAVE_DIAL_WAIT_S * 1000 + 300);
});

test("each read is given the time left of the wait, and at least a second", async () => {
	const h = harness(["changing"], { answer: false, takesMs: 8_700 });

	expect(await dialModemProfile(UUID, h.deps)).toBe(false);
	expect(h.readLimits).toEqual([1300, 1000, 1000, 1000]);
});

test("a state that is not there in time reads as unknown", async () => {
	const never = () => new Promise<ProfileActivation>(() => {});
	expect(await readProfileActivationWithin(UUID, 20, never)).toBe("unknown");
	expect(await readProfileActivationWithin(UUID, 1000, async () => "up")).toBe(
		"up",
	);
});

test("an Up that used the whole wait still gets one read", async () => {
	const h = harness(["up"], {
		answer: false,
		takesMs: SAVE_DIAL_WAIT_S * 1000,
	});

	expect(await dialModemProfile(UUID, h.deps)).toBe(true);
	expect(h.calls).toHaveLength(2);
});

test("an unreadable state leaves nmcli's own answer", async () => {
	expect(await dialModemProfile(UUID, harness(["unknown"]).deps)).toBe(true);
	expect(
		await dialModemProfile(UUID, harness(["unknown"], { answer: false }).deps),
	).toBe(false);
});

test("a watched dial starts no Up and reports what NetworkManager made of it", async () => {
	const up = harness(["changing", "changing", "up"]);
	expect(await watchModemProfile(UUID, up.deps)).toBe(true);
	expect(up.calls.filter((call) => call.startsWith("up"))).toEqual([]);

	const failed = harness(["changing", "idle", "idle"]);
	expect(await watchModemProfile(UUID, failed.deps)).toBe(false);

	const slow = harness(["changing"]);
	expect(await watchModemProfile(UUID, slow.deps)).toBe(false);
	expect(slow.elapsed()).toBe(SAVE_DIAL_WAIT_S * 1000);
});

test("a watched dial whose state cannot be read reports nothing", async () => {
	expect(
		await watchModemProfile(UUID, harness(["unknown"]).deps),
	).toBeUndefined();
});
