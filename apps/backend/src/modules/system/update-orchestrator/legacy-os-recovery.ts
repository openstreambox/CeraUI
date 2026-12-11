import { z } from "zod";
import { sha256Hex } from "../../../helpers/crypto.ts";
import { osAttemptOriginSchema } from "./os-attempt-origin.ts";
import { orchestratorStateFilePath } from "./persistence.ts";
import {
	readStoredStateFileSync,
	STORED_STATE_LIMITS,
} from "./stored-state-file.ts";

/** Root support transcribes the origin from evidence captured before RAUC wrote. */
export const legacyOsRecoveryRequestSchema = z
	.object({
		agentSha256: z.string().regex(/^[a-f0-9]{64}$/),
		origin: osAttemptOriginSchema.extend({ bootId: z.uuid() }),
	})
	.strict();

export type LegacyOsRecoveryRequest = z.infer<
	typeof legacyOsRecoveryRequestSchema
>;

export function legacyOsRecoveryAgentMatches(digest: string): boolean {
	const bytes = readStoredStateFileSync(
		orchestratorStateFilePath(),
		STORED_STATE_LIMITS.agent,
	);
	return bytes !== null && sha256Hex(bytes) === digest;
}
