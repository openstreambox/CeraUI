import {
	isLegalLifecycleTransition,
	type LifecycleState,
} from "@ceraui/rpc/schemas";
import type { StreamProfile } from "./stream-profile.ts";
import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";

export type SessionOwner = {
	readonly generation: number;
	readonly epoch: number;
};
export type SessionLiveness = "idle" | "streaming" | "unknown";

/**
 * Session writes are atomic with the transition guard, never its aftermath.
 * `startOwed` holds every idle commit while a legacy engine may still open the
 * session of a Start whose answer the box does not have: that commit becomes
 * `reconciling` with unknown liveness and keeps the OTA protection until a
 * read after the debt ends settles it.
 */
export function createSessionOwnership(
	deps: StreamSessionOrchestratorDeps,
	startOwed: () => boolean = () => false,
) {
	const initialLiveness =
		typeof deps.initialLiveness === "function"
			? deps.initialLiveness()
			: (deps.initialLiveness ?? "idle");
	let state: LifecycleState =
		initialLiveness === "unknown" ? "reconciling" : "idle";
	deps.seedLifecycleState?.(state);
	let generation = 0;
	let epoch = 0;
	let protectedForOta = false;
	let launches = 0;
	let launchesOver: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	let protectionRequired = initialLiveness === "unknown";
	let confirmedLiveness: SessionLiveness = initialLiveness;
	let published = false;
	// Confirmed cleanup can restore the same absent-sentinel baseline as boot.
	const sentinelAbsent = () =>
		typeof deps.initialLiveness !== "function" ||
		deps.initialLiveness() === "idle";
	const unprotectedBaseline = () =>
		!protectionRequired && launches === 0 && sentinelAbsent() && !startOwed();
	const capture = (): SessionOwner => ({ generation, epoch });
	const owns = (owner: SessionOwner) =>
		owner.generation === generation && owner.epoch === epoch;
	const invalidate = () => {
		epoch++;
		return capture();
	};
	const streamLiveness = (): SessionLiveness =>
		unprotectedBaseline() && state === "idle"
			? "idle"
			: confirmedLiveness === "streaming" &&
					protectedForOta &&
					state === "streaming"
				? "streaming"
				: "unknown";
	const publishUnconfirmed = () =>
		deps.setLivenessUnconfirmed?.(streamLiveness() === "unknown");
	const canTransition = (next: LifecycleState): boolean => {
		if (state !== next && !isLegalLifecycleTransition(state, next)) {
			deps.invariantViolation?.(state, next);
			return false;
		}
		return true;
	};
	const transition = (
		next: LifecycleState,
		profile?: StreamProfile,
	): boolean => {
		if (state === next && published) return true;
		if (!canTransition(next)) return false;
		state = next;
		deps.setLifecycleState?.(state, profile);
		published = true;
		publishUnconfirmed();
		return true;
	};
	const protect = () => {
		protectionRequired = true;
		if (!protectedForOta) {
			try {
				protectedForOta = deps.markStreamingForOta?.() !== false;
			} catch {
				protectedForOta = false;
			}
		}
		publishUnconfirmed();
	};
	const commit = (
		owner: SessionOwner,
		next: LifecycleState,
		liveness: SessionLiveness,
		profile?: StreamProfile,
	): boolean => {
		if (!owns(owner) || !canTransition(next)) return false;
		const owed = liveness === "idle" && startOwed();
		if (owed) {
			protect();
			if (!transition("reconciling", profile)) return false;
			confirmedLiveness = "unknown";
			deps.setStreamingStatus(false);
			publishUnconfirmed();
			return true;
		}
		if (liveness === "idle") {
			try {
				protectionRequired = deps.unmarkStreamingForOta?.() === false;
			} catch {
				protectionRequired = true;
			}
			if (!protectionRequired) protectedForOta = false;
		}
		if (
			!transition(
				liveness === "idle" && protectionRequired ? "reconciling" : next,
				profile,
			)
		)
			return false;
		confirmedLiveness = liveness;
		switch (liveness) {
			case "unknown":
				if (!unprotectedBaseline()) protect();
				break;
			case "streaming":
				protect();
				// Protection may predate this answer; the sentinel follows it now.
				try {
					if (deps.confirmStreamingForOta?.() === false)
						protectedForOta = false;
				} catch {
					protectedForOta = false;
				}
				deps.setStreamingStatus(true);
				break;
			case "idle":
				deps.setStreamingStatus(false);
				break;
		}
		publishUnconfirmed();
		return true;
	};
	publishUnconfirmed();
	return {
		get state() {
			return state;
		},
		get generation() {
			return generation;
		},
		streamLiveness,
		get launchPending() {
			return launches > 0;
		},
		/** Settles once no launch is tracked; undefined when none is. */
		launchesSettled: (): Promise<void> | undefined => {
			if (launches === 0) return undefined;
			launchesOver ??= Promise.withResolvers<void>();
			return launchesOver.promise;
		},
		capture,
		owns,
		invalidate,
		transition,
		commit,
		settleUnprotectedObservation: (owner: SessionOwner): boolean =>
			owns(owner) && unprotectedBaseline() && transition("idle"),
		protect,
		begin: () => {
			generation++;
			return invalidate();
		},
		trackLaunch: (launch: Promise<void>): Promise<void> => {
			launches++;
			publishUnconfirmed();
			return launch.finally(() => {
				launches--;
				publishUnconfirmed();
				if (launches === 0) {
					launchesOver?.resolve();
					launchesOver = undefined;
				}
			});
		},
	};
}

export type SessionOwnership = ReturnType<typeof createSessionOwnership>;
