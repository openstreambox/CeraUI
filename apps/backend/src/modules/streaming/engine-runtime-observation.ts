import { AsyncLocalStorage } from "node:async_hooks";
import type { BoundStream } from "./authority-stop.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

type RuntimeObservation = {
	readonly current: () => boolean;
	readonly uncertainStatus: () => void;
	readonly quarantine: (target: BoundStream) => void;
	readonly adopt: (binding: BoundStream | undefined) => void;
	readonly silent?: (proof: SilenceProof) => void;
};
const observations = new AsyncLocalStorage<RuntimeObservation>();

export function withRuntimeObservationOwner(
	observation: RuntimeObservation,
	query: () => Promise<EngineRuntimeState>,
): Promise<EngineRuntimeState> {
	return observations.run(observation, query);
}

export function reportRuntimeAdoption(binding: BoundStream | undefined): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.adopt(binding);
}

export function reportRuntimeQuarantine(target: BoundStream): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.quarantine?.(target);
}

export function currentRuntimeObservationOwner(): () => boolean {
	return observations.getStore()?.current ?? (() => true);
}

export function currentRuntimeObservationUncertainty(): () => void {
	const observation = observations.getStore();
	return () => {
		if (observation?.current()) observation.uncertainStatus?.();
	};
}

export function classifyRuntimeState(
	state: unknown,
	streaming: unknown,
): EngineRuntimeState {
	if (state === "streaming" && streaming) return "streaming";
	if (state === "idle" && !streaming) return "idle";
	return "unknown";
}

/**
 * The engine was reachable, accepted the status subscription and said nothing
 * at all before the query gave up. The answer stays `unknown`: silence alone
 * is not idle. It only counts together with other evidence (the carrying line
 * an earlier backend left, or, with an `empty_snapshot` proof only, an engine
 * that started after the stream's marker was dated), because a running
 * session reports its status.
 */
export function currentRuntimeObservationSilence(): (
	proof?: SilenceProof,
) => void {
	const observation = observations.getStore();
	return (proof = "no_report") => {
		if (observation?.current()) observation.silent?.(proof);
	};
}

/**
 * What followed the silent window: `empty_snapshot` is the engine's valid
 * answer naming no session; `no_report` an answer that reports nothing (an
 * engine without the method, or a result the binding cannot parse), which
 * counts only where the binding reads every status the engine can send.
 */
export type SilenceProof = "empty_snapshot" | "no_report";
