import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	rememberModemIdentity,
	resetModemIdentities,
} from "../../modules/modems/mode-choice-identity.ts";
import { resetModeChoiceKeyCache } from "../../modules/modems/mode-choice-key.ts";
import { resetModemUnitKeys } from "../../modules/modems/modem-unit-key.ts";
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

/** A boot in which the device key cannot be read or made. */
export function loseDeviceKey(): void {
	// A path below a file can be neither opened nor created.
	process.env.CERALIVE_MODE_CHOICE_DIR = "/dev/null/mode-choice";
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
}

export function unlistModems(): void {
	for (const id of getModemIds()) removeModem(id);
	resetModemIdentities();
	resetModemUnitKeys();
}
