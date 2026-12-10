/*
 * Extra Wi-Fi names for the hotspot, for a device that was set up for another
 * hotspot: the device keeps its saved name and password, and this hotspot
 * answers that name too.
 *
 * The access point reads the names from its `wpa_psk_file`, one line each:
 *
 *   ssid=<hex of the name's bytes> 00:00:00:00:00:00 <passphrase>
 *
 * The all-zero address lets any station use the line. The file is written
 * 0600 and replaced by rename, then every running hotspot is pointed at it
 * with `wpa_cli set_network <id> wpa_psk_file` and `RELOAD_WPA_PSK`. A refused
 * reload puts the previous file back.
 *
 * Only images whose access point reads `ssid=` lines say so in the release
 * record (`hotspot-extra-names`, and `hotspot-extra-names-sae` when WPA3
 * hotspots carry them too). Nothing here runs anywhere else, and older images
 * without a record count as not capable.
 *
 * Passwords are stored under a key named as the passwords it holds, never
 * logged, and never returned: a status carries the names only.
 */

import { open, rename, unlink } from "node:fs/promises";
import type {
	HotspotExtraNameProblem,
	HotspotExtraNamesStatus,
	SetHotspotExtraNamesInput,
	SetHotspotExtraNamesOutput,
} from "@ceraui/rpc/schemas";
import { HOTSPOT_EXTRA_NAME_LIMIT } from "@ceraui/rpc/schemas";

import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { execFileP } from "../../helpers/exec.ts";
import { logger } from "../../helpers/logger.ts";
import { getConfig, saveConfig } from "../config.ts";
import { onNetworkInterfacesChange } from "../network/network-interfaces.ts";
import { hasRecordedCapability } from "../system/board-capabilities.ts";
import { getAllHotspotCredentials } from "./hotspot-credentials.ts";
import { getWifiInterfacesByMacAddress } from "./wifi-connections.ts";
import type { HotspotSecurityId } from "./wifi-hotspot-security.ts";
import { canHotspot, hotspotApIfname } from "./wifi-hotspot-types.ts";

export { hasRecordedCapability };

export const HOTSPOT_EXTRA_NAMES_FILE = "/run/ceralive/hotspot-extra-names.psk";
export const WPA_CTRL_DIR = "/run/wpa_supplicant";

const NAME_MAX_BYTES = 32;
const PASSWORD_RE = /^[ -~]{8,63}$/;
/** C0 and C1 control characters and DEL. */
function hasControlCharacter(name: string): boolean {
	for (const char of name) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

export type HotspotExtraName = { name: string; password: string };
export type HotspotExtraNameInput = {
	name: string;
	password?: string | undefined;
};
export type HotspotExtraNameIssue =
	SetHotspotExtraNamesOutput["problems"][number];
export type RunningHotspot = { ifname: string; security: HotspotSecurityId };

export interface HotspotExtraNamesDeps {
	getConfig: () => RuntimeConfig;
	saveConfig: () => void;
	capabilities: () => Promise<{ supported: boolean; wpa3: boolean }>;
	runningHotspots: () => RunningHotspot[];
	/** Every hotspot's own name, running or not. */
	mainNames: () => string[];
	readFile: () => Promise<string | undefined>;
	/** Replace the file atomically, mode 0600. */
	writeFile: (contents: string) => Promise<void>;
	removeFile: () => Promise<void>;
	/** `wpa_cli -p <ctrl dir> -i <ifname> <args>`; resolves to its output. */
	wpaCli: (ifname: string, args: string[]) => Promise<string>;
	log: (msg: string) => void;
}

/**
 * Check a list as the owner sent it. A left-out or empty password keeps the
 * saved password of the entry with the same name. Names are kept exactly as
 * sent: a space is a valid name byte, and the device being matched has the
 * name exactly as it was saved there.
 */
export function validateHotspotExtraNames(
	input: readonly HotspotExtraNameInput[],
	saved: readonly HotspotExtraName[],
	mainNames: readonly string[],
): { entries: HotspotExtraName[]; problems: HotspotExtraNameIssue[] } {
	const entries: HotspotExtraName[] = [];
	const problems: HotspotExtraNameIssue[] = [];
	const seen = new Set<string>();
	const main = new Set(mainNames);
	const problem = (
		index: number,
		field: "name" | "password",
		reason: HotspotExtraNameProblem,
	) => problems.push({ index, field, reason });

	input.forEach(({ name, password }, index) => {
		const bytes = new TextEncoder().encode(name).length;
		if (bytes < 1 || bytes > NAME_MAX_BYTES)
			problem(index, "name", "name_length");
		else if (hasControlCharacter(name)) problem(index, "name", "name_charset");
		else if (main.has(name)) problem(index, "name", "same_as_main");
		else if (seen.has(name)) problem(index, "name", "duplicate");
		seen.add(name);

		let secret = password;
		if (secret === undefined || secret === "")
			secret = saved.find((entry) => entry.name === name)?.password;
		if (secret === undefined) problem(index, "password", "password_missing");
		else if (secret.length < 8 || secret.length > 63)
			problem(index, "password", "password_length");
		else if (
			!PASSWORD_RE.test(secret) ||
			secret.startsWith(" ") ||
			secret.endsWith(" ")
		)
			// The file's reader skips the blanks around the passphrase.
			problem(index, "password", "password_charset");
		else entries.push({ name, password: secret });
	});

	return problems.length > 0
		? { entries: [], problems }
		: { entries, problems };
}

function hex(name: string): string {
	return Buffer.from(name, "utf8").toString("hex");
}

/** The `wpa_psk_file` contents: one `ssid=` line per name. */
export function renderHotspotNamesFile(
	entries: readonly HotspotExtraName[],
): string {
	return entries
		.map(
			({ name, password }) =>
				`ssid=${hex(name)} 00:00:00:00:00:00 ${password}\n`,
		)
		.join("");
}

export function readHotspotExtraNames(
	config: RuntimeConfig,
): HotspotExtraName[] {
	return (config.hotspot_extra_name_passwords ?? []).slice(
		0,
		HOTSPOT_EXTRA_NAME_LIMIT,
	);
}

/** Every saved password once, for the log export to mask. */
export function hotspotExtraNamePasswords(config: RuntimeConfig): string[] {
	return [
		...new Set(readHotspotExtraNames(config).map(({ password }) => password)),
	];
}

async function writeFileAtomically(
	contents: string,
	target: string = HOTSPOT_EXTRA_NAMES_FILE,
): Promise<void> {
	const temp = `${target}.${process.pid}.tmp`;
	try {
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(contents);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, target);
	} catch (error) {
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

async function readFileIfPresent(): Promise<string | undefined> {
	const file = Bun.file(HOTSPOT_EXTRA_NAMES_FILE);
	return (await file.exists()) ? file.text() : undefined;
}

async function removeFileIfPresent(): Promise<void> {
	try {
		await unlink(HOTSPOT_EXTRA_NAMES_FILE);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function runningHotspotsNow(): RunningHotspot[] {
	return Object.values(getWifiInterfacesByMacAddress()).flatMap((iface) => {
		const ifname = hotspotApIfname(iface);
		if (ifname === undefined || !canHotspot(iface)) return [];
		return [{ ifname, security: iface.hotspot.security ?? "wpa2" }];
	});
}

function mainNamesNow(): string[] {
	const names = new Set<string>();
	for (const { ssid } of getAllHotspotCredentials()) if (ssid) names.add(ssid);
	for (const iface of Object.values(getWifiInterfacesByMacAddress()))
		if (canHotspot(iface) && iface.hotspot.name) names.add(iface.hotspot.name);
	return [...names];
}

export const defaultHotspotExtraNamesDeps: HotspotExtraNamesDeps = {
	getConfig,
	saveConfig,
	capabilities: async () => {
		const supported = await hasRecordedCapability("hotspot-extra-names");
		return {
			supported,
			wpa3:
				supported && (await hasRecordedCapability("hotspot-extra-names-sae")),
		};
	},
	runningHotspots: runningHotspotsNow,
	mainNames: mainNamesNow,
	readFile: readFileIfPresent,
	writeFile: (contents) => writeFileAtomically(contents),
	removeFile: removeFileIfPresent,
	wpaCli: async (ifname, args) =>
		(await execFileP("wpa_cli", ["-p", WPA_CTRL_DIR, "-i", ifname, ...args]))
			.stdout,
	log: (msg) => logger.info(msg),
};

/** Hotspots this process pointed at the file, to unset when the list empties. */
const applied = new Set<string>();
let lastStatus: HotspotExtraNamesStatus | undefined;

function networkId(statusText: string): string {
	const mode = /^mode=(.*)$/m.exec(statusText)?.[1]?.trim();
	const id = /^id=(\d+)$/m.exec(statusText)?.[1];
	if (mode !== "AP" || id === undefined)
		throw new Error("the interface is not an access point");
	return id;
}

async function expectOk(
	deps: HotspotExtraNamesDeps,
	ifname: string,
	args: string[],
): Promise<void> {
	const out = await deps.wpaCli(ifname, args);
	if (out.trim() !== "OK") throw new Error(`${args[0]} was refused`);
}

/** Point one hotspot's network `id` at the file, or unset it (`NULL`), and reload. */
async function pointAt(
	deps: HotspotExtraNamesDeps,
	ifname: string,
	id: string,
	value: string,
): Promise<void> {
	await expectOk(deps, ifname, ["set_network", id, "wpa_psk_file", value]);
	await expectOk(deps, ifname, ["raw", "RELOAD_WPA_PSK"]);
}

async function readNetworkId(
	deps: HotspotExtraNamesDeps,
	ifname: string,
): Promise<string> {
	return networkId(await deps.wpaCli(ifname, ["status"]));
}

function message(error: unknown): string {
	// Our own errors and wpa_cli's exit carry no file contents.
	return error instanceof Error ? error.message : "unknown error";
}

/** Bring every running hotspot in line with the saved names. */
export async function applyHotspotExtraNames(
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
): Promise<HotspotExtraNamesStatus> {
	const caps = await deps.capabilities();
	const entries = readHotspotExtraNames(deps.getConfig());
	const names = entries.map(({ name }) => name);
	const status = (
		state: HotspotExtraNamesStatus["state"],
		wpa3Skipped = false,
	): HotspotExtraNamesStatus => ({
		supported: caps.supported,
		wpa3: caps.wpa3,
		state,
		names,
		wpa3Skipped,
	});

	if (!caps.supported)
		return status(names.length === 0 ? "off" : "unsupported");

	const running = deps.runningHotspots();
	const runningNames = new Set(running.map(({ ifname }) => ifname));

	if (entries.length === 0) {
		for (const ifname of applied) {
			if (!runningNames.has(ifname)) continue;
			try {
				await pointAt(deps, ifname, await readNetworkId(deps, ifname), "NULL");
			} catch (error) {
				deps.log(`hotspot extra names: unset on ${ifname}: ${message(error)}`);
			}
		}
		applied.clear();
		await deps.removeFile().catch(() => undefined);
		return status("off");
	}

	const targets = running.filter(
		({ security }) => security !== "wpa3-sae" || caps.wpa3,
	);
	const wpa3Skipped = targets.length < running.length;

	const previous = await deps.readFile();
	const contents = renderHotspotNamesFile(entries);
	if (previous !== contents) await deps.writeFile(contents);
	if (targets.length === 0) return status("waiting", wpa3Skipped);

	for (const { ifname } of targets) {
		let id: string | undefined;
		try {
			id = await readNetworkId(deps, ifname);
			await pointAt(deps, ifname, id, `"${HOTSPOT_EXTRA_NAMES_FILE}"`);
			applied.add(ifname);
		} catch (error) {
			deps.log(
				`hotspot extra names: ${ifname} did not take the names: ${message(error)}`,
			);
			await restore(deps, ifname, id, previous);
			return status("failed", wpa3Skipped);
		}
	}
	deps.log(
		`hotspot extra names: ${entries.length} name(s) on ${targets
			.map(({ ifname }) => ifname)
			.join(", ")}`,
	);
	return status("active", wpa3Skipped);
}

/**
 * Put the previous file back after a refusal, best effort. `id` is unset when
 * the hotspot was never touched (it did not report an access point).
 */
async function restore(
	deps: HotspotExtraNamesDeps,
	ifname: string,
	id: string | undefined,
	previous: string | undefined,
): Promise<void> {
	try {
		if (previous !== undefined) {
			await deps.writeFile(previous);
			if (id !== undefined)
				await expectOk(deps, ifname, ["raw", "RELOAD_WPA_PSK"]);
		} else {
			await deps.removeFile();
			if (id !== undefined) await pointAt(deps, ifname, id, "NULL");
			applied.delete(ifname);
		}
	} catch (error) {
		deps.log(`hotspot extra names: restore on ${ifname}: ${message(error)}`);
	}
}

let inFlight: Promise<HotspotExtraNamesStatus> | undefined;
let rerun = false;

/** Serialised: a request during a pass runs one more pass after it. */
export function requestHotspotExtraNamesReconcile(
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
): Promise<HotspotExtraNamesStatus> {
	if (inFlight) {
		rerun = true;
		return inFlight;
	}
	inFlight = (async () => {
		let result: HotspotExtraNamesStatus;
		do {
			rerun = false;
			try {
				result = await applyHotspotExtraNames(deps);
			} catch (error) {
				deps.log(`hotspot extra names: ${message(error)}`);
				const caps = await deps.capabilities().catch(() => ({
					supported: false,
					wpa3: false,
				}));
				result = {
					supported: caps.supported,
					wpa3: caps.wpa3,
					state: "failed",
					names: readHotspotExtraNames(deps.getConfig()).map(
						({ name }) => name,
					),
					wpa3Skipped: false,
				};
			}
		} while (rerun);
		lastStatus = result;
		return result;
	})().finally(() => {
		inFlight = undefined;
	});
	return inFlight;
}

export async function getHotspotExtraNamesStatus(
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
): Promise<HotspotExtraNamesStatus> {
	return lastStatus ?? requestHotspotExtraNamesReconcile(deps);
}

/** What a host that applies nothing (mock or not capable) reports. */
export function previewHotspotExtraNamesStatus(
	config: RuntimeConfig,
	caps: { supported: boolean; wpa3: boolean },
): HotspotExtraNamesStatus {
	const names = readHotspotExtraNames(config).map(({ name }) => name);
	return {
		supported: caps.supported,
		wpa3: caps.wpa3,
		state:
			names.length === 0 ? "off" : caps.supported ? "waiting" : "unsupported",
		names,
		wpa3Skipped: false,
	};
}

export function persistHotspotExtraNames(
	entries: readonly HotspotExtraName[],
	deps: Pick<HotspotExtraNamesDeps, "getConfig" | "saveConfig">,
): void {
	const config = deps.getConfig();
	if (entries.length === 0) delete config.hotspot_extra_name_passwords;
	else
		config.hotspot_extra_name_passwords = entries.map((entry) => ({
			...entry,
		}));
	deps.saveConfig();
}

/**
 * Check, store and apply a new list. A list with a problem is refused as a
 * whole, and an image that cannot answer extra names stores nothing.
 */
export async function setHotspotExtraNames(
	input: SetHotspotExtraNamesInput,
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
	options: { apply?: boolean } = {},
): Promise<SetHotspotExtraNamesOutput> {
	const caps = await deps.capabilities();
	const config = deps.getConfig();
	if (!caps.supported)
		return {
			saved: false,
			problems: [],
			status: previewHotspotExtraNamesStatus(config, caps),
		};

	const { entries, problems } = validateHotspotExtraNames(
		input.entries,
		readHotspotExtraNames(config),
		deps.mainNames(),
	);
	if (problems.length > 0)
		return {
			saved: false,
			problems,
			status: previewHotspotExtraNamesStatus(config, caps),
		};

	persistHotspotExtraNames(entries, deps);
	const status =
		options.apply === false
			? previewHotspotExtraNamesStatus(deps.getConfig(), caps)
			: await requestHotspotExtraNamesReconcile(deps);
	return { saved: true, problems: [], status };
}

let unsubscribe: (() => void) | undefined;

/**
 * Boot wiring: apply once, then on every interface change. A hotspot that
 * starts or restarts gets a fresh network block without the file, and its
 * interface coming up is what reports that.
 */
export async function initHotspotExtraNames(
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
): Promise<void> {
	if (unsubscribe !== undefined) return;
	if (!(await deps.capabilities()).supported) return;
	unsubscribe = onNetworkInterfacesChange(() => {
		void requestHotspotExtraNamesReconcile(deps);
	});
	await requestHotspotExtraNamesReconcile(deps);
}

export function stopHotspotExtraNamesForTest(): void {
	unsubscribe?.();
	unsubscribe = undefined;
	applied.clear();
	lastStatus = undefined;
	rerun = false;
}
