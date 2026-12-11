import { OS_UPDATE_STATE_DIR } from "./os-manifest.ts";
import {
	readStoredStateFile,
	STORED_STATE_LIMITS,
	storedStateEntryPresent,
} from "./stored-state-file.ts";

export async function readActivationCancellation(): Promise<string | null> {
	return readStoredStateFile(
		`${OS_UPDATE_STATE_DIR}/activation-taken-back`,
		STORED_STATE_LIMITS.scalar,
	);
}

export async function readActivationArmed(
	path = `${OS_UPDATE_STATE_DIR}/activation-armed`,
): Promise<boolean> {
	return storedStateEntryPresent(path);
}
