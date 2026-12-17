/**
 * When the coordinator runs: a round when the observer has read the radios and
 * at once when an operation ended, the open operation's reads when they are
 * due, and the sender's report every 250 ms while a link of ours is out.
 * Rounds never overlap, and nothing runs after `stop`.
 */

import type { SteerView } from "./steer-coordinator.ts";
import { MARK_READ_MS } from "./steer-mark-first.ts";

/** One-shot and repeating timers; each call returns its cancel. */
export interface LoopTimers {
	after(ms: number, run: () => void): () => void;
	every(ms: number, run: () => void): () => void;
}

export interface SteerLoopDeps {
	readonly round: (view: SteerView) => Promise<void>;
	readonly runner: Readonly<{
		dueMs(): number | null;
		step(): Promise<void>;
	}>;
	readonly timers: LoopTimers;
	readonly failed: (error: unknown) => void;
}

export class SteerLoop {
	private view: SteerView | null = null;
	private running: Promise<void> | null = null;
	private more = false;
	private stepping = false;
	private cancelStep: (() => void) | null = null;
	private stopped = false;

	constructor(private readonly deps: SteerLoopDeps) {}

	/** Run a round on this view; during one, another follows it. */
	round(view: SteerView): Promise<void> {
		this.view = view;
		return this.cycle();
	}

	/** Something changed: run a round now, on the last view. */
	again(): void {
		void this.cycle();
	}

	/** The round in flight ends; nothing new begins. */
	async stop(): Promise<void> {
		this.stopped = true;
		this.cancelStep?.();
		this.cancelStep = null;
		await this.running;
	}

	/** An operation may be open: see when its next read is due. */
	arm(): void {
		if (this.stopped || this.stepping) return;
		this.cancelStep?.();
		this.cancelStep = null;
		const ms = this.deps.runner.dueMs();
		if (ms === null) return;
		this.cancelStep = this.deps.timers.after(ms, () => {
			this.cancelStep = null;
			this.stepping = true;
			void this.deps.runner
				.step()
				.catch(this.deps.failed)
				.finally(() => {
					this.stepping = false;
					this.arm();
				});
		});
	}

	private cycle(): Promise<void> {
		this.more = true;
		this.running ??= this.rounds().finally(() => {
			this.running = null;
		});
		return this.running;
	}

	private async rounds(): Promise<void> {
		while (this.more && !this.stopped && this.view !== null) {
			this.more = false;
			await this.deps.round(this.view).catch(this.deps.failed);
			this.arm();
		}
	}
}

export interface MarkPollDeps {
	/** A link of ours is out of the bond. */
	readonly out: () => boolean;
	readonly streaming: () => boolean;
	readonly poll: () => Promise<void>;
	readonly timers: LoopTimers;
	readonly failed: (error: unknown) => void;
}

/**
 * The sender samples once a second, and the mark ends on what its samples say.
 * Asked once a second too, they could arrive a second late.
 */
export class SteerMarkPoll {
	private cancel: (() => void) | null = null;

	constructor(private readonly deps: MarkPollDeps) {}

	/** A mark was set or ended. */
	check(): void {
		const { out, streaming, timers, poll, failed } = this.deps;
		if (!out() || !streaming()) this.stop();
		else
			this.cancel ??= timers.every(MARK_READ_MS, () => {
				this.check();
				if (this.cancel !== null) void poll().catch(failed);
			});
	}

	stop(): void {
		this.cancel?.();
		this.cancel = null;
	}
}
