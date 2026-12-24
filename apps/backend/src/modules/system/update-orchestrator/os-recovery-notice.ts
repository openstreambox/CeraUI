import {
	announceOsStageSettlement,
	notifyUpdate,
	type OsStageNoticeKind,
	openOsStageNotice,
} from "./notifications.ts";
import { osStageCandidateVersion, osStageNoticeId } from "./os-stage-retry.ts";
import type { OrchestratorState } from "./types.ts";

const kinds: Readonly<
	Record<"automatic" | "operator" | "unsafe", OsStageNoticeKind>
> = {
	automatic: "os-stage-retry",
	operator: "os-stage-operator",
	unsafe: "os-stage-unresolved",
};

function recoveryNotice(state: OrchestratorState, automaticInstalls: boolean) {
	const record = state.osStageRecovery;
	if (
		!record ||
		record.activeAttemptId !== null ||
		record.failedRounds < 1 ||
		record.reason === null
	)
		return undefined;
	return {
		// No tick takes a retry while automatic installs are off: ask for Install
		// now instead of promising a round that never starts.
		kind: kinds[
			record.mode === "automatic" && !automaticInstalls
				? "operator"
				: record.mode
		],
		id: osStageNoticeId(record.candidateKey),
		version: osStageCandidateVersion(record.candidateKey),
	};
}

export function replaceOsStageRecoveryNotice(
	state: OrchestratorState,
	automaticInstalls = true,
): void {
	const notice = recoveryNotice(state, automaticInstalls);
	if (notice) announceOsStageSettlement(notice.kind, notice.id, notice.version);
}

/** An open notice follows a changed setting; one that is gone stays gone. */
export function correctOsStageRecoveryNotice(
	state: OrchestratorState,
	automaticInstalls: boolean,
): void {
	const notice = recoveryNotice(state, automaticInstalls);
	if (!notice) return;
	const open = openOsStageNotice(notice.id);
	if (open !== undefined && open !== notice.kind)
		announceOsStageSettlement(notice.kind, notice.id, notice.version);
}

export function hydrateOsStageRecoveryNotice(
	state: OrchestratorState,
	automaticInstalls: boolean,
): void {
	const notice = recoveryNotice(state, automaticInstalls);
	if (notice) notifyUpdate(notice);
}
