import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	forgetModemIdentity,
	rememberModemIdentity,
	resetModemIdentities,
} from "../../modules/modems/mode-choice-identity.ts";
import {
	loadModeChoiceKey,
	MODE_CHOICE_KEY_FILE,
	resetModeChoiceKeyCache,
} from "../../modules/modems/mode-choice-key.ts";
import {
	modemListReadStarts,
	nameModemLinks,
	resetModemUnitKeys,
} from "../../modules/modems/modem-unit-key.ts";
import {
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "../../modules/modems/modems-state.ts";

/** Made-up equipment identifiers; none belongs to a device. */
export const EQUIPMENT = {
	a: "a1".repeat(20),
	b: "b2".repeat(20),
	c: "c3".repeat(20),
} as const;

let priorDir: string | undefined;
let keyDir: string | undefined;

/** Give this process a device key of its own, in a private directory. */
export function useDeviceKey(): string {
	priorDir = process.env.CERALIVE_MODE_CHOICE_DIR;
	keyDir = mkdtempSync(join(tmpdir(), "modem-unit-key-"));
	process.env.CERALIVE_MODE_CHOICE_DIR = join(keyDir, "mode-choice");
	resetModeChoiceKeyCache();
	return keyDir;
}

/** Give this process a device key and make it, as the first modem to register does. */
export function useNewDeviceKey(): void {
	useDeviceKey();
	loadModeChoiceKey({ create: true });
}

/**
 * Another valid key in the place of the device key, as after the file was
 * replaced, or made anew by a release that clears nothing first.
 */
export function replaceDeviceKey(): void {
	const file = deviceKeyFile();
	rmSync(file, { force: true });
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, randomBytes(32), { mode: 0o600 });
	resetModeChoiceKeyCache();
}

/** A boot in which the device key cannot be read or made. */
export function loseDeviceKey(): void {
	// A path below a file can be neither opened nor created.
	process.env.CERALIVE_MODE_CHOICE_DIR = "/dev/null/mode-choice";
	resetModeChoiceKeyCache();
}

/** The file the device key is kept in. */
export function deviceKeyFile(): string {
	return join(process.env.CERALIVE_MODE_CHOICE_DIR ?? "", MODE_CHOICE_KEY_FILE);
}

/** The device key is gone from the disk, as after its directory was wiped. */
export function deleteDeviceKey(): void {
	rmSync(deviceKeyFile(), { force: true });
	resetModeChoiceKeyCache();
}

export function restoreDeviceKey(): void {
	if (keyDir === undefined) return;
	process.env.CERALIVE_MODE_CHOICE_DIR = join(keyDir, "mode-choice");
	resetModeChoiceKeyCache();
}

export function dropDeviceKey(): void {
	unlistModems();
	if (priorDir === undefined) delete process.env.CERALIVE_MODE_CHOICE_DIR;
	else process.env.CERALIVE_MODE_CHOICE_DIR = priorDir;
	if (keyDir !== undefined) rmSync(keyDir, { recursive: true, force: true });
	keyDir = undefined;
	resetModeChoiceKeyCache();
}

/** What ModemManager listing a modem leaves behind in this backend. */
export function listModem(
	id: number,
	ifname: string,
	equipmentId: string | undefined,
	extra: Partial<Modem> = {},
): void {
	setModem(id, {
		ifname,
		name: "Modem",
		sim_network: "",
		network_type: { supported: {}, active: null },
		...extra,
	});
	rememberModemIdentity(id, equipmentId);
	// The read that listed it names its link.
	nameModemLinks(modemListReadStarts());
}

/** A read of the modem list that no longer has these modems; their links stay. */
export function loseModem(...ids: number[]): void {
	for (const id of ids) {
		removeModem(id);
		forgetModemIdentity(id);
	}
	nameModemLinks(modemListReadStarts());
}

export function unlistModems(): void {
	for (const id of getModemIds()) removeModem(id);
	resetModemIdentities();
	resetModemUnitKeys();
}
