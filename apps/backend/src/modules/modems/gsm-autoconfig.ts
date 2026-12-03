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
 * Whether this device can honour "Automatic APN" at all.
 *
 * The answer used to be the STATIC `setup.has_gsm_autoconfig` key — and no
 * shipped `setup.json` carries it, so on every board in the field it read
 * `undefined`, i.e. falsy. That made the Automatic-APN switch a dead control in
 * both directions: `sanitizeModemConfigForNetworkManager` forced
 * `gsm.auto-config: no` AND reset `config.autoconfig` to `false`, so the
 * operator's choice was discarded on the way to NetworkManager and again on the
 * way back to the wire. Board-measured on a Rock 5B+ (2026-08-16): the switch
 * was turned on, the dialog reported success and closed, `nmcli` still read
 * `gsm.auto-config: no`, and reopening the dialog showed the switch off again.
 *
 * This is the same drift class as `setup.sound_device_dir` (see
 * `alsa-card-scan.ts`): a static value packaged into a separately-versioned
 * `.deb`, describing a capability the running system can simply be ASKED about.
 *
 * Resolution, highest authority first:
 *
 *  1. an EXPLICIT `setup.has_gsm_autoconfig` boolean — an image that states the
 *     answer is trusted in BOTH directions, including an explicit `false` opt-out;
 *  2. read `gsm.auto-config` from a real GSM profile, or check the
 *     versions of NetworkManager and nmcli when the GSM inventory is empty;
 *  3. `false` — nothing has answered yet, so the capability is not claimed.
 *
 * A later successful profile read can still prove support after a failed
 * version check.
 */

import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import { shouldMockWifi } from "../../mocks/providers/wifi.ts";
import { setup } from "../setup.ts";

/** A real profile read takes precedence over version evidence. */
let probedSupport: "profile" | "version" | false | undefined;
let versionProbe: Promise<boolean | undefined> | undefined;

const VERSION_READ_TIMEOUT_MS = 2_000;

/** NetworkManager first shipped the property in 1.22, including nmcli support. */
function versionSupportsGsmAutoconfig(version: string): boolean | undefined {
	const parts = /^(\d+)\.(\d+)\.\d+$/.exec(version);
	if (!parts) return undefined;
	const [, major, minor] = parts;
	return Number(major) > 1 || (Number(major) === 1 && Number(minor) >= 22);
}

async function probeVersions(): Promise<boolean | undefined> {
	const opts = { timeout: VERSION_READ_TIMEOUT_MS };
	try {
		const daemon = await run(
			"nmcli",
			["--get-values", "VERSION", "general", "status"],
			opts,
		);
		const daemonSupport = versionSupportsGsmAutoconfig(daemon.trim());
		if (daemonSupport !== true) return daemonSupport;
		// The daemon and client can be from different packages during an upgrade.
		const client = await run("nmcli", ["--version"], opts);
		// The words around the version are translated by nmcli.
		const [, version] =
			/^[^\r\n]*\bnmcli\b[^\r\n]*[ \t](\d+\.\d+\.\d+)$/.exec(client.trim()) ??
			[];
		return version === undefined
			? undefined
			: versionSupportsGsmAutoconfig(version);
	} catch {
		return undefined;
	}
}

/** Cache a definite version answer without creating even a temporary GSM profile. */
export async function probeGsmAutoconfigWithoutProfile(): Promise<void> {
	if (
		typeof setup.has_gsm_autoconfig === "boolean" ||
		probedSupport ||
		shouldMockWifi()
	)
		return;
	versionProbe ??= probeVersions();
	const pending = versionProbe;
	const supported = await pending;
	// A later empty-inventory read can retry a failed or unrecognized answer.
	if (supported === undefined && versionProbe === pending)
		versionProbe = undefined;
	recordGsmAutoconfigEvidence(supported ? "version" : false);
}

/**
 * Record what NetworkManager answered when asked for `gsm.auto-config`.
 *
 * Only a POSITIVE answer is sticky. A failed read is recorded too, but a later
 * successful one overrides it — an nmcli call can fail for reasons that say
 * nothing about the property (a profile that vanished mid-read), and refusing
 * to ever revise the answer would strand the capability off for the process
 * lifetime over one transient.
 */
export function recordGsmAutoconfigProbe(supported: boolean): void {
	recordGsmAutoconfigEvidence(supported ? "profile" : false);
}

function recordGsmAutoconfigEvidence(
	evidence: "profile" | "version" | false,
): void {
	if (
		probedSupport === evidence ||
		(probedSupport === "profile" && evidence === "version")
	)
		return;
	if (probedSupport && !evidence) {
		// Keep the positive answer; log so a real regression is still visible.
		logger.debug(
			"gsm.auto-config probe failed after a successful one; keeping supported=true",
		);
		return;
	}
	const previous = getProbedGsmAutoconfigSupport();
	const supported = evidence !== false;
	probedSupport = evidence;
	if (previous !== supported)
		logger.info(
			`NetworkManager gsm.auto-config support probed as ${supported ? "AVAILABLE" : "unavailable"}`,
		);
}

/** The probe's own answer, or `undefined` when nothing has probed yet. */
export function getProbedGsmAutoconfigSupport(): boolean | undefined {
	return probedSupport === undefined ? undefined : probedSupport !== false;
}

/** Test seam — drops the probed answer so a suite starts from "unprobed". */
export function resetGsmAutoconfigProbe(): void {
	probedSupport = undefined;
	versionProbe = undefined;
}

/**
 * Whether "Automatic APN" may be offered and written on this device.
 *
 * Read this instead of `setup.has_gsm_autoconfig` — every consumer must agree,
 * or the wire echo and the NetworkManager write disagree about the same switch.
 */
export function resolveGsmAutoconfigSupport(source?: "profile"): boolean {
	if (typeof setup.has_gsm_autoconfig === "boolean") {
		return setup.has_gsm_autoconfig;
	}
	return source === "profile"
		? probedSupport === "profile"
		: Boolean(probedSupport);
}
