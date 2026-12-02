/**
 * The sender's delivery reports, kept for the rules that change a Wi-Fi radio,
 * and the last check before such a change is sent (the send fence).
 *
 * Reads only. Reports come from the sender port's replies; `lists` says where
 * the published link list stands. Every time is CLOCK_MONOTONIC in ms.
 */

import type { SenderStats } from "@ceraui/srtla-send/control";
import {
	type DeadTrigger,
	type FenceRefusal,
	findReceipt,
	type ListState,
	type MovePath,
	type PlannedBaseline,
	plannedFence,
	probeFence,
	type ReceiptResult,
	ReportHistory,
	receiptReportOf,
	rescueFence,
	type SteerReport,
	type StreamState,
	setupLockFence,
	streamState,
	type Trigger,
} from "./steer-receipt.ts";

/** Before a send the sender is asked until its sample is at most this old. */
export const FENCE_SAMPLE_MS = 400;
/** It samples once a second; give up a little later. */
export const FENCE_WAIT_MS = 1_300;
export const FENCE_POLL_MS = 100;

/** Whether a stream runs, and which one. */
export type StreamView = Readonly<{
	state: "idle" | "starting" | "streaming";
	/** Counts stream starts. */
	epoch: number;
}>;

/** What a request was decided on, to be checked again when it is sent. */
export type FenceBasis =
	| Readonly<{ kind: "idle"; epoch: number }>
	| Readonly<{ kind: "planned"; epoch: number; baseline: PlannedBaseline }>
	| Readonly<{ kind: "rescue"; epoch: number; trigger: DeadTrigger }>
	| Readonly<{
			kind: "rescue-setup";
			epoch: number;
			trigger: DeadTrigger;
			/** The interface of the radio to lock. */
			partner: string;
	  }>
	| Readonly<{
			kind: "probe";
			epoch: number;
			outage: Trigger & Readonly<{ sinceMs: number }>;
			/** The interface of the radio the probe moves. */
			mover: string;
	  }>;

export type SendRefusal = FenceRefusal | "stream-started" | "stream-changed";

export interface SteerSenderDeps {
	readonly now: () => number | undefined;
	/** Ask the sender for its report now; it arrives through `note`. */
	readonly poll: () => Promise<void>;
	readonly wait: (ms: number) => Promise<void>;
	readonly stream: () => StreamView;
	readonly lists: (report: SteerReport | undefined) => ListState;
}

export class SteerSender {
	readonly history = new ReportHistory();
	/** The last reply had every field the rules need; null before any reply. */
	complete: boolean | null = null;

	constructor(private readonly deps: SteerSenderDeps) {}

	/** A reply of the owned sender, or null when it is gone. */
	note(stats: SenderStats | null): void {
		if (stats === null) {
			this.history.clear();
			this.complete = null;
			return;
		}
		const report = receiptReportOf(stats);
		this.complete = report !== undefined;
		if (report !== undefined) this.history.add(report);
		// What came before describes a sender that can no longer be judged.
		else this.history.clear();
	}

	get stream(): StreamView {
		return this.deps.stream();
	}

	state(): StreamState {
		const now = this.deps.now();
		const { state } = this.deps.stream();
		if (state === "idle") return "idle";
		return now === undefined
			? "unavailable"
			: streamState(state, this.history.newest, now);
	}

	lists(): ListState {
		return this.deps.lists(this.history.newest);
	}

	receipt(
		want: Readonly<{ mover: string; path: MovePath; sinceMs?: number }>,
	): ReceiptResult {
		return findReceipt(this.history, want);
	}

	/** Wait for a sample new enough that a healthy link passes the fence. */
	async refresh(): Promise<void> {
		const start = this.deps.now();
		if (start === undefined) return;
		for (;;) {
			await this.deps.poll();
			const now = this.deps.now();
			const sampled = this.history.newest?.sampledMs;
			if (now === undefined || now - start >= FENCE_WAIT_MS) return;
			if (
				sampled !== undefined &&
				sampled <= now &&
				now - sampled <= FENCE_SAMPLE_MS
			)
				return;
			await this.deps.wait(FENCE_POLL_MS);
		}
	}

	/** The send fence: synchronous, on what is known this instant. */
	fence(basis: FenceBasis): SendRefusal | null {
		const now = this.deps.now();
		if (now === undefined) return "no-report";
		const stream = this.deps.stream();
		if (basis.kind === "idle")
			return stream.state !== "idle" || stream.epoch !== basis.epoch
				? "stream-started"
				: null;
		if (stream.state === "idle" || stream.epoch !== basis.epoch)
			return "stream-changed";
		const newest = this.history.newest;
		const lists = this.lists();
		switch (basis.kind) {
			case "planned":
				return plannedFence(basis.baseline, newest, now, lists);
			case "rescue":
				return rescueFence(basis.trigger, this.history, now, lists);
			case "rescue-setup":
				return setupLockFence(
					basis.trigger,
					basis.partner,
					this.history,
					now,
					lists,
				);
			case "probe":
				return probeFence(basis.outage, basis.mover, this.history, now, lists);
		}
	}
}
