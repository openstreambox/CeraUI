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
 * Start the operator makes can still connect. Each receiver (host and port)
 * counts for itself, whatever the stream ID.
 */
export function createRelayRefusals(now = () => performance.now()) {
	let refused: { readonly receiver: string; readonly at: number }[] = [];
	return {
		note(receiver: string | undefined, message: string | undefined) {
			const reason = /SRT connect failed \(reason (\d+)\)/.exec(
				message ?? "",
			)?.[1];
			// 16 is no answer at all, which the receiver does not count.
			if (receiver === undefined || reason === undefined || reason === "16")
				return;
			const at = now();
			refused = [
				...refused.filter((refusal) => at - refusal.at < REFUSALS_COUNT_MS),
				{ receiver, at },
			];
		},
		/** How long an automatic try at `receiver` has to wait from now. */
		pauseMs(receiver: string | undefined): number {
			const oldest = refused
				.filter((refusal) => refusal.receiver === receiver)
				.at(1 - REFUSALS_BEFORE_SHUT_OUT);
			return oldest === undefined
				? 0
				: Math.max(0, Math.ceil(oldest.at + REFUSALS_COUNT_MS - now()));
		},
	};
}

export type RelayRefusals = ReturnType<typeof createRelayRefusals>;

export const relayRefusals = createRelayRefusals();
