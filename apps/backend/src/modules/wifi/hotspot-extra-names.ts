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
 * with `wpa_cli set_network <id> wpa_psk_file` and `RELOAD_WPA_PSK`, under
 * each hotspot adapter's lock. A refused reload puts the previous file back on
 * every hotspot the pass touched, and a clear removes the file only once every
 * hotspot has let it go.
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
import { nmDeviceProp } from "../network/network-manager.ts";
import { hasRecordedCapability } from "../system/board-capabilities.ts";
import { getAllHotspotCredentials } from "./hotspot-credentials.ts";
import {
	afterWifiAdapterLockRelease,
	wifiAdapterLockKey,
	withWifiAdapterLocks,
} from "./wifi-adapter-lock.ts";
import { getWifiInterfacesByMacAddress } from "./wifi-connections.ts";
import type { HotspotSecurityId } from "./wifi-hotspot-security.ts";
import { canHotspot, hotspotApIfname } from "./wifi-hotspot-types.ts";

export { hasRecordedCapability };

export const HOTSPOT_EXTRA_NAMES_FILE = "/run/ceralive/hotspot-extra-names.psk";
export const WPA_CTRL_DIR = "/run/wpa_supplicant";

const NAME_MAX_BYTES = 32;
const PASSWORD_RE = /^[ -~]{8,63}$/;
const UNPAIRED_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/**
 * C0 and C1 control characters and DEL. An unpaired surrogate counts too: it
 * encodes as U+FFFD, which is the bytes of a different name.
 */
function hasControlCharacter(name: string): boolean {
	if (UNPAIRED_SURROGATE.test(name)) return true;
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
export type RunningHotspot = {
	ifname: string;
	/** Undefined until discovery has read the hotspot profile's security. */
	security: HotspotSecurityId | undefined;
	/** The adapter lock this hotspot's radio is mutated under. */
	lockKey: string;
};

export interface HotspotExtraNamesDeps {
	getConfig: () => RuntimeConfig;
	saveConfig: () => void;
	capabilities: () => Promise<{ supported: boolean; wpa3: boolean }>;
	runningHotspots: () => RunningHotspot[];
	/**
	 * Hold the adapter locks of `hotspots` while `fn` runs. A lock that is
	 * already held elsewhere is not waited for: the pass is skipped.
	 */
	withHotspotLocks: <T>(
		hotspots: readonly RunningHotspot[],
		fn: () => Promise<T>,
	) => Promise<{ success: true; result: T } | { success: false }>;
	/** Every hotspot's own name, running or not. */
	mainNames: () => string[];
	/**
	 * NetworkManager's active connection on the AP interface, or undefined
	 * while none is fully up. A new one means a new network block.
	 */
	activation: (ifname: string) => Promise<string | undefined>;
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
	// SSIDs are bytes: compare names as the UTF-8 the file will carry.
	const seen = new Set<string>();
	const main = new Set(mainNames.map(hex));
	const problem = (
		index: number,
		field: "name" | "password",
		reason: HotspotExtraNameProblem,
	) => problems.push({ index, field, reason });

	input.forEach(({ name, password }, index) => {
		const bytes = new TextEncoder().encode(name).length;
		const key = hex(name);
		if (bytes < 1 || bytes > NAME_MAX_BYTES)
			problem(index, "name", "name_length");
		else if (hasControlCharacter(name)) problem(index, "name", "name_charset");
		else if (main.has(key)) problem(index, "name", "same_as_main");
		else if (seen.has(key)) problem(index, "name", "duplicate");
		seen.add(key);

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
	return Object.entries(getWifiInterfacesByMacAddress()).flatMap(
		([mac, iface]) => {
			const ifname = hotspotApIfname(iface);
			if (ifname === undefined || !canHotspot(iface)) return [];
			return [
				{
					ifname,
					security: iface.hotspot.security,
					lockKey: wifiAdapterLockKey(mac),
				},
			];
		},
	);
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
	withHotspotLocks: async (hotspots, fn) => {
		const locked = await withWifiAdapterLocks(
			hotspots.map(({ lockKey }) => lockKey),
			fn,
		);
		return locked.success ? locked : { success: false };
	},
	mainNames: mainNamesNow,
	activation: async (ifname) => {
		const state = await nmDeviceProp(ifname, "GENERAL.STATE,GENERAL.CON-PATH");
		return Number.parseInt(state?.[0] ?? "", 10) === 100 && state?.[1]
			? state[1]
			: undefined;
	},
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
/** This process wrote the file where there was none and pointed nothing at it. */
let fileUnreferenced = false;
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

/** A hotspot's network block: its id, as read under one activation. */
type Block = { ifname: string; id: string; activation: string };

class ActivationChanged extends Error {
	constructor() {
		super("the hotspot was activated again");
	}
}

/**
 * Point one hotspot's block at the file, or unset it (`NULL`), and reload.
 * The block is checked to still be the one its id was read from: after a new
 * activation the id may name another block.
 */
async function pointAt(
	deps: HotspotExtraNamesDeps,
	block: Block,
	value: string,
): Promise<void> {
	const { ifname, id } = block;
	if ((await deps.activation(ifname)) !== block.activation)
		throw new ActivationChanged();
	await expectOk(deps, ifname, ["set_network", id, "wpa_psk_file", value]);
	await expectOk(deps, ifname, ["raw", "RELOAD_WPA_PSK"]);
}

async function readBlock(
	deps: HotspotExtraNamesDeps,
	ifname: string,
): Promise<Block> {
	const activation = await deps.activation(ifname);
	if (activation === undefined) throw new ActivationChanged();
	return {
		ifname,
		id: networkId(await deps.wpaCli(ifname, ["status"])),
		activation,
	};
}

function message(error: unknown): string {
	// Our own errors and wpa_cli's exit carry no file contents.
	return error instanceof Error ? error.message : "unknown error";
}

type Outcome =
	| { kind: "done"; state: HotspotExtraNamesStatus["state"] }
	| { kind: "changed" };

/** The hotspots the names can go on: security known and carried by the image. */
function eligible(
	running: readonly RunningHotspot[],
	caps: { wpa3: boolean },
): RunningHotspot[] {
	return running.filter(
		({ security }) =>
			security === "wpa2" || (security === "wpa3-sae" && caps.wpa3),
	);
}

function sameHotspots(
	a: readonly RunningHotspot[],
	b: readonly RunningHotspot[],
): boolean {
	const key = ({ ifname, security, lockKey }: RunningHotspot) =>
		`${ifname}|${security}|${lockKey}`;
	return (
		a.length === b.length &&
		a.map(key).sort().join() === b.map(key).sort().join()
	);
}

/** Bring every running hotspot in line with the saved names. */
export async function applyHotspotExtraNames(
	deps: HotspotExtraNamesDeps = defaultHotspotExtraNamesDeps,
): Promise<HotspotExtraNamesStatus> {
	const caps = await deps.capabilities();
	const stored = readHotspotExtraNames(deps.getConfig());
	const names = stored.map(({ name }) => name);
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

	// The stored list passes the same check as a new one, against the main
	// names as they are now. A list that fails is taken off the hotspots.
	const { entries, problems } = validateHotspotExtraNames(
		stored,
		[],
		deps.mainNames(),
	);
	if (problems.length > 0)
		deps.log(
			`hotspot extra names: saved list refused (${problems
				.map(({ index, reason }) => `${index}: ${reason}`)
				.join(", ")})`,
		);
	const clearing = entries.length === 0;

	// A hotspot can change between the read and the lock: read again inside it
	// and start over if the set moved.
	for (let attempt = 0; attempt < 3; attempt++) {
		const running = deps.runningHotspots();
		const wpa3Skipped =
			!clearing &&
			running.some(({ security }) => security === "wpa3-sae") &&
			!caps.wpa3;
		const touched = clearing
			? await clearTargets(deps, running)
			: eligible(running, caps);
		const locked = await deps.withHotspotLocks(touched, async () => {
			const now = deps.runningHotspots();
			const nowTouched = clearing
				? await clearTargets(deps, now)
				: eligible(now, caps);
			if (!sameHotspots(touched, nowTouched))
				return { kind: "changed" } as Outcome;
			return clearing
				? clearNames(deps, touched)
				: pointNames(deps, entries, touched);
		});
		if (!locked.success) {
			deps.log("hotspot extra names: a hotspot adapter is busy");
			return status(clearing ? "failed" : "waiting", wpa3Skipped);
		}
		const outcome = locked.result;
		if (outcome.kind === "changed") continue;
		if (problems.length > 0) return status("failed");
		return status(outcome.state, wpa3Skipped);
	}
	return status("failed");
}

/**
 * The hotspots a clear has to unset: those this process pointed at the file,
 * and every running one while the file is still there (after a restart this
 * process cannot know which hotspots still read it).
 */
async function clearTargets(
	deps: HotspotExtraNamesDeps,
	running: readonly RunningHotspot[],
): Promise<RunningHotspot[]> {
	const fileThere = (await deps.readFile()) !== undefined;
	return running.filter(({ ifname }) => fileThere || applied.has(ifname));
}

/** Unset the file everywhere; the file goes only once every hotspot took it. */
async function clearNames(
	deps: HotspotExtraNamesDeps,
	targets: readonly RunningHotspot[],
): Promise<Outcome> {
	const running = new Set(targets.map(({ ifname }) => ifname));
	// A tracked hotspot that is no longer running restarts with a fresh block.
	for (const ifname of applied)
		if (!running.has(ifname)) applied.delete(ifname);
	// With nothing found to unset, a hotspot not discovered yet may still read
	// the file: it stays, emptied, until one is found and let go of it.
	if (targets.length === 0 && !fileUnreferenced) {
		const file = await deps.readFile();
		if (file !== undefined) {
			if (file !== "") await deps.writeFile("");
			return { kind: "done", state: "waiting" };
		}
	}
	let refused = false;
	for (const { ifname } of targets) {
		try {
			await pointAt(deps, await readBlock(deps, ifname), "NULL");
			applied.delete(ifname);
		} catch (error) {
			if (error instanceof ActivationChanged) return { kind: "changed" };
			refused = true;
			applied.add(ifname);
			deps.log(`hotspot extra names: unset on ${ifname}: ${message(error)}`);
		}
	}
	if (refused) return { kind: "done", state: "failed" };
	await deps.removeFile().catch(() => undefined);
	fileUnreferenced = false;
	return { kind: "done", state: "off" };
}

async function pointNames(
	deps: HotspotExtraNamesDeps,
	entries: readonly HotspotExtraName[],
	targets: readonly RunningHotspot[],
): Promise<Outcome> {
	const previous = await deps.readFile();
	const contents = renderHotspotNamesFile(entries);
	if (previous !== contents) await deps.writeFile(contents);
	if (targets.length === 0) {
		if (previous === undefined) fileUnreferenced = true;
		return { kind: "done", state: "waiting" };
	}

	const touched: Block[] = [];
	for (const { ifname } of targets) {
		try {
			const block = await readBlock(deps, ifname);
			touched.push(block);
			await pointAt(deps, block, `"${HOTSPOT_EXTRA_NAMES_FILE}"`);
			applied.add(ifname);
			fileUnreferenced = false;
		} catch (error) {
			deps.log(
				`hotspot extra names: ${ifname} did not take the names: ${message(error)}`,
			);
			await restore(deps, touched, previous);
			return error instanceof ActivationChanged
				? { kind: "changed" }
				: { kind: "done", state: "failed" };
		}
	}
	deps.log(
		`hotspot extra names: ${entries.length} name(s) on ${targets
			.map(({ ifname }) => ifname)
			.join(", ")}`,
	);
	return { kind: "done", state: "active" };
}

/**
 * Put the previous file back after a refusal, best effort, and return every
 * hotspot this pass touched to it: pointed at the previous file and reloaded
 * when there was one, unset otherwise. The previous file is the evidence that
 * survives a restart: while it exists, the running hotspots were pointed at
 * it. A hotspot whose undo is refused stays tracked, so a later clear still
 * unsets it; one activated again has a fresh block that never read the file.
 */
async function restore(
	deps: HotspotExtraNamesDeps,
	touched: readonly Block[],
	previous: string | undefined,
): Promise<void> {
	try {
		if (previous !== undefined) await deps.writeFile(previous);
	} catch (error) {
		deps.log(`hotspot extra names: restore the file: ${message(error)}`);
	}
	const repoint = previous !== undefined;
	for (const block of touched) {
		const { ifname } = block;
		try {
			await pointAt(
				deps,
				block,
				repoint ? `"${HOTSPOT_EXTRA_NAMES_FILE}"` : "NULL",
			);
			if (repoint) applied.add(ifname);
			else applied.delete(ifname);
		} catch (error) {
			if (error instanceof ActivationChanged) {
				applied.delete(ifname);
				continue;
			}
			applied.add(ifname);
			deps.log(`hotspot extra names: restore on ${ifname}: ${message(error)}`);
		}
	}
	if (previous === undefined)
		await deps.removeFile().catch((error: unknown) => {
			deps.log(`hotspot extra names: remove the file: ${message(error)}`);
		});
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

/**
 * Store a list. A failed save puts the previous list back in memory, so a
 * later pass cannot apply a change the device did not keep.
 */
export function persistHotspotExtraNames(
	entries: readonly HotspotExtraName[],
	deps: Pick<HotspotExtraNamesDeps, "getConfig" | "saveConfig">,
): void {
	const config = deps.getConfig();
	const had = "hotspot_extra_name_passwords" in config;
	const prior = config.hotspot_extra_name_passwords;
	if (entries.length === 0) delete config.hotspot_extra_name_passwords;
	else
		config.hotspot_extra_name_passwords = entries.map((entry) => ({
			...entry,
		}));
	try {
		deps.saveConfig();
	} catch (error) {
		if (had) config.hotspot_extra_name_passwords = prior;
		else delete config.hotspot_extra_name_passwords;
		throw error;
	}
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
	// Outside any adapter lock the change was reported under, so the pass
	// takes that lock itself instead of running inside its holder.
	unsubscribe = onNetworkInterfacesChange(() => {
		afterWifiAdapterLockRelease(() => {
			void requestHotspotExtraNamesReconcile(deps);
		});
	});
	await requestHotspotExtraNamesReconcile(deps);
}

export function stopHotspotExtraNamesForTest(): void {
	unsubscribe?.();
	unsubscribe = undefined;
	applied.clear();
	fileUnreferenced = false;
	lastStatus = undefined;
	rerun = false;
}
