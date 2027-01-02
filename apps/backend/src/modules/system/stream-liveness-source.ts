import type { LifecycleState } from "@ceraui/rpc/schemas";
import { getStreamLifecycleState } from "../streaming/stream-lifecycle-status.ts";
import { streamLiveness } from "../streaming/stream-liveness.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import { carryingTracker, getCarryingLiveness } from "./carrying.ts";
import type { StreamLiveness } from "./disruptive-action-gate.ts";
import { isStreamReconciliationCompleted } from "./stream-reconciliation-latch.ts";

export type StreamLivenessEvidence = {
	readonly carrying?: StreamLiveness;
	readonly reconciled: boolean;
	readonly live: boolean;
	readonly lifecycle: LifecycleState;
	readonly sentinel: "present" | "absent" | "unknown";
};

// The owner's published lifecycle can withhold leaf idle, never grant it.
export function deriveStreamLiveness(
	evidence: StreamLivenessEvidence,
): StreamLiveness {
	if (evidence.carrying === "streaming") return "streaming";
	if (evidence.live) return "streaming";
	if (evidence.carrying === "unknown") return "unknown";
	const confirmedIdle = evidence.reconciled && evidence.lifecycle === "idle";
	return confirmedIdle && evidence.sentinel === "absent" ? "idle" : "unknown";
}

let testSource: (() => StreamLiveness) | undefined;

/** Client evidence one request may leave out. The box's own stream is always
 * read in full. */
export type CarryingWaiver = {
	/** Only the restart window's blanket hold. */
	readonly waiveCarryingStartupHold?: boolean;
	/** All client traffic: a local operator accepted what a restart cuts. */
	readonly waiveCarrying?: boolean;
};

function carryingEvidence(waiver: CarryingWaiver): StreamLiveness {
	if (waiver.waiveCarrying) return "idle";
	return waiver.waiveCarryingStartupHold
		? carryingTracker.read(performance.now(), true)
		: getCarryingLiveness();
}

export function getStreamLiveness(waiver: CarryingWaiver = {}): StreamLiveness {
	if (testSource) return testSource();
	const leaf = streamLiveness();
	return deriveStreamLiveness({
		carrying: carryingEvidence(waiver),
		reconciled: isStreamReconciliationCompleted(),
		live: getIsStreaming() || leaf === "streaming",
		lifecycle: getStreamLifecycleState(),
		sentinel: leaf === "idle" ? "absent" : "unknown",
	});
}

/**
 * Only the carrying startup hold keeps the stream from reading idle: this
 * backend restarted within the boot less than two minutes ago, and nothing else
 * (the encoder, client traffic still qualifying) says busy. Refusal copy reads
 * it to say "just restarted" instead of "busy streaming"; admission never
 * reads it.
 */
export function isHeldOnlyByCarryingStartup(): boolean {
	return (
		getStreamLiveness() !== "idle" &&
		getStreamLiveness({ waiveCarryingStartupHold: true }) === "idle"
	);
}

/** What the box's own stream session alone says, without client carrying
 * evidence: idle, still waiting only for the startup reconciliation, or not yet
 * confirmed stopped. Refusal copy reads it to say which part of an unknown
 * answer is still being checked; admission never reads it. */
export type OwnStreamState = "idle" | "reconciling" | "unconfirmed";

export function getOwnStreamState(): OwnStreamState {
	if (testSource) return testSource() === "idle" ? "idle" : "unconfirmed";
	const leaf = streamLiveness();
	const evidence: StreamLivenessEvidence = {
		reconciled: isStreamReconciliationCompleted(),
		live: getIsStreaming() || leaf === "streaming",
		lifecycle: getStreamLifecycleState(),
		sentinel: leaf === "idle" ? "absent" : "unknown",
	};
	if (deriveStreamLiveness(evidence) === "idle") return "idle";
	return !evidence.reconciled &&
		deriveStreamLiveness({ ...evidence, reconciled: true }) === "idle"
		? "reconciling"
		: "unconfirmed";
}

export function isStreamConfirmedIdle(): boolean {
	return getStreamLiveness() === "idle";
}

export function setStreamLivenessSourceForTest(
	source: (() => StreamLiveness) | null,
): void {
	testSource = source ?? undefined;
}
