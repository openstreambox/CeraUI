import { createHash } from "node:crypto";

export function relaySessionKey(
	host: string,
	port: number,
	streamid: string,
): string {
	return createHash("sha256")
		.update(JSON.stringify([host, port, streamid]))
		.digest("hex");
}

/** A peer reject is ambiguous: never grant a retry from the reject alone. */
export function createRecentRelaySession(now = Date.now) {
	let key: string | undefined;
	let validAt = Number.NEGATIVE_INFINITY;
	let active = false;
	return {
		valid(next: string) {
			key = next;
			active = true;
			validAt = now();
		},
		stopped() {
			if (active) validAt = now();
			active = false;
		},
		possiblyBusy(next: string, message: string | undefined) {
			return (
				next === key &&
				now() - validAt <= 45000 &&
				/SRT connect failed \(reason 1000\)/.test(message ?? "")
			);
		},
	};
}

export const recentRelaySession = createRecentRelaySession();

/** How often a receiver refuses one address before it shuts it out. */
const REFUSALS_BEFORE_SHUT_OUT = 5;
/** Its minute, counted in whole seconds, and a margin. */
const REFUSALS_COUNT_MS = 62_000;

/**
 * srtla_rec hears nothing from an address for a minute once it refused it five
 * times within one. An automatic try waits instead of being the fifth, so a
 * Start the operator makes can still connect.
 */
export function createRelayRefusals(now = () => performance.now()) {
	let last: number[] = [];
	return {
		note(message: string | undefined) {
			const reason = /SRT connect failed \(reason (\d+)\)/.exec(
				message ?? "",
			)?.[1];
			// 16 is no answer at all, which the receiver does not count.
			if (reason === undefined || reason === "16") return;
			last = [...last, now()].slice(1 - REFUSALS_BEFORE_SHUT_OUT);
		},
		/** How long an automatic try has to wait from now. */
		pauseMs(): number {
			const oldest = last[0];
			if (oldest === undefined || last.length < REFUSALS_BEFORE_SHUT_OUT - 1)
				return 0;
			return Math.max(0, Math.ceil(oldest + REFUSALS_COUNT_MS - now()));
		},
	};
}

export type RelayRefusals = ReturnType<typeof createRelayRefusals>;

export const relayRefusals = createRelayRefusals();
