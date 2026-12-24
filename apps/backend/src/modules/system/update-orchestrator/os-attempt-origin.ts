import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeFileAtomicSync } from "../../../helpers/config-loader.ts";
import { orchestratorStateFilePath } from "./persistence.ts";
import {
	readStoredStateFileSync,
	STORED_STATE_LIMITS,
} from "./stored-state-file.ts";
import { parseAuthorityJson } from "./strict-authority-json.ts";

/**
 * The slots as they stood before one OS attempt let RAUC touch the target: the
 * boot it ran on, the slot it booted from and the slot RAUC was about to write.
 * Written when the attempt starts and again right before each launch. A settled
 * `unsafe` record is only proven against this, so a restart into the other slot
 * in between (A booted, B written, now booted from B with A as "other") can
 * never pass for an untouched layout.
 *
 * It is a file of its own next to the orchestrator state rather than a key in
 * it, so an older build that rolls back ignores it instead of rejecting the
 * whole state file.
 */
export const osAttemptOriginSchema = z
	.object({
		schema: z.literal(1),
		attemptId: z.uuid(),
		bootId: z.string().min(1),
		bootedSlot: z.string().min(1),
		targetSlot: z.string().min(1),
	})
	.strict();
export type OsAttemptOrigin = z.infer<typeof osAttemptOriginSchema>;

export const OS_ATTEMPT_ORIGIN_NAME = "os-attempt-origin.json";

function originPath(): string {
	return join(dirname(orchestratorStateFilePath()), OS_ATTEMPT_ORIGIN_NAME);
}

/** Replaces the origin with the one for the attempt about to launch. */
export function writeOsAttemptOrigin(origin: OsAttemptOrigin): void {
	const parsed = osAttemptOriginSchema.parse(origin);
	const path = originPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
	writeFileAtomicSync(path, JSON.stringify(parsed), { mode: 0o600 });
}

/**
 * The recorded origin, `null` when none was written, or `"unreadable"` when a
 * file is there but cannot be trusted. Callers treat both as "not proven".
 */
export function readOsAttemptOrigin(): OsAttemptOrigin | null | "unreadable" {
	try {
		const text = readStoredStateFileSync(
			originPath(),
			STORED_STATE_LIMITS.scalar,
		);
		if (text === null) return null;
		const parsed = osAttemptOriginSchema.safeParse(parseAuthorityJson(text));
		return parsed.success ? parsed.data : "unreadable";
	} catch {
		return "unreadable";
	}
}
