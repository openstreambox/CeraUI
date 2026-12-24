/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Persistence for the update orchestrator's own state (Todo 36):
 * `/data/ceralive/update-state/agent.json`, atomic write (reuses the SAME
 * `writeFileAtomicSync` convention as Todo 31/33/etc — sibling temp file,
 * fsync, atomic rename), read+validated with the shared Zod schema so a
 * corrupt or foreign file is never silently trusted.
 */

import { mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import {
	type UpdateOrchestratorPersistedState,
	updateOrchestratorPersistedStateSchema,
} from "@ceraui/rpc/schemas";
import { z } from "zod";
import { writeFileAtomicSync } from "../../../helpers/config-loader.ts";
import { syncOrchestratorDirectory } from "./orchestrator-directory-sync.ts";
import {
	readStoredStateFile,
	readStoredStateFileSync,
	STORED_STATE_LIMITS,
} from "./stored-state-file.ts";
import { parseAuthorityJson } from "./strict-authority-json.ts";
import { initialOrchestratorState, type OrchestratorState } from "./types.ts";

export const ORCHESTRATOR_STATE_FILE = "/data/ceralive/update-state/agent.json";

let statePath = ORCHESTRATOR_STATE_FILE;

// Older images strictly validate agent.json after rollback. Keep the advisory
// record next to it so those images can still load their update authority.
const inactiveSlotFailureSchema = z
	.object({
		at: z.number(),
		reason: z.string(),
		syncStartedAt: z.number().optional(),
	})
	.strict();

function inactiveSlotFailurePath(filePath: string): string {
	return `${filePath}.inactive-slot`;
}

// Same reason: the idle hand-off of a package restart. A reader without that key
// refuses agent.json, and with it every stream start and update check.
const restartHandoffSchema = z
	.object({
		enteredAt: z.number(),
		streamEndedAt: z.number().int().positive(),
	})
	.strict();

function restartHandoffPath(filePath: string): string {
	return `${filePath}.restart-handoff`;
}

async function withRestartHandoff(
	state: OrchestratorState,
	filePath: string,
): Promise<OrchestratorState> {
	// 2026.12 images stored the key in agent.json itself. That copy still counts.
	if (state.phase !== "restarting-services" || state.restartStreamEndedAt)
		return state;
	try {
		const bytes = await readStoredStateFile(restartHandoffPath(filePath));
		if (bytes === null) return state;
		const handoff = restartHandoffSchema.parse(JSON.parse(bytes));
		if (handoff.enteredAt === state.enteredAt)
			return { ...state, restartStreamEndedAt: handoff.streamEndedAt };
	} catch {
		// Without it the engine restart waits for the normal idle time.
	}
	return state;
}

async function loadInactiveSlotFailure(
	filePath: string,
): Promise<OrchestratorState["inactiveSlotFailure"]> {
	try {
		const bytes = await readStoredStateFile(inactiveSlotFailurePath(filePath));
		if (bytes !== null)
			return inactiveSlotFailureSchema.parse(JSON.parse(bytes));
	} catch {
		// Advisory data does not determine whether an update can proceed.
	}
	return undefined;
}

export class OrchestratorRecoveryLoadError extends Error {
	override readonly name = "OrchestratorRecoveryLoadError";
	constructor(
		readonly terminalState: OrchestratorState,
		options?: ErrorOptions,
	) {
		super("Invalid persisted update authority; maintenance required", options);
	}
}

export function setOrchestratorStateFilePathForTest(path: string | null): void {
	statePath = path ?? ORCHESTRATOR_STATE_FILE;
}

export function orchestratorStateFilePath(): string {
	return statePath;
}

export function toPersisted(
	state: OrchestratorState,
): UpdateOrchestratorPersistedState {
	return {
		schema: 1,
		phase: state.phase,
		enteredAt: state.enteredAt,
		...(state.phase === "restarting-services" && state.restartStreamEndedAt
			? { restartStreamEndedAt: state.restartStreamEndedAt }
			: {}),
		progress: state.progress,
		failureReason: state.failureReason,
		packageCheck: state.packageCheck,
		osCheck: state.osCheck,
		...(state.slotSync ? { slotSync: state.slotSync } : {}),
		cellularOverrideId: state.cellularOverrideId,
		...(state.kernelAttempt ? { kernelAttempt: state.kernelAttempt } : {}),
		...(state.packageAttempt ? { packageAttempt: state.packageAttempt } : {}),
		...(state.recoveredNotice
			? { recoveredNotice: state.recoveredNotice }
			: {}),
		...(state.osStageDiscoveryRetryAt !== undefined
			? { osStageDiscoveryRetryAt: state.osStageDiscoveryRetryAt }
			: {}),
		...(state.osStageRecovery
			? { osStageRecovery: state.osStageRecovery }
			: {}),
	};
}

export function fromPersisted(
	persisted: UpdateOrchestratorPersistedState,
): OrchestratorState {
	return {
		phase: persisted.phase,
		enteredAt: persisted.enteredAt,
		...(persisted.phase === "restarting-services" &&
		persisted.restartStreamEndedAt
			? { restartStreamEndedAt: persisted.restartStreamEndedAt }
			: {}),
		progress: persisted.progress,
		failureReason: persisted.failureReason,
		packageCheck: persisted.packageCheck,
		osCheck: persisted.osCheck,
		...(persisted.slotSync ? { slotSync: persisted.slotSync } : {}),
		cellularOverrideId: persisted.cellularOverrideId,
		...(persisted.kernelAttempt
			? { kernelAttempt: persisted.kernelAttempt }
			: {}),
		...(persisted.packageAttempt
			? { packageAttempt: persisted.packageAttempt }
			: {}),
		...(persisted.recoveredNotice
			? { recoveredNotice: persisted.recoveredNotice }
			: {}),
		...(persisted.osStageDiscoveryRetryAt !== undefined
			? { osStageDiscoveryRetryAt: persisted.osStageDiscoveryRetryAt }
			: {}),
		...(persisted.osStageRecovery
			? { osStageRecovery: persisted.osStageRecovery }
			: {}),
	};
}

/**
 * Only ENOENT grants first-boot absence. Present authority is never salvaged or
 * replaced with defaults; invalid recovery retains its legacy terminal reason.
 */
export async function loadOrchestratorState(
	filePath = statePath,
): Promise<OrchestratorState | null> {
	let data: unknown;
	try {
		const bytes = await readStoredStateFile(filePath);
		if (bytes === null) return null;
		data = parseAuthorityJson(bytes);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new OrchestratorRecoveryLoadError(
			{
				...initialOrchestratorState(0),
				phase: "failed",
				failureReason: "os_stage_recovery_invalid",
			},
			{ cause: error },
		);
	}
	const parsed = updateOrchestratorPersistedStateSchema.safeParse(data);
	if (!parsed.success) {
		const record = z.record(z.string(), z.unknown()).safeParse(data);
		const legacy = updateOrchestratorPersistedStateSchema.safeParse({
			...(record.success ? record.data : {}),
			osStageRecovery: undefined,
			osStageDiscoveryRetryAt: undefined,
		});
		const terminal = legacy.success
			? fromPersisted(legacy.data)
			: initialOrchestratorState(0);
		throw new OrchestratorRecoveryLoadError(
			{
				...terminal,
				phase: terminal.phase === "quarantined" ? "quarantined" : "failed",
				progress: null,
				failureReason: terminal.failureReason ?? "os_stage_recovery_invalid",
			},
			{ cause: parsed.error },
		);
	}
	const state = await withRestartHandoff(fromPersisted(parsed.data), filePath);
	const failure = await loadInactiveSlotFailure(filePath);
	return failure ? { ...state, inactiveSlotFailure: failure } : state;
}

/**
 * The OS recovery record as it stands on disk right now, read synchronously so
 * a decision can compare it with the record it is about to act on. `undefined`
 * means no valid file could be read; callers treat that as "not the same".
 */
export function readPersistedOsStageRecoverySync(
	filePath = statePath,
): OrchestratorState["osStageRecovery"] | undefined {
	try {
		const text = readStoredStateFileSync(filePath, STORED_STATE_LIMITS.agent);
		if (text === null) return undefined;
		const parsed = updateOrchestratorPersistedStateSchema.safeParse(
			parseAuthorityJson(text),
		);
		return parsed.success
			? fromPersisted(parsed.data).osStageRecovery
			: undefined;
	} catch {
		return undefined;
	}
}

export function saveOrchestratorState(
	state: OrchestratorState,
	filePath = statePath,
	syncParent: (filePath: string) => void = syncOrchestratorDirectory,
): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const healthPath = inactiveSlotFailurePath(filePath);
	try {
		if (state.inactiveSlotFailure)
			writeFileAtomicSync(
				healthPath,
				JSON.stringify(state.inactiveSlotFailure),
			);
		else unlinkSync(healthPath);
	} catch {
		// Sidecar I/O is advisory. Always attempt the authoritative write.
	}
	const { restartStreamEndedAt, ...record } = toPersisted(state);
	const handoffPath = restartHandoffPath(filePath);
	try {
		if (restartStreamEndedAt)
			writeFileAtomicSync(
				handoffPath,
				JSON.stringify({
					enteredAt: state.enteredAt,
					streamEndedAt: restartStreamEndedAt,
				}),
			);
		else unlinkSync(handoffPath);
	} catch {
		// Advisory as well.
	}
	writeFileAtomicSync(filePath, JSON.stringify(record), {
		mode: 0o600,
	});
	syncParent(filePath);
}
