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
	/**
	 * `busnum:devnum` when resolved. A re-enumeration gives a new device number,
	 * so a device that left and came back since is never the one restarted.
	 */
	readonly device: string;
}

export type UsbRestartReason = "network-type" | "not-responding" | "attach-apn";
export type UsbRestartAdmission = "ok" | "busy" | "cooldown" | "unqualified";
export type UsbRestartResult =
	| { readonly kind: "dispatched" }
	| {
			readonly kind: "refused";
			readonly why: UsbRestartAdmission | "changed" | "guard";
	  }
	| { readonly kind: "failed" };

/**
 * The right to restart one modem, held from before the write that needs it
 * until the restart ran. While it is held no other restart can start, so a
 * caller that admitted a restart before a 30 s mmcli write still has it after.
 */
export interface UsbRestartClaim {
	/**
	 * Restart now. `guard` is asked immediately before the sysfs write (after the
	 * device is re-read), so a modem that came back or started carrying traffic
	 * in the meantime is left alone.
	 */
	run(
		reason: UsbRestartReason,
		guard?: () => boolean | Promise<boolean>,
	): Promise<UsbRestartResult>;
	release(): void;
}

export interface UsbRestartDeps {
	readonly readFile: (path: string) => Promise<string>;
	readonly writeFile: (path: string, data: string) => Promise<void>;
	readonly realpath: (path: string) => Promise<string>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
	/** Test seam: where `/sys` lives. */
	readonly sysfsRoot: string;
}

/**
 * The clock every restart time is kept on, and compared against: monotonic, so
 * the wall clock's first NTP step after a cold boot without a kept RTC (often
 * days or months forward) cannot end a cooldown or a bound early.
 */
export const usbRestartClock = (): number => performance.now();

export const defaultUsbRestartDeps: UsbRestartDeps = {
	readFile: (path) => readFile(path, "utf8"),
	writeFile: (path, data) => writeFile(path, data),
	realpath,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: usbRestartClock,
	sysfsRoot: "/",
};

const IFNAME_RE = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,15}$/;

let inFlight = false;
/** Last attempt per stable key, whatever its result. */
const lastAttempt = new Map<string, number>();

async function readUsbId(
	usbDir: string,
	deps: UsbRestartDeps,
): Promise<{ vidPid: string; device: string } | undefined> {
	try {
		const vid = (await deps.readFile(join(usbDir, "idVendor"))).trim();
		const pid = (await deps.readFile(join(usbDir, "idProduct"))).trim();
		if (!/^[0-9a-fA-F]{4}$/.test(vid) || !/^[0-9a-fA-F]{4}$/.test(pid))
			return undefined;
		const bus = (await deps.readFile(join(usbDir, "busnum"))).trim();
		const dev = (await deps.readFile(join(usbDir, "devnum"))).trim();
		return { vidPid: `${vid}:${pid}`.toLowerCase(), device: `${bus}:${dev}` };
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
		const id = await readUsbId(dir, deps);
		if (id !== undefined) {
			return USB_RESTART_QUALIFIED_IDS.has(id.vidPid)
				? { stableKey, ifname, usbDir: dir, ...id }
				: undefined;
		}
		dir = dirname(dir);
	}
	return undefined;
}

/** Whether the USB device behind this interface reads at all, whatever its id. */
export async function usbDeviceReadable(
	ifname: string,
	deps: UsbRestartDeps = defaultUsbRestartDeps,
): Promise<boolean> {
	if (!IFNAME_RE.test(ifname)) return false;
	const devices = join(deps.sysfsRoot, "sys/devices");
	let dir: string;
	try {
		dir = await deps.realpath(
			join(deps.sysfsRoot, "sys/class/net", ifname, "device"),
		);
	} catch {
		return false;
	}
	while (dir.startsWith(`${devices}/`)) {
		if ((await readUsbId(dir, deps)) !== undefined) return true;
		dir = dirname(dir);
	}
	return false;
}

/** Whether a restart of this modem may start now, without taking it. */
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
	now: number = usbRestartClock(),
): number | undefined {
	const at = lastAttempt.get(stableKey);
	return at !== undefined && now - at < USB_RESTART_BOUND_MS ? at : undefined;
}

/**
 * When the last restart of this modem was attempted, if ever, on
 * {@link usbRestartClock}: compare it only with that clock, never show it as a
 * date.
 */
export function lastModemRestartAt(stableKey: string): number | undefined {
	return lastAttempt.get(stableKey);
}

/** Take the one restart slot for this modem, or say why not. */
export function claimUsbRestart(
	target: UsbRestartTarget,
	deps: UsbRestartDeps = defaultUsbRestartDeps,
):
	| { readonly ok: true; readonly claim: UsbRestartClaim }
	| { readonly ok: false; readonly why: UsbRestartAdmission } {
	const admission = usbRestartAdmission(target, deps);
	if (admission !== "ok") return { ok: false, why: admission };
	inFlight = true;
	let open = true;
	const release = () => {
		if (!open) return;
		open = false;
		inFlight = false;
	};
	return {
		ok: true,
		claim: {
			release,
			run: async (reason, guard) => {
				if (!open) return { kind: "refused", why: "busy" };
				try {
					return await dispatch(target, reason, guard, deps);
				} finally {
					release();
				}
			},
		},
	};
}

/** What stands at the target's path: that device, another one, or unreadable. */
async function deviceAtTarget(
	target: UsbRestartTarget,
	deps: UsbRestartDeps,
): Promise<"same" | "replaced" | "unreadable"> {
	const id = await readUsbId(target.usbDir, deps);
	if (id === undefined) return "unreadable";
	return id.vidPid === target.vidPid && id.device === target.device
		? "same"
		: "replaced";
}

/**
 * What a failed give-back left. "unconfigured" looks like the measured restart
 * path: the kernel sets `authorized` before it configures the device; an FM350
 * does not answer that configuration, so the write ends in ETIMEDOUT on a
 * device that is authorised and has no configuration, and the module then
 * reboots itself. A module that stays hung reads the same, so this expects the
 * reboot and does not prove it. The device is identified before and after its
 * state is read: those are separate reads, and a replacement in between would
 * answer for it. Anything else, an unreadable device included, stays a failure.
 */
async function failedGiveBack(
	target: UsbRestartTarget,
	error: unknown,
	deps: UsbRestartDeps,
): Promise<"unconfigured" | "failed" | "replaced"> {
	const before = await deviceAtTarget(target, deps);
	if (before === "replaced") return "replaced";
	if ((error as NodeJS.ErrnoException | null)?.code !== "ETIMEDOUT")
		return "failed";
	const read = async (name: string) =>
		(await deps.readFile(join(target.usbDir, name))).trim();
	let unconfigured = false;
	try {
		unconfigured =
			(await read("authorized")) === "1" &&
			(await read("bConfigurationValue")) === "";
	} catch {
		// Unreadable state proves nothing.
	}
	const after = await deviceAtTarget(target, deps);
	if (after === "replaced") return "replaced";
	return unconfigured && before === "same" && after === "same"
		? "unconfigured"
		: "failed";
}

/**
 * Write `authorized`. Only giving it BACK is retried: a failed take-away may
 * mean the device just left, and a retry could hit whatever enumerates at the
 * same path next, without the identity check the first write had. A give-back
 * is not retried either once another device is known to stand at that path.
 */
async function writeAuthorized(
	target: UsbRestartTarget,
	value: "0" | "1",
	deps: UsbRestartDeps,
): Promise<"written" | "failed" | "replaced"> {
	const path = join(target.usbDir, "authorized");
	const attempts = value === "1" ? 2 : 1;
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			await deps.writeFile(path, value);
			return "written";
		} catch (error) {
			const giveBack =
				value === "1" ? await failedGiveBack(target, error, deps) : "failed";
			if (giveBack === "unconfigured") {
				logger.info(
					"usb modem restart: modem reads authorised but not configured, its own restart is expected",
					{ stable_key: target.stableKey },
				);
				return "written";
			}
			logger.error(`usb modem restart: writing authorized=${value} failed`, {
				error,
			});
			// Seen once is enough: a later unreadable look does not undo it.
			if (giveBack === "replaced") return "replaced";
			if (attempt + 1 < attempts) await deps.sleep(1_000);
			if (value === "1" && (await deviceAtTarget(target, deps)) === "replaced")
				return "replaced";
		}
	}
	return "failed";
}

async function dispatch(
	target: UsbRestartTarget,
	reason: UsbRestartReason,
	guard: (() => boolean | Promise<boolean>) | undefined,
	deps: UsbRestartDeps,
): Promise<UsbRestartResult> {
	// Re-read at the exact directory: a swapped or re-enumerated device is never
	// the one this request was made for.
	if ((await deviceAtTarget(target, deps)) !== "same") {
		logger.warn("usb modem restart refused: device changed", {
			stable_key: target.stableKey,
			reason,
		});
		return { kind: "refused", why: "changed" };
	}
	if (guard !== undefined && !(await guard())) {
		logger.info("usb modem restart refused: no longer needed or not safe", {
			stable_key: target.stableKey,
			reason,
		});
		return { kind: "refused", why: "guard" };
	}
	lastAttempt.set(target.stableKey, deps.now());
	logger.warn("restarting modem by USB re-authorisation", {
		stable_key: target.stableKey,
		ifname: target.ifname,
		usb_id: target.vidPid,
		reason,
	});
	const deauthorised = (await writeAuthorized(target, "0", deps)) === "written";
	if (deauthorised) await deps.sleep(USB_RESTART_HOLD_MS);
	// Always given back: a device left deauthorised is gone until a reboot.
	const givenBack = await writeAuthorized(target, "1", deps);
	if (givenBack === "replaced") {
		logger.warn(
			"usb modem restart inconclusive: another device took the modem's place",
			{ stable_key: target.stableKey },
		);
		return { kind: "failed" };
	}
	if (givenBack === "failed") {
		logger.error("usb modem restart left the device deauthorised", {
			stable_key: target.stableKey,
		});
		return { kind: "failed" };
	}
	return deauthorised ? { kind: "dispatched" } : { kind: "failed" };
}

/** Claim, run and release in one go (a caller with nothing to do in between). */
export async function restartUsbModem(
	target: UsbRestartTarget,
	reason: UsbRestartReason,
	deps: UsbRestartDeps = defaultUsbRestartDeps,
	guard?: () => boolean | Promise<boolean>,
): Promise<UsbRestartResult> {
	const taken = claimUsbRestart(target, deps);
	if (!taken.ok) {
		logger.info("usb modem restart refused", {
			stable_key: target.stableKey,
			reason,
			why: taken.why,
		});
		return { kind: "refused", why: taken.why };
	}
	return taken.claim.run(reason, guard);
}

export function resetUsbModemRestartForTest(): void {
	inFlight = false;
	lastAttempt.clear();
}
