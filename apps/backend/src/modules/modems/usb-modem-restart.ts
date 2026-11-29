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

/**
 * Restart a USB modem whose control port no longer answers, by taking its USB
 * authorisation away and giving it back.
 *
 * This is the ONLY restart a hung modem leaves us: ModemManager's reset needs
 * the AT port that stopped answering, and once ModemManager has marked the
 * modem invalid there is no modem object to reset at all.
 *
 * QUALIFIED PER USB ID, NOTHING ELSE. Only the Fibocom FM350-GL in its RNDIS
 * composition (`0e8d:7127`) is listed, because it is the one module this
 * method has been measured on: re-authorising it fails its USB configuration
 * and the module then reboots itself about 30 s later, returning to USB about
 * 80 s after the write, with its stored settings applied and its AT port
 * answering again. A plain USB device reset does not reboot it. Other modules
 * have their own restart (ModemManager's reset) or none that was measured, and
 * a re-authorisation of those is a host-side re-probe at best.
 *
 * GUARDS. One restart at a time across the device; a per-device cooldown; the
 * USB id is re-read from the exact sysfs directory immediately before the
 * write, so a device that was swapped or re-enumerated in between is never
 * touched; and the authorisation is always given back, also when the first
 * write throws.
 */

import { readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { logger } from "../../helpers/logger.ts";

/** USB ids a re-authorisation is a measured module restart for. */
export const USB_RESTART_QUALIFIED_IDS: ReadonlySet<string> = new Set([
	// Fibocom FM350-GL, USB mode 41 (RNDIS).
	"0e8d:7127",
]);

/** No second restart of the same modem within this window. */
export const USB_RESTART_COOLDOWN_MS = 5 * 60_000;
/**
 * How long a dispatched restart is reported as "restarting": the module was
 * measured back on USB about 80 s after the write, and ModemManager probes it
 * after that. Past this bound the row reports what it sees again.
 */
export const USB_RESTART_BOUND_MS = 4 * 60_000;
/** How long the device stays deauthorised. */
export const USB_RESTART_HOLD_MS = 3_000;

export interface UsbRestartTarget {
	readonly stableKey: string;
	readonly ifname: string;
	/** Resolved sysfs directory of the USB device (the one with `authorized`). */
	readonly usbDir: string;
	/** Lowercase `vvvv:pppp`. */
	readonly vidPid: string;
}

export type UsbRestartReason = "network-type" | "not-responding";
export type UsbRestartAdmission = "ok" | "busy" | "cooldown" | "unqualified";
export type UsbRestartResult =
	| { readonly kind: "dispatched" }
	| { readonly kind: "refused"; readonly why: UsbRestartAdmission | "changed" }
	| { readonly kind: "failed" };

export interface UsbRestartDeps {
	readonly readFile: (path: string) => Promise<string>;
	readonly writeFile: (path: string, data: string) => Promise<void>;
	readonly realpath: (path: string) => Promise<string>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
	/** Test seam: where `/sys` lives. */
	readonly sysfsRoot: string;
}

export const defaultUsbRestartDeps: UsbRestartDeps = {
	readFile: (path) => readFile(path, "utf8"),
	writeFile: (path, data) => writeFile(path, data),
	realpath,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: () => Date.now(),
	sysfsRoot: "/",
};

const IFNAME_RE = /^[a-zA-Z0-9_.-]{1,15}$/;

let inFlight = false;
/** Last attempt per stable key, whatever its result. */
const lastAttempt = new Map<string, number>();

async function readUsbId(
	usbDir: string,
	deps: UsbRestartDeps,
): Promise<string | undefined> {
	try {
		const vid = (await deps.readFile(join(usbDir, "idVendor"))).trim();
		const pid = (await deps.readFile(join(usbDir, "idProduct"))).trim();
		return /^[0-9a-fA-F]{4}$/.test(vid) && /^[0-9a-fA-F]{4}$/.test(pid)
			? `${vid}:${pid}`.toLowerCase()
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The USB device behind a network interface, when it is one a restart is
 * qualified for. Walks up from the interface's `device` link to the first
 * directory that carries a USB device id, which is the device rather than one
 * of its interfaces.
 */
export async function resolveUsbRestartTarget(
	ifname: string,
	stableKey: string | undefined,
	deps: UsbRestartDeps = defaultUsbRestartDeps,
): Promise<UsbRestartTarget | undefined> {
	if (!stableKey || !IFNAME_RE.test(ifname)) return undefined;
	const devices = join(deps.sysfsRoot, "sys/devices");
	let dir: string;
	try {
		dir = await deps.realpath(
			join(deps.sysfsRoot, "sys/class/net", ifname, "device"),
		);
	} catch {
		return undefined;
	}
	while (dir.startsWith(`${devices}/`)) {
		const vidPid = await readUsbId(dir, deps);
		if (vidPid !== undefined) {
			return USB_RESTART_QUALIFIED_IDS.has(vidPid)
				? { stableKey, ifname, usbDir: dir, vidPid }
				: undefined;
		}
		dir = dirname(dir);
	}
	return undefined;
}

/** Whether a restart of this modem may start now. */
export function usbRestartAdmission(
	target: Pick<UsbRestartTarget, "stableKey" | "vidPid">,
	deps: Pick<UsbRestartDeps, "now"> = defaultUsbRestartDeps,
): UsbRestartAdmission {
	if (!USB_RESTART_QUALIFIED_IDS.has(target.vidPid)) return "unqualified";
	if (inFlight) return "busy";
	const last = lastAttempt.get(target.stableKey);
	if (last !== undefined && deps.now() - last < USB_RESTART_COOLDOWN_MS)
		return "cooldown";
	return "ok";
}

/** When the last restart of this modem was dispatched, while it is in bound. */
export function modemRestartingSince(
	stableKey: string,
	now: number = Date.now(),
): number | undefined {
	const at = lastAttempt.get(stableKey);
	return at !== undefined && now - at < USB_RESTART_BOUND_MS ? at : undefined;
}

/** When the last restart of this modem was attempted, if ever. */
export function lastModemRestartAt(stableKey: string): number | undefined {
	return lastAttempt.get(stableKey);
}

export async function restartUsbModem(
	target: UsbRestartTarget,
	reason: UsbRestartReason,
	deps: UsbRestartDeps = defaultUsbRestartDeps,
): Promise<UsbRestartResult> {
	const admission = usbRestartAdmission(target, deps);
	if (admission !== "ok") {
		logger.info("usb modem restart refused", {
			stable_key: target.stableKey,
			reason,
			why: admission,
		});
		return { kind: "refused", why: admission };
	}
	inFlight = true;
	try {
		// Re-read at the exact directory: a swapped or re-enumerated device is
		// never the one this request was made for.
		if ((await readUsbId(target.usbDir, deps)) !== target.vidPid) {
			logger.warn("usb modem restart refused: device changed", {
				stable_key: target.stableKey,
				reason,
			});
			return { kind: "refused", why: "changed" };
		}
		lastAttempt.set(target.stableKey, deps.now());
		logger.warn("restarting modem by USB re-authorisation", {
			stable_key: target.stableKey,
			ifname: target.ifname,
			usb_id: target.vidPid,
			reason,
		});
		const authorized = join(target.usbDir, "authorized");
		try {
			await deps.writeFile(authorized, "0");
			await deps.sleep(USB_RESTART_HOLD_MS);
		} catch (error) {
			logger.error("usb modem restart: deauthorisation failed", {
				stable_key: target.stableKey,
				error,
			});
			return { kind: "failed" };
		} finally {
			// Always given back: a device left deauthorised is gone until a reboot.
			try {
				await deps.writeFile(authorized, "1");
			} catch (error) {
				logger.error("usb modem restart: reauthorisation failed", {
					stable_key: target.stableKey,
					error,
				});
			}
		}
		return { kind: "dispatched" };
	} finally {
		inFlight = false;
	}
}

export function resetUsbModemRestartForTest(): void {
	inFlight = false;
	lastAttempt.clear();
}
