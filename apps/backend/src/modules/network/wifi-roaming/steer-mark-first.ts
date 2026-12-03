/**
 * A planned move the sender's reports cannot vouch for with the radio in the
 * bond: take its link out first, see that the sender dropped it, and see the
 * other links carry the stream alone. Any refusal puts the link back.
 */

import type { MoveMarkRefusal, MoveMarkState } from "../roaming-move-mark.ts";
import {
	type PlannedBaseline,
	RECEIPT_MAX_MS,
	type ReceiptResult,
} from "./steer-receipt.ts";

export const MARK_READ_MS = 250;
/**
 * A list without the link must be written this soon. The mark's own limit
 * starts with that list, so without one it would wait for ever.
 */
export const MARK_LIST_MS = 5_000;

/** The `roaming-move` marks, as a move uses them. */
export interface MarkPort {
	set(
		iface: string,
		ifindex: number,
	): { readonly ok: true } | { readonly ok: false; reason: MoveMarkRefusal };
	renew(iface: string): void;
	/** The move is over: the link goes back once it can carry. */
	release(iface: string): void;
	/** The link goes back at once. */
	cancel(iface: string): void;
	state(iface: string): MoveMarkState | undefined;
	/** A link that was out is not confirmed back yet. */
	holding(): boolean;
}

export interface MarkFirstDeps {
	readonly marks: MarkPort;
	/** CLOCK_MONOTONIC ms, the sender's clock. */
	readonly monotonicMs: () => number | undefined;
	readonly wait: (ms: number) => Promise<void>;
	readonly receipt: (
		want: Readonly<{ mover: string; path: "mark-first"; sinceMs: number }>,
	) => ReceiptResult;
}

export type MarkFirstResult =
	| Readonly<{ ok: true; baseline: PlannedBaseline }>
	| Readonly<{ ok: false; why: string }>;

export async function markFirst(
	deps: MarkFirstDeps,
	iface: string,
	ifindex: number,
	/** Why the move was given up, if it was. */
	dropped: () => string | null,
): Promise<MarkFirstResult> {
	const { marks } = deps;
	const set = marks.set(iface, ifindex);
	if (!set.ok) return { ok: false, why: set.reason };
	const fail = (why: string): MarkFirstResult => {
		marks.cancel(iface);
		return { ok: false, why };
	};
	let outSince: number | null = null;
	let notOutSince: number | null = null;
	for (;;) {
		const why = dropped();
		if (why !== null) return fail(why);
		const state = marks.state(iface);
		if (state?.state !== "marked") return fail(state?.reason ?? "mark-gone");
		const now = deps.monotonicMs();
		if (now === undefined) return fail("clock");
		notOutSince ??= now;
		if (state.withdrawal === "not-out" && now - notOutSince >= MARK_LIST_MS)
			return fail("no-withdrawal");
		if (state.withdrawal === "withdrawn") {
			outSince ??= now;
			const r = deps.receipt({
				mover: iface,
				path: "mark-first",
				sinceMs: outSince,
			});
			if (r.ok) return { ok: true, baseline: r.baseline };
			if (now - outSince >= RECEIPT_MAX_MS)
				return fail(`no-receipt ${r.reason}`);
		}
		marks.renew(iface);
		await deps.wait(MARK_READ_MS);
	}
}
