/**
 * What a starting backend does before it steers, because the one before it
 * may have left locks, and requests that have not arrived yet.
 *
 * It waits until no radio of the box is in an attempt. Then every radio gets
 * one write that gives its connection a new version, which the old requests
 * cannot pass: a clear where the lock is provably ours, a fence that changes
 * nothing else everywhere else. After that a roam that may still come is
 * waited for by the box gate.
 *
 * What the client holds is judged after these writes, never before them: a
 * fence on a lock of ours would keep the clear from going through.
 */

import {
	ATTEMPT_STATES,
	afterFence,
	type FenceAttempt,
	owns,
	singleAssociation,
} from "./actuator-rules.ts";
import type { NmActuator, Station } from "./nm-actuator.ts";
import type { GateEnded, SteerGate } from "./steer-gate.ts";
import { type Ending, REPLY_MS } from "./steer-operation.ts";
import {
	LAST_READ_MS,
	REFUSED_WAIT_MS,
	type RunnerRadio,
} from "./steer-runner.ts";

/** After these the clear, or somebody's later write, has fenced the radio. */
const CLEARED: ReadonlySet<Ending> = new Set([
	"cleared",
	"ambiguous",
	"lock-mismatch",
	"set-rejected",
]);

export type RestartStep = "clear" | "fence" | "done";

export interface RestartDeps {
	readonly actuator: Pick<
		NmActuator,
		| "applied"
		| "bind"
		| "clientBox"
		| "clientStates"
		| "ended"
		| "fence"
		| "owned"
		| "sample"
	>;
	readonly gate: Pick<SteerGate, "pending">;
	/** Whether NetworkManager lets it be locked; null when that is unknown. */
	readonly patched: (radio: string) => boolean | null;
	/** Clear a lock of ours as a repair; why nothing was sent, or null. */
	readonly clear: (radio: RunnerRadio) => Promise<string | null>;
	/** An operation is open on the box. */
	readonly busy: () => boolean;
	readonly now: () => number;
	readonly journal: (e: { radio: string; step: RestartStep }) => void;
}

type Work = {
	done: boolean;
	/** A write is on its way, or one just failed: not before then. */
	notBeforeMs: number;
	clearing: boolean;
	fence: {
		readonly station: Station;
		readonly attempt: FenceAttempt;
		readonly sentMs: number;
		refused: boolean;
	} | null;
};

export class SteerRestart {
	private radios: readonly RunnerRadio[] = [];
	private readonly works = new Map<string, Work>();
	/** A read has shown no radio of the box in an attempt. */
	private quiet = false;
	private stepping = false;
	private stopped = false;

	constructor(private readonly deps: RestartDeps) {}

	setRadios(radios: readonly RunnerRadio[]): void {
		this.radios = radios;
	}

	/** Nothing is sent from here on; what was not done stays undone. */
	stop(): void {
		this.stopped = true;
	}

	/** Its reads may be judged now. */
	done(radio: string): boolean {
		return this.works.get(radio)?.done === true;
	}

	/** A radio that cannot be locked has nothing of ours, and gets nothing. */
	private get left(): readonly RunnerRadio[] {
		return this.radios.filter((r) => this.deps.patched(r.id) !== false);
	}

	closed(): Readonly<{ radio: string | null; why: "restart" }> | null {
		if (!this.quiet) return { radio: null, why: "restart" };
		const left = this.left.find((r) => !this.done(r.id));
		return left === undefined ? null : { radio: left.id, why: "restart" };
	}

	/** An operation is over, a clear of this sequence or any other. */
	ended(e: GateEnded): void {
		const w = this.works.get(e.radio);
		if (w === undefined || w.done || e.op !== "clear") return;
		w.clearing = false;
		if (CLEARED.has(e.ending)) this.finish(e.radio, w);
	}

	async step(): Promise<void> {
		if (this.stepping || this.closed() === null) return;
		this.stepping = true;
		try {
			if (!this.quiet && !(await this.noAttempt())) return;
			this.quiet = true;
			for (const radio of this.left) {
				if (this.deps.patched(radio.id) === null) continue;
				const w = this.workOf(radio.id);
				if (w.done || w.clearing) continue;
				if (w.fence !== null) await this.follow(radio.id, w);
				else if (this.deps.now() >= w.notBeforeMs) await this.write(radio, w);
			}
		} finally {
			this.stepping = false;
		}
	}

	private workOf(radio: string): Work {
		const old = this.works.get(radio);
		if (old !== undefined) return old;
		const w = { done: false, notBeforeMs: 0, clearing: false, fence: null };
		this.works.set(radio, w);
		return w;
	}

	private finish(radio: string, w: Work): void {
		w.done = true;
		this.deps.journal({ radio, step: "done" });
	}

	/** No radio is in an attempt; `of`: of these interfaces. */
	private async noAttempt(of?: ReadonlySet<string>): Promise<boolean> {
		const { actuator } = this.deps;
		const box = await actuator.clientBox();
		const states = box === null ? null : await actuator.clientStates(box);
		return (
			states !== null &&
			![...states].some(
				([iface, s]) => ATTEMPT_STATES.has(s) && (of?.has(iface) ?? true),
			)
		);
	}

	private async write(radio: RunnerRadio, w: Work): Promise<void> {
		const { actuator, gate, journal } = this.deps;
		w.notBeforeMs = this.deps.now() + REFUSED_WAIT_MS;
		const bound = await actuator.bind(radio.identity);
		if (!bound.ok) return;
		const station = bound.value;
		const readMs = this.deps.now();
		const read = await actuator.sample(station);
		if (!read.ok) return;
		if (this.stopped) return;
		const { a2, k2 } = read.value;
		// Each try again: what is written over in between does not count.
		const from = singleAssociation(k2);
		gate.pending(radio.id, station, from, a2.bssid);
		if (owns(actuator.owned(station), a2)) {
			w.clearing = true;
			const why = await this.deps.clear(radio).catch(() => "error");
			if (why === null) journal({ radio: radio.id, step: "clear" });
			else w.clearing = false;
			return;
		}
		// Like every repair: beside no operation, and no attempt of the pair.
		const pair = new Set(
			this.radios
				.filter((r) => r.id === radio.id || r.ssid === radio.ssid)
				.map((r) => r.identity.ifname),
		);
		if (!(await this.noAttempt(pair))) return;
		const sent = await actuator.fence(
			station,
			"restart",
			a2,
			() =>
				!this.stopped &&
				!this.deps.busy() &&
				this.deps.now() - readMs <= LAST_READ_MS,
		);
		if (!sent.ok) return;
		const { attempt, reply } = sent.fence;
		const fence = {
			station,
			attempt,
			sentMs: this.deps.now(),
			refused: false,
		};
		w.fence = fence;
		journal({ radio: radio.id, step: "fence" });
		void reply.then((o) => {
			fence.refused = o.kind === "refused";
		});
	}

	/** Only a read shows whether the fence went through. */
	private async follow(radio: string, w: Work): Promise<void> {
		const { actuator } = this.deps;
		const f = w.fence;
		if (f === null) return;
		const again = () => {
			w.fence = null;
			w.notBeforeMs = Math.max(w.notBeforeMs, f.sentMs + REFUSED_WAIT_MS);
		};
		if (f.refused) return again();
		const read = await actuator.applied(f.station);
		if (!read.ok) {
			if (await actuator.ended(f.station)) again();
			return;
		}
		const verdict = afterFence(null, [f.attempt], read.value, new Set());
		if (verdict === "fence-unclaimed") {
			w.fence = null;
			this.finish(radio, w);
		} else if (verdict !== "pending" || this.deps.now() - f.sentMs >= REPLY_MS)
			again();
	}
}
