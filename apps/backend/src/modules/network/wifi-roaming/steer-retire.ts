/**
 * Takes the coordinator's locks off the radios: when the backend stops, when
 * steering is switched off, and after a start, for what an earlier backend on
 * this box left behind.
 *
 * Only a lock that is provably ours is cleared: its connection and version
 * are the recorded pair. Another writer's commit changes the version, and the
 * lock is then not ours any more.
 */

import { owns, parseOwned } from "./actuator-rules.ts";
import type { NmActuator, Station } from "./nm-actuator.ts";
import type { RunnerRadio, SteerRunner } from "./steer-runner.ts";

/** An attempt in flight ends within 35 s (a pre-shared key), and 5 s more. */
export const FLAG_OFF_MS = 40_000;
/** While locks are being taken off, the radios are read this often. */
export const RETIRE_READ_MS = 100;
/** After a clear was sent to a radio, the next one waits this long. */
export const RETIRE_AGAIN_MS = 1_000;
/** After a start the radios are read this often, for this long. */
export const SWEEP_EVERY_MS = 10_000;
export const SWEEP_FOR_MS = 120_000;
/** Sooner, while a leftover could not be cleared yet. */
export const SWEEP_AGAIN_MS = 1_000;

export type RetireWhy = "stop" | "flag-off";

/** A lock of ours that is still there, and what it waits for. */
export type Leftover = Readonly<{ radio: string; why: string }>;

/** The owned file names a lock: something may be left on this box. */
export function ownedLeft(text: string | null): boolean {
	const file = parseOwned(text);
	return file !== null && Object.keys(file.devices).length > 0;
}

type Look = Pick<NmActuator, "bind" | "owned" | "sample">;

const listOf = (left: ReadonlyMap<string, string>): readonly Leftover[] =>
	[...left].map(([radio, why]) => ({ radio, why }));

/** Whether a radio holds a lock of ours; null when it could not be read. */
async function ownedOn(
	actuator: Look,
	radio: RunnerRadio,
	notOf?: string,
): Promise<boolean | null> {
	const bound = await actuator.bind(radio.identity);
	if (!bound.ok) return null;
	const s = await actuator.sample(bound.value);
	if (!s.ok) return null;
	const { a2 } = s.value;
	if (notOf !== undefined && a2.marker?.instance === notOf) return false;
	return owns(actuator.owned(bound.value), a2);
}

export interface RetireDeps {
	readonly actuator: Look;
	readonly runner: Pick<
		SteerRunner,
		"busy" | "clearLeft" | "openOn" | "seal" | "step" | "stop"
	>;
	/** A start that has not finished sends nothing more. */
	readonly stopRestart: () => void;
	/** Every activated Wi-Fi radio of the box now; null when unreadable. */
	readonly radios: () => Promise<readonly RunnerRadio[] | null>;
	readonly now: () => number;
	readonly wait: (ms: number) => Promise<void>;
}

export class SteerRetire {
	private readonly left = new Map<string, string>();
	private readonly state = { over: false };
	private clearing: Promise<void> | null = null;

	constructor(private readonly deps: RetireDeps) {}

	/**
	 * Nothing new is sent from this call on. Resolves once every lock of ours
	 * is gone, or at the deadline with those that are not. `known`: the radios
	 * the last round saw locked by us. A second call can only shorten it.
	 */
	async begin(
		why: RetireWhy,
		budgetMs: number,
		known: readonly string[],
	): Promise<readonly Leftover[]> {
		const { runner, stopRestart, wait } = this.deps;
		const { left, state } = this;
		if (this.clearing === null) {
			runner.stop(why);
			stopRestart();
			for (const id of known) left.set(id, "unread");
			this.clearing = this.clearAll(why, left, state);
		}
		await Promise.race([this.clearing, wait(budgetMs)]);
		state.over = true;
		runner.seal(why);
		return listOf(left);
	}

	private async clearAll(
		why: RetireWhy,
		left: Map<string, string>,
		state: Readonly<{ over: boolean }>,
	): Promise<void> {
		const { runner, now, wait } = this.deps;
		const sentMs = new Map<string, number>();
		while (!state.over) {
			await runner.step();
			const radios = await this.deps.radios().catch(() => null);
			for (const radio of radios ?? []) {
				const { id } = radio;
				if (runner.openOn.includes(id)) {
					left.set(id, "open");
					continue;
				}
				const ours = await ownedOn(this.deps.actuator, radio);
				if (ours === false) left.delete(id);
				if (ours !== true) continue;
				const last = sentMs.get(id);
				if (last !== undefined && now() - last < RETIRE_AGAIN_MS) continue;
				if (!left.has(id)) left.set(id, "unsent");
				const not = await runner
					.clearLeft(radio, why, radios ?? [])
					.catch(() => "error");
				left.set(id, not ?? "open");
				if (not === null) sentMs.set(id, now());
			}
			if (radios !== null) {
				const here = new Set(radios.map((r) => r.id));
				for (const id of [...left.keys()]) if (!here.has(id)) left.delete(id);
				if (left.size === 0 && !runner.busy) return;
			}
			await wait(RETIRE_READ_MS);
		}
	}
}

export interface SweepDeps {
	readonly actuator: Look & Pick<NmActuator, "instance" | "qualification">;
	/** Every activated Wi-Fi radio of the box now; null when unreadable. */
	readonly radios: () => Promise<readonly RunnerRadio[] | null>;
	/** NetworkManager lets this radio be locked. */
	readonly patched: (radio: string, s: Station) => Promise<boolean>;
	/** Clear a lock of ours as a repair; why nothing was sent, or null. */
	readonly clear: (
		radio: RunnerRadio,
		box: readonly RunnerRadio[],
	) => Promise<string | null>;
	readonly now: () => number;
}

/** For two minutes from its first turn, at every level. */
export class SteerSweep {
	private startMs: number | null = null;
	private dueMs = 0;
	private reading = false;
	private readonly waiting = new Map<string, string>();
	/** Why it does not run, or null. */
	why: "nm-unqualified" | "no-counter" | null = null;
	/** The radios have been read once. */
	passed = false;

	constructor(private readonly deps: SweepDeps) {}

	get over(): boolean {
		const { startMs } = this;
		return startMs !== null && this.deps.now() > startMs + SWEEP_FOR_MS;
	}

	/**
	 * Over, with no request out any more, or with one that does not end. How the
	 * radio fares after its clear is not for the sweep to see.
	 */
	ended(requested: boolean): boolean {
		const { startMs } = this;
		if (startMs === null || !this.over) return false;
		return (
			!(requested || this.reading) ||
			this.deps.now() > startMs + SWEEP_FOR_MS + FLAG_OFF_MS
		);
	}

	/** What an earlier backend left and is still there. */
	get left(): readonly Leftover[] {
		return listOf(this.waiting);
	}

	async step(): Promise<void> {
		const now = this.deps.now();
		this.startMs ??= now;
		if (this.reading || this.over || now < this.dueMs) return;
		this.reading = true;
		try {
			await this.pass();
		} catch {
			// Read again at the next turn.
		} finally {
			this.dueMs =
				now + (this.waiting.size > 0 ? SWEEP_AGAIN_MS : SWEEP_EVERY_MS);
			this.reading = false;
		}
	}

	private async pass(): Promise<void> {
		const { actuator, clear, patched } = this.deps;
		const q = await actuator.qualification();
		this.why = !q.qualified
			? "nm-unqualified"
			: q.counter
				? null
				: "no-counter";
		if (this.why !== null) return;
		const radios = await this.deps.radios();
		if (radios === null) return;
		const here = new Set(radios.map((r) => r.id));
		for (const id of [...this.waiting.keys()])
			if (!here.has(id)) this.waiting.delete(id);
		for (const radio of radios) {
			const ours = await ownedOn(actuator, radio, actuator.instance);
			if (ours === null) continue;
			if (!ours) {
				this.waiting.delete(radio.id);
				continue;
			}
			// A stop may come while its clear is on its way.
			if (!this.waiting.has(radio.id)) this.waiting.set(radio.id, "unsent");
			const bound = await actuator.bind(radio.identity);
			this.waiting.set(
				radio.id,
				bound.ok && (await patched(radio.id, bound.value))
					? ((await clear(radio, radios)) ?? "open")
					: "no-actuator",
			);
		}
		this.passed = true;
	}
}
