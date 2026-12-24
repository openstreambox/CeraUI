import { expect, test } from "bun:test";
import {
	createRecentRelaySession,
	createRelayRefusals,
} from "./recent-relay-session.ts";

// The keyed relay authorizes by stream ID, so host, port and stream ID are the
// whole credential the key needs.
test("1000 retries require the exact recently valid destination and stream ID", () => {
	let now = 0;
	const recent = createRecentRelaySession(() => now);
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 1000)")).toBe(
		false,
	);
	recent.valid("a");
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 1000)")).toBe(
		true,
	);
	expect(recent.possiblyBusy("b", "SRT connect failed (reason 1000)")).toBe(
		false,
	);
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 1001)")).toBe(
		false,
	);
	// A wrong passphrase (libsrt BADSECRET, reason 10) is an auth failure, never
	// a busy session; reason 8 (VERSION) is not busy either.
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 10)")).toBe(
		false,
	);
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 8)")).toBe(false);
	// The field's own engine message.
	expect(
		recent.possiblyBusy(
			"a",
			"internal engine error: transport connect: SRT connect failed (reason 1000)",
		),
	).toBe(true);
	expect(recent.possiblyBusy("a", undefined)).toBe(false);
	now = 45001;
	expect(recent.possiblyBusy("a", "SRT connect failed (reason 1000)")).toBe(
		false,
	);
});

test("a long-running valid session gets a bounded quick-restart window at Stop", () => {
	let now = 0;
	const recent = createRecentRelaySession(() => now);
	recent.valid("same");
	now = 7200000;
	recent.stopped();
	expect(recent.possiblyBusy("same", "SRT connect failed (reason 1000)")).toBe(
		true,
	);
	now += 45001;
	recent.stopped(); // Repeated Stop must never extend eligibility.
	expect(recent.possiblyBusy("same", "SRT connect failed (reason 1000)")).toBe(
		false,
	);
});

test("busy-session retries relaunch the complete session with short bounded backoff", async () => {
	const { runStartWithRetry } = await import("./stream-start-retry.ts");
	const { StreamStartFailure } = await import("./start-failure-taxonomy.ts");
	let now = 0,
		launches = 0;
	const delays: number[] = [];
	const result = await runStartWithRetry({
		attemptId: "test",
		launch: async () => {
			launches++;
			throw new StreamStartFailure(
				{
					attemptId: "test",
					phase: "start-rpc",
					class: "engine_internal",
					code: "relay_session_busy",
					retriable: true,
				},
				"idle",
			);
		},
		classifyUnknown: () => {
			throw new Error("unexpected");
		},
		cancelled: () => false,
		onLaunchTimeout: async () => {},
		setCancelWait: () => {},
		schedule: (callback, delay) => {
			delays.push(delay);
			now += delay;
			queueMicrotask(callback);
			return 0;
		},
		cancelTimer: () => {},
		scheduleDeadline: () => 0,
		cancelDeadline: () => {},
		cleanupDeadlineMs: 1000,
		now: () => now,
	});
	expect(result.result).toBe("failed");
	expect(launches).toBe(4);
	expect(delays).toEqual([2000, 4000, 8000]);
});

const A = "192.0.2.10:5000";
const B = "192.0.2.20:5000";

/** `A` refused this box at `times`. */
const refusedAt = (times: readonly number[]) => {
	let now = 0;
	const refusals = createRelayRefusals(() => now);
	const refuse = (at: number, receiver: string | undefined = A) => {
		now = at;
		refusals.note(
			receiver,
			"internal engine error: transport connect: SRT connect failed (reason 1000)",
		);
	};
	for (const at of times) refuse(at);
	return {
		refuse,
		pauseMsAt: (at: number, receiver = A) => {
			now = at;
			return refusals.pauseMs(receiver);
		},
	};
};

test("a fifth automatic try waits until the first of four refusals is a minute old", () => {
	expect(refusedAt([0, 2_000, 6_000]).pauseMsAt(6_000)).toBe(0);

	const box = refusedAt([0, 2_000, 6_000, 14_000]);
	expect(box.pauseMsAt(14_000)).toBe(48_000);
	expect(box.pauseMsAt(62_000)).toBe(0);
	// Refused once more: from here the second refusal is the oldest that counts.
	box.refuse(62_000);
	expect(box.pauseMsAt(62_000)).toBe(2_000);
	expect(box.pauseMsAt(64_000)).toBe(0);
});

test("each receiver counts its own refusals", () => {
	const box = refusedAt([0, 2_000, 6_000, 14_000]);
	expect(box.pauseMsAt(14_000, B)).toBe(0);
	box.refuse(15_000, B);
	expect(box.pauseMsAt(15_000, B)).toBe(0);
	expect(box.pauseMsAt(15_000)).toBe(47_000);
});

test("the pause is whole milliseconds, and never too short", () => {
	expect(refusedAt([0.25, 1, 2, 3]).pauseMsAt(3)).toBe(61_998);
});

test("a receiver that does not answer, and a failure on the box, are no refusals", () => {
	let now = 0;
	const refusals = createRelayRefusals(() => now);
	for (const message of [
		"internal engine error: transport connect: SRT connect failed (reason 16)",
		"internal engine error: transport connect: SRT connect failed (reason -1)",
		"invalid params: capture-source-unavailable",
		undefined,
		"internal engine error: transport connect: SRT connect failed (reason 16)",
	]) {
		now += 1_000;
		refusals.note(A, message);
	}
	expect(refusals.pauseMs(A)).toBe(0);
});
