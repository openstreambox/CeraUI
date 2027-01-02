import { m } from "@ceraui/i18n/svelte";
import {
	canReuseWifiStationProfile,
	classifyWifiStationSecurity,
} from "@ceraui/rpc";
import type {
	AvailableWifiNetwork,
	HotspotSecurityId,
	NetifMessage,
	SimPukUnlockOutput,
	SimUnlockOutput,
	StatusMessage,
	WifiBand,
	WifiInterface,
} from "@ceraui/rpc/schemas";
import QRCode from "qrcode";

import { interfaceLabel } from "$lib/helpers/link-names";
import { formatGenerationRun } from "$lib/modem/operator-labels";
import { rpc } from "$lib/rpc/client";
import { getStatus } from "$lib/rpc/subscriptions.svelte";

// Re-export type
export type { WifiBand };

export const convertBytesToKbids = (bytes: number) => {
	return Math.round((bytes * 8) / 1024);
};

export const setNetif = async (
	name: string,
	ip: string | undefined,
	enabled: boolean,
) => {
	try {
		await rpc.network.configure({ name, ip, enabled });
	} catch (error) {
		console.error("Failed to configure network interface:", error);
		throw error;
	}
};

export const networkRenameWithError = (name: string, error?: string) => {
	name = networkRename(name);
	if (error) {
		name += ` (${error})`;
	}
	return name;
};

// The interface label lives with the link names (pure, no store imports), so
// the HUD store can use it without loading the RPC client.
export const networkRename = interfaceLabel;

export const getModemNetworkName = (name: string) => {
	const status = getStatus();
	if (!status?.modems) return "";
	const modem = Object.values(status.modems).find(
		(modem) => modem.ifname === name,
	);
	if (!modem?.status) return "";
	return `${modem.status.network} (${modem.status.network_type})`;
};

export const renameSupportedModemNetwork = (item: string): string =>
	formatGenerationRun(item);

export const getAvailableNetworks = (message?: NetifMessage) => {
	if (message) {
		return Object.values(message).filter((network) => !network.error);
	}
	return [];
};

export const getUsedNetworks = (message?: NetifMessage) => {
	if (message) {
		return Object.values(message).filter(
			(network) => !network.error && network.enabled,
		);
	}
	return [];
};

export const getTotalBandwidth = (message?: NetifMessage) => {
	if (message) {
		let bandwith = 0;
		Object.values(message).forEach((network) => {
			bandwith += convertBytesToKbids(network?.tp ?? 0);
		});

		return bandwith;
	} else return 0;
};

export const getWifiStatus = (
	wifiNetWork: StatusMessage["wifi"][keyof StatusMessage["wifi"]],
) => {
	if (wifiNetWork.hotspot) {
		return "hotspot";
	}
	if (wifiNetWork.conn) {
		return "connected";
	}
	return "disconnected";
};

export const getConnection = (
	wifiNetwork: StatusMessage["wifi"][keyof StatusMessage["wifi"]],
) => {
	if (wifiNetwork.conn && wifiNetwork.available) {
		return wifiNetwork.available.filter((available) => available.active)[0];
	} else return undefined;
};

export const getWifiBand = (freq: number) => {
	if (freq > 6000) {
		return m["wifiBands.band_6ghz"]();
	} else if (freq > 5000) {
		return m["wifiBands.band_5ghz"]();
	}
	return m["wifiBands.band_2_4ghz"]();
};

export const unlockSimPin = async (
	modemPath: string,
	pin: string,
): Promise<SimUnlockOutput> => {
	try {
		return await rpc.modems.unlockSim({ modemPath, pin });
	} catch (error) {
		console.error("Failed to unlock SIM:", error);
		throw error;
	}
};

export const unlockSimPuk = async (
	modemPath: string,
	puk: string,
	newPin: string,
): Promise<SimPukUnlockOutput> => {
	try {
		return await rpc.modems.unlockSimPuk({ modemPath, puk, newPin });
	} catch (error) {
		console.error("Failed to unlock SIM with PUK:", error);
		throw error;
	}
};

export const getWifiUUID = (
	network: Pick<AvailableWifiNetwork, "ssid" | "security">,
	iface: WifiInterface | undefined,
) => {
	const uuid = iface?.saved[network.ssid];
	if (!uuid) return undefined;
	return canReuseWifiStationProfile(
		classifyWifiStationSecurity(network.security),
		iface?.saved_key_mgmt?.[uuid],
	)
		? uuid
		: undefined;
};

// The WIFI-QR format (ZXing, and the phone cameras that follow it) reads `\ ; , :`
// as field structure, so an unescaped one inside a credential moves the field
// boundary and the scanner joins the wrong network. ONE pass over the character
// class is load-bearing: escaping the four in sequence re-escapes the backslashes
// the earlier steps just inserted.
function escapeWifiQrField(value: string): string {
	return value.replace(/[\\;,:]/g, "\\$&");
}

/**
 * The `T:` token of a WIFI-QR payload, and it is a CLOSED set on purpose.
 *
 * It is deliberately NOT `WifiSecurity`, which is the free-form nmcli SECURITY
 * string (`"WPA2"`, `"WPA1 WPA2 802.1X"`, `""` for open) a scan row carries.
 * That string is a DESCRIPTION of somebody else's network; this is an
 * INSTRUCTION to a phone's camera, and the two vocabularies do not overlap — a
 * scanner handed `WPA1 WPA2 802.1X` here reads an unknown auth type and refuses
 * the join. Narrowing the parameter is what makes an unhandled security mode a
 * compile error rather than an unjoinable QR.
 *
 * `WPA;R:1` is the `T:WPA` token plus the `R:` field that follows it.
 */
export type WifiQrSecurity = "WPA" | "WPA;R:1" | "WEP" | "nopass";

/**
 * The QR token for a hotspot's configured security mode.
 *
 * WPA3 has no `T:` value of its own. The WPA3 specification keeps `T:WPA` for
 * every network with a password and marks a WPA3-only one with `R:1`, which
 * tells the phone to use SAE and never PSK. `T:SAE` is not in it, and a phone
 * that does not know it refuses the whole code. Our WPA3 mode is SAE only, so
 * `R:1` is exact. Plain `T:WPA` would be wrong for it: the code SCANS PERFECTLY,
 * then a phone may offer a PSK handshake the AP will not accept, with nothing on
 * screen linking the two. An unset mode is WPA2 (`DEFAULT_HOTSPOT_SECURITY`),
 * whose payload is the one every hotspot had before the mode was selectable.
 */
export function hotspotQrSecurity(
	security: HotspotSecurityId | undefined,
): WifiQrSecurity {
	return security === "wpa3-sae" ? "WPA;R:1" : "WPA";
}

export async function generateWifiQr(
	ssid: string,
	password: string,
	encryption: WifiQrSecurity = "WPA",
): Promise<string> {
	if (!ssid) throw new Error("SSID is required");

	const qrData = `WIFI:T:${encryption};S:${escapeWifiQrField(ssid)};P:${escapeWifiQrField(password)};;`;

	return QRCode.toDataURL(qrData, {
		errorCorrectionLevel: "H",
		width: 256,
	});
}

export async function generateDeviceAccessQr(url: string): Promise<string> {
	if (!url) throw new Error("Device URL is required");

	return QRCode.toDataURL(url, {
		errorCorrectionLevel: "H",
		width: 256,
	});
}
