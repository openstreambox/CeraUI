import {
	SHAPER_CONFIG,
	ShaperUnavailableError,
	type SharedShaperUplink,
} from "./contracts.ts";

/**
 * How a failing shaper reports and retries.
 *
 * A failure that repeats on every 5 s tick would otherwise write a warning
 * (plus the tc command traces) 720 times an hour. The first failure of a kind
 * warns at once; the same failure only warns again as a periodic reminder.
 * After a few identical failures in a row the retries back off exponentially,
 * up to the maximum delay. A change of intent (stream start or stop, a
 * different set of shared uplinks) retries at once.
 */
export const SHAPER_FAILURE_POLICY = {
	reminderMs: 300_000,
	backoffAfter: 3,
	firstBackoffMs: 2 * SHAPER_CONFIG.tickMs,
	maxBackoffMs: 300_000,
} as const;

export interface ShaperFailureLogger {
	warn(message: string, meta: Record<string, unknown>): void;
	info(message: string, meta: Record<string, unknown>): void;
}

export interface UplinkShaperFailureReporterDeps {
	readonly now: () => number;
	readonly logger: ShaperFailureLogger;
}

/** What the shaper is trying to do, without the adaptive cap that moves every tick. */
export function shaperIntent(update: {
	readonly streaming: boolean;
	readonly sharedUplinks: readonly SharedShaperUplink[];
}): string {
	const uplinks = update.sharedUplinks
		.map((uplink) => `${uplink.ifname}:${uplink.mark}`)
		.sort();
	return `${update.streaming ? "streaming" : "idle"} ${uplinks.join(",")}`;
}

export class UplinkShaperFailureReporter {
	readonly #deps: UplinkShaperFailureReporterDeps;
	#intent: string | undefined;
	#signature: string | undefined;
	#failures = 0;
	#suppressed = 0;
	#lastWarnAt = 0;
	#retryAt = 0;

	constructor(deps: UplinkShaperFailureReporterDeps) {
		this.#deps = deps;
	}

	/** Whether this tick should try to apply `intent`. */
	shouldAttempt(intent: string): boolean {
		if (this.#signature === undefined) return true;
		if (intent !== this.#intent) return true;
		return this.#deps.now() >= this.#retryAt;
	}

	recordFailure(intent: string, error: unknown): void {
		const now = this.#deps.now();
		const reason =
			error instanceof ShaperUnavailableError
				? error.reason
				: "tc_apply_failed";
		// The adaptive cap appears in tc's error for a refused class; a rate that
		// moves between ticks is still the same failure.
		const signature = `${reason}\n${messageOf(error).replace(
			/\b\d+(?:\.\d+)?[KMG]?bit\b/g,
			"<rate>bit",
		)}`;
		if (intent !== this.#intent || signature !== this.#signature) {
			this.#intent = intent;
			this.#signature = signature;
			this.#failures = 1;
			this.#suppressed = 0;
			this.#lastWarnAt = now;
			this.#retryAt = 0;
			this.#deps.logger.warn(
				"uplink shaper unavailable; client sharing remains unshaped",
				{ err: error, reason, failures: 1 },
			);
			return;
		}
		this.#failures++;
		if (now - this.#lastWarnAt >= SHAPER_FAILURE_POLICY.reminderMs) {
			this.#deps.logger.warn(
				"uplink shaper still unavailable; client sharing remains unshaped",
				{
					err: error,
					reason,
					failures: this.#failures,
					suppressed: this.#suppressed,
					retryInMs: this.#backoffMs(),
				},
			);
			this.#lastWarnAt = now;
			this.#suppressed = 0;
		} else {
			this.#suppressed++;
		}
		this.#retryAt = now + this.#backoffMs();
	}

	recordSuccess(): void {
		if (this.#signature === undefined) return;
		this.#deps.logger.info("uplink shaper available again", {
			failures: this.#failures,
		});
		this.#intent = undefined;
		this.#signature = undefined;
		this.#failures = 0;
		this.#suppressed = 0;
		this.#retryAt = 0;
	}

	#backoffMs(): number {
		const over = this.#failures - SHAPER_FAILURE_POLICY.backoffAfter;
		if (over < 0) return 0;
		return Math.min(
			SHAPER_FAILURE_POLICY.maxBackoffMs,
			SHAPER_FAILURE_POLICY.firstBackoffMs * 2 ** over,
		);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
