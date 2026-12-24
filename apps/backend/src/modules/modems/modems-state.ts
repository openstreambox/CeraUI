/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { randomUUID } from "node:crypto";
import { forgetModemRecoveryLogs } from "./automatic-recovery-log.ts";
import { getGsmOperatorName } from "./gsm-operators-cache.ts";
import type {
	ModemId,
	NetworkScanResult,
	NetworkType,
	SimLockRequired,
} from "./mmcli.ts";
import type { ModemStatus } from "./modem-registration.ts";
import type { ApnHint } from "./provider-apn.ts";
import type { SimPresence } from "./sim-presence.ts";
import { carryRadioRegistration } from "./state/radio-registration.ts";

export type SimLock = {
	required: SimLockRequired;
	remainingAttempts?: number;
};

export type ModemConfig = {
	conn?: string; // e.g. nmUuid
	autoconfig: boolean; // will only apply if `setup.has_gsm_autoconfig` is true
	apn: string;
	username: string;
	password: string;
	roaming: boolean;
	network: string;
	/**
	 * What the dialog may say about the APN, from CeraUI's records: the provider
	 * database chose the APN in use (`apn-provenance.ts`), or it lists nothing
	 * for the SIM's network while NetworkManager picks the APN. Not written to
	 * NetworkManager; the wire derives `apn_source` from it. `undefined` clears
	 * it on a save that no longer applies.
	 */
	apn_hint?: ApnHint | undefined;
};

export type AvailableNetwork = {
	name: string;
	availability?: NetworkScanResult["availability"];
};

export type Modem = {
	tac?: string; // Model allocation only; never retain the full IMEI here.
	ifname: string; // e.g. wwan0
	name: string; // e.g. "QUECTEL Broadband Module - 00000"
	sim_network: string;
	home_network?: string | undefined;
	model?: string; // raw mmcli model, e.g. "RM520N-GL" — undefined if mmcli has no data
	manufacturer?: string; // raw mmcli manufacturer, e.g. "Quectel" — undefined if absent
	firmware?: string; // raw mmcli revision — undefined if absent
	network_type: {
		supported: Record<string, NetworkType>; // e.g. { '2g': '2g', '3g': '3g', '3g4g': '3g4g', '4g': '4g' }
		active: string | null; // e.g. '3g4g'
	};
	/**
	 * The UNFOLDED `(allowed, preferred)` catalog, as mmcli reported it.
	 *
	 * `network_type.supported` is keyed by the ALLOWED-SET label, so
	 * `mmConvertNetworkTypes` keeps exactly one entry per label and discards every
	 * other `preferred` the modem advertised for it. That fold is correct for the
	 * coarse selector and destroys the one distinction the 5G-preference module
	 * exists to offer — `allowed: 4g,5g; preferred: 5g` and `allowed: 4g,5g;
	 * preferred: 4g` are one label. This is the same payload, unfolded.
	 */
	radio_modes?: {
		supported: readonly NetworkType[];
		current?: NetworkType;
	};
	is_scanning?: true;
	inhibit?: true; // don't bring up automatically
	config?: ModemConfig;
	status?: ModemStatus;
	/**
	 * The data call failed or never started (`modem-ready-activation.ts`):
	 * `true` while so, `false` once the modem connected again, absent if it
	 * never happened.
	 */
	data_connection_failed?: boolean;
	/**
	 * Status reads stopped answering (`refreshModemStatus`): `true` after two
	 * failed reads in a row, `false` once a read answers again, absent if it
	 * never happened. The row keeps its last reading either way.
	 */
	not_responding?: boolean;
	/**
	 * The bearer reads connected but its probes fail and no stream traffic says
	 * otherwise (`dead-bearer-recovery.ts`): `true` while so, `"carrier_page"`
	 * while the carrier's own web page is all that answers, `false` once data
	 * flows again, absent if it never happened. The row says "No data".
	 */
	data_path_lost?: boolean | "carrier_page";
	/**
	 * Whether ModemManager can SEE a card in this modem. Absent means the read
	 * could not answer — never "no SIM"; see `sim-presence.ts`, which owns the
	 * distinction between this and the presence of an NM connection profile.
	 */
	sim_presence?: SimPresence;
	/**
	 * The SIM's own number(s), as mmcli reported them. SENSITIVE — never logged.
	 * Absent means the carrier published none, which is the ordinary case.
	 */
	own_numbers?: Array<string>;
	/**
	 * The SIM's ICCID, from the SIM object rather than the modem's own `-K`
	 * payload — so a status refresh cannot re-read it and it is PRESERVED across
	 * polls (like `config`, its sibling from the same read). A card swap
	 * re-registers the modem, which is what replaces it.
	 */
	iccid?: string;
	sim_lock?: SimLock;
	available_networks?: Record<string, AvailableNetwork>;
	network_scan?: {
		generation: number;
		phase: "scanning" | "completed" | "failed";
		failure?: "timed_out" | "failed";
	};
	removed?: true;
};

const modemsState: Record<ModemId, Modem> = {};
/**
 * One entry per registration of a modem at its index: `token` for checks in
 * this process, `id` for clients (`registration_id` on the wire). Both are new
 * each time the index is registered and kept while the row is only updated.
 */
const modemRegistrations = new Map<ModemId, { token: symbol; id: string }>();
/**
 * ModemManager's device identifier for each registered index: the key the
 * row's NetworkManager profile was found by (`gsm.device-id`). In memory only
 * and never on the wire. ModemManager numbers its modems again when it
 * restarts, so one index can name another modem afterwards; this is what tells
 * the two apart (`modemReadNamesAnotherModem`).
 */
const modemDeviceIds = new Map<ModemId, string>();

export function getModems() {
	return modemsState;
}

export function getModemIds(): Array<ModemId> {
	return Object.keys(modemsState).map(Number);
}

export function getModem(id: ModemId) {
	return modemsState[id];
}

/** An index can be reused after detach. Updates to a registered row keep its token. */
export function modemRegistrationToken(id: ModemId): symbol | undefined {
	return modemRegistrations.get(id)?.token;
}

/** The registration's opaque id as clients see it; undefined when the index is empty. */
export function modemRegistrationId(id: ModemId): string | undefined {
	return modemRegistrations.get(id)?.id;
}

export function setModem(id: ModemId, modem: Modem) {
	if (modemsState[id] === undefined)
		modemRegistrations.set(id, { token: Symbol(), id: randomUUID() });
	carryRadioRegistration(modemsState[id], modem);
	modemsState[id] = modem;
}

export function removeModem(id: ModemId) {
	modemRegistrations.delete(id);
	modemDeviceIds.delete(id);
	forgetModemRecoveryLogs(id);
	delete modemsState[id];
}

/** Record the device identifier the registration read; empty or absent forgets it. */
export function rememberModemDeviceId(
	id: ModemId,
	deviceId: string | undefined,
): void {
	const value = deviceId?.trim();
	if (value) modemDeviceIds.set(id, value);
	else modemDeviceIds.delete(id);
}

export function modemDeviceIdForId(id: ModemId): string | undefined {
	return modemDeviceIds.get(id);
}

export function getAvailableNetworksForModem(modem: Modem) {
	if (!modem.config || modem.config.network === "") {
		return modem.available_networks || {};
	}

	const networks = Object.assign({}, modem.available_networks);
	if (!modem.available_networks) {
		networks[modem.config.network] = {
			name:
				getGsmOperatorName(modem.config.network) ||
				`Operator ID ${modem.config.network}`,
		};
	} else if (!modem.available_networks[modem.config.network]) {
		networks[modem.config.network] = {
			name: "Test",
			availability: "unavailable",
		};
	}

	return networks;
}
