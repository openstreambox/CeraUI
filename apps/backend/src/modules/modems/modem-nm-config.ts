import { normalizeModemConnectionFields } from "@ceraui/rpc/schemas";
import type {
	ConnectionUUID,
	NetworkManagerConnectionModemConfig,
} from "../network/network-manager.ts";
import { resolveGsmAutoconfigSupport } from "./gsm-autoconfig.ts";
import type { ModemConfig } from "./modems-state.ts";

export function sanitizeModemConfigForNetworkManager(config: ModemConfig) {
	Object.assign(
		config,
		normalizeModemConnectionFields(config, resolveGsmAutoconfigSupport()),
	);

	const fields = {
		"gsm.apn": config.apn,
		"gsm.username": config.username,
		"gsm.password": config.password,
		"gsm.password-flags": !config.password ? "4" : "0",
		"gsm.home-only": config.roaming ? "no" : "yes",
		"gsm.network-id": config.network,
		"gsm.auto-config": config.autoconfig ? "yes" : "no",
	} satisfies NetworkManagerConnectionModemConfig;

	return fields;
}

/**
 * Write settings with NetworkManager's lookup over a stored password.
 *
 * NetworkManager merges the stored password into a write that clears it and,
 * finding one, turns its own lookup off again: the profile would end with no
 * APN at all. So the password goes first, in a write of its own.
 */
export async function writeLookupOverPassword(
	uuid: ConnectionUUID,
	fields: Record<string, string>,
	setFields: (
		uuid: ConnectionUUID,
		fields: Record<string, string>,
	) => Promise<boolean>,
	/** Runs between the two writes. */
	beforeWrite?: () => Promise<void>,
): Promise<boolean> {
	const cleared = await setFields(uuid, {
		"gsm.password": "",
		"gsm.password-flags": "4",
	});
	if (!cleared) return false;
	await beforeWrite?.();
	return setFields(uuid, fields);
}
