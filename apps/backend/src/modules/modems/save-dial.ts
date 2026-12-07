/*
 * What became of the dial around a modem save.
 *
 * The save's answer is the profile's state in NetworkManager, read after the
 * dial, and not the exit code of `nmcli conn up`. The two disagree in ways
 * that reach the person saving:
 *
 *  - NetworkManager dials a profile by itself as soon as it is written. An Up
 *    sent in that moment can be refused, or can replace that dial, and in both
 *    cases the profile may be up although nmcli reported a failure.
 *  - `nmcli -w` gives up after its wait while the activation carries on.
 *  - A connection that came up can be gone again before the answer is sent.
 *
 * So the profile is read once the Up has returned, and for as long as
 * NetworkManager is still working on it the read is repeated until the save's
 * wait is over. The same read serves a save that found NetworkManager already
 * dialling: it starts no dial of its own and waits for that one.
 */
import {
	type ConnectionUUID,
	nmConnect,
	nmConnGetFields,
} from "../network/network-manager.ts";

/**
 * How long a save waits for the connection, counted from the start of its
 * dial. The writes before it take up to 4 s on a board and the dialog treats a
 * save as pending for 25 s, so the answer is there well inside that. A dial
 * that needs longer keeps running in NetworkManager; the save then says the
 * modem is not connected, which is true at that moment, and the dialog takes
 * the notice away once the modem reports its connection.
 */
export const SAVE_DIAL_WAIT_S = 10;

const READ_EVERY_MS = 500;

/** `changing` covers both `activating` and `deactivating`. */
export type ProfileActivation = "up" | "changing" | "idle" | "unknown";

export interface SaveDialDeps {
	readonly up: (uuid: ConnectionUUID, waitS: number) => Promise<boolean>;
	readonly read: (uuid: ConnectionUUID) => Promise<ProfileActivation>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

/**
 * `GENERAL.STATE` of `nmcli connection show <uuid>` is empty for a profile
 * NetworkManager is not holding, and `activating`, `activated` or
 * `deactivating` for one it is.
 */
async function readProfileActivation(
	uuid: ConnectionUUID,
): Promise<ProfileActivation> {
	const fields = await nmConnGetFields(uuid, ["GENERAL.STATE"] as const).catch(
		() => undefined,
	);
	if (!fields) return "unknown";
	const state = (fields[0] ?? "").trim();
	if (state === "activated") return "up";
	return state === "" || state === "deactivated" ? "idle" : "changing";
}

const defaultDeps: SaveDialDeps = {
	up: (uuid, waitS) => nmConnect(uuid, waitS),
	read: readProfileActivation,
	sleep: (ms) => Bun.sleep(ms),
	now: () => performance.now(),
};

/**
 * Read the profile until it is up, has settled idle, or the wait is over.
 *
 * One idle read is not final: after a dial that failed, NetworkManager retries
 * a profile that may autoconnect, and between two attempts the profile reads
 * idle. Two idle reads in a row are taken as the end of it.
 *
 * `undefined` means the state could not be read, so nothing is known.
 */
async function settle(
	uuid: ConnectionUUID,
	deadlineAt: number,
	deps: SaveDialDeps,
): Promise<boolean | undefined> {
	let idleBefore = false;
	for (;;) {
		const state = await deps.read(uuid);
		if (state === "up") return true;
		if (state === "unknown") return undefined;
		if (deps.now() >= deadlineAt) return false;
		if (state === "idle" && idleBefore) return false;
		idleBefore = state === "idle";
		await deps.sleep(READ_EVERY_MS);
	}
}

/**
 * Dial the profile and say whether it is up afterwards. When the state cannot
 * be read, nmcli's own answer to the Up is all there is.
 */
export async function dialModemProfile(
	uuid: ConnectionUUID,
	deps: SaveDialDeps = defaultDeps,
): Promise<boolean> {
	const deadlineAt = deps.now() + SAVE_DIAL_WAIT_S * 1000;
	const answered = await deps.up(uuid, SAVE_DIAL_WAIT_S);
	return (await settle(uuid, deadlineAt, deps)) ?? answered;
}

/** Wait for a dial NetworkManager is already running, without starting one. */
export function watchModemProfile(
	uuid: ConnectionUUID,
	deps: SaveDialDeps = defaultDeps,
): Promise<boolean | undefined> {
	return settle(uuid, deps.now() + SAVE_DIAL_WAIT_S * 1000, deps);
}
