// Taking back a staged OS image that is still waiting for its restart. The
// record is written before anything is undone, so an interrupted take-back
// finishes on a later pass instead of leaving half an arming behind.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { OS_STAGED_WAIT_MS } from "@ceraui/rpc/schemas";
import { z } from "zod";
import { writeFileAtomicSync } from "../../../helpers/config-loader.ts";
import { spawnWithTimeout } from "../../../helpers/spawn-policy.ts";
import { helperUnitBusyFromShow } from "../../devices/usb-helper-start.ts";
import { assertBoardUpdateAdmission } from "../board-update-admission.ts";
import { readActivationArmed } from "./os-activation-marker.ts";
import type { OsStageReceipt } from "./os-agent.ts";
import { OsAgentError } from "./os-identity.ts";
import { OS_UPDATE_STATE_DIR, type OsChannelManifest } from "./os-manifest.ts";
import type { OsStageControlLease } from "./os-stage-control-lease.ts";
import { OsStageError } from "./os-stage-error.ts";
import {
	readStoredStateFile,
	STORED_STATE_LIMITS,
} from "./stored-state-file.ts";
import { parseAuthorityJson } from "./strict-authority-json.ts";

type SpawnWithTimeout = typeof spawnWithTimeout;

export const OS_TAKE_BACK_FILE = "os-taken-back.json";

/** Image-owned so a separately upgraded backend can recognize older helpers. */
export async function supportsOsTakeBack(): Promise<boolean> {
	return (
		(await readStoredStateFile(
			"/usr/libexec/ceralive/rauc-take-back-version",
			STORED_STATE_LIMITS.scalar,
		).catch(() => null)) === "1\n"
	);
}

export { OS_STAGED_WAIT_MS };

const takeBackSchema = z
	.object({
		schema: z.literal(1),
		channel: z.enum(["stable", "beta", "drill"]),
		version: z.string().min(1),
		stagedAt: z.number().int().nonnegative(),
		serial: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		origin: z.enum(["owner", "timed"]),
		installKey: z
			.string()
			.regex(/^rootfs\.[0-9]+ [0-9TZ:.-]+ [1-9][0-9]*$/)
			.optional(),
		confirmed: z.literal(true).optional(),
	})
	.strict();
export type OsTakeBackRecord = z.infer<typeof takeBackSchema>;
export type OsTakeBackOrigin = OsTakeBackRecord["origin"];

export async function readOsTakeBack(
	dir = OS_UPDATE_STATE_DIR,
): Promise<OsTakeBackRecord | undefined> {
	const value = await readStoredStateFile(
		join(dir, OS_TAKE_BACK_FILE),
		STORED_STATE_LIMITS.receipt,
	);
	if (value === null) return undefined;
	const parsed = takeBackSchema.safeParse(parseAuthorityJson(value));
	if (!parsed.success) throw new OsAgentError("take_back_record_invalid");
	return parsed.data;
}

export function recordOsTakeBack(
	record: OsTakeBackRecord,
	dir = OS_UPDATE_STATE_DIR,
): void {
	writeFileAtomicSync(
		join(dir, OS_TAKE_BACK_FILE),
		JSON.stringify(takeBackSchema.parse(record)),
	);
}

/** A new stage replaces whatever was taken back before it. */
export function clearOsTakeBack(dir = OS_UPDATE_STATE_DIR): void {
	rmSync(join(dir, OS_TAKE_BACK_FILE), { force: true });
}

/**
 * Lets the taken-back manifest be admitted again. The stored serial is only
 * moved from the taken-back serial to the one just below it, so no manifest
 * older than the one taken back can come back through replay.
 */
export function rewindManifestSerial(
	record: OsTakeBackRecord,
	readSerial: () => Promise<number>,
	dir = OS_UPDATE_STATE_DIR,
	held: () => boolean = () => true,
): Promise<void> {
	return readSerial().then((stored) => {
		if (stored !== record.serial) return;
		// The read awaited; another owner of CONTROL may have staged since.
		if (!held()) throw new OsStageError("rauc_recovery_unproven");
		writeFileAtomicSync(
			join(dir, `manifest-serial.${record.channel}`),
			`${record.serial - 1}\n`,
		);
	});
}

export function takeBackMatchesReceipt(
	record: OsTakeBackRecord,
	receipt: OsStageReceipt | undefined,
): boolean {
	return (
		receipt === undefined ||
		(record.channel === receipt.channel &&
			record.version === receipt.version &&
			record.stagedAt === receipt.stagedAt)
	);
}

/** The automatic path never stages again the very manifest that was taken back. */
export function takenBackCandidate(
	record: OsTakeBackRecord | undefined,
	candidate: OsChannelManifest,
): boolean {
	return (
		record !== undefined &&
		record.channel === candidate.channel &&
		record.serial === candidate.serial &&
		record.version === candidate.version
	);
}

const ARM_UNIT = "ceralive-rauc-arm@arm.service";

/**
 * An arm whose `systemctl start` timed out can still be running. The helper
 * serialises its actions on one lock, so a disarm that ran first would be
 * undone by that arm. The disarm only counts once the arm unit is settled.
 */
async function assertArmUnitSettled(run: SpawnWithTimeout): Promise<void> {
	const result = await run(
		["systemctl", "show", "-p", "ActiveState,Job", ARM_UNIT],
		{ timeoutMs: 5_000 },
	);
	if (result.exitCode !== 0 || helperUnitBusyFromShow(result.stdout))
		throw new OsAgentError("activation_arm_unsettled");
}

/** Commits cancellation under the image helper's activation lock. */
export async function disarmOsActivation(
	control: OsStageControlLease,
	run: SpawnWithTimeout = spawnWithTimeout,
	readArmed: () => Promise<boolean> = readActivationArmed,
): Promise<void> {
	assertBoardUpdateAdmission();
	if (!control.held()) throw new OsStageError("rauc_recovery_unproven");
	await assertArmUnitSettled(run);
	// The probe awaited; the disarm starts only while CONTROL is still ours.
	if (!control.held()) throw new OsStageError("rauc_recovery_unproven");
	const result = await run(
		["systemctl", "start", "ceralive-rauc-arm@take-back.service"],
		{ timeoutMs: 30_000 },
	);
	if (result.exitCode !== 0)
		throw Object.assign(new OsAgentError("activation_disarm_failed"), {
			code: result.exitCode,
		});
	await assertArmUnitSettled(run);
	// An operator arm outside this process takes only the helper's own lock and
	// can finish between the two probes; the marker itself is the last word.
	if (await readArmed()) throw new OsAgentError("activation_arm_unsettled");
}
