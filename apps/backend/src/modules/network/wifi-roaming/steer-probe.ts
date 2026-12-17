/**
 * Which radios NetworkManager lets be locked: each is asked with a request
 * that changes nothing (the wrong-version probe). One answer says nothing
 * about another radio, whose Wi-Fi client may be a different one.
 *
 * A yes holds for that radio under that NetworkManager. A no, or a radio that
 * cannot answer now, is asked again.
 */

import type { ProbeAnswer } from "./actuator-rules.ts";
import type { NmActuator, Station } from "./nm-actuator.ts";

export const PROBE_AGAIN_MS = 10_000;

export class SteerProbe {
	private readonly answers = new Map<
		string,
		{ nm: string; answer: ProbeAnswer; atMs: number }
	>();

	constructor(
		private readonly deps: Readonly<{
			actuator: Pick<NmActuator, "probe">;
			now: () => number;
		}>,
	) {}

	/** Ask, unless it is known or was asked just now. */
	async ask(radio: string, s: Station): Promise<boolean> {
		const nm = JSON.stringify(s.nm);
		const old = this.answers.get(radio);
		const now = this.deps.now();
		const known =
			old?.nm === nm &&
			(old.answer === "patched" || now - old.atMs < PROBE_AGAIN_MS);
		if (!known) {
			const answer = await this.deps.actuator.probe(s);
			this.answers.set(radio, { nm, answer, atMs: now });
		}
		return this.patched(radio) === true;
	}

	/** Yes, no, or null while it has not answered. */
	patched(radio: string): boolean | null {
		const answer = this.answers.get(radio)?.answer ?? "unknown";
		return answer === "unknown" ? null : answer === "patched";
	}

	gone(radio: string): void {
		this.answers.delete(radio);
	}
}
