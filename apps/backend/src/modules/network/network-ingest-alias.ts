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

/*
 * Saved ingest URLs.
 *
 * A camera or encoder on the device hotspot often has an ingest URL saved that
 * points somewhere else, for example rtmp://172.20.10.1:1935/live/<key> from the
 * time a phone was the receiver. The operator enters that URL here and the
 * publisher keeps working unchanged.
 *
 * This module is the DECIDER. It turns the saved URLs and the current client
 * zones into the desired state the image carrier reads, and starts, reloads or
 * stops `ceralive-ingest-alias.service`. The carrier owns the mechanism: a
 * destination NAT rule bound to the client-zone interface, and the saved path
 * as a second, publish-only name on the ingest gateway. The same split as
 * uplink sharing and `ceralive-share.service`.
 *
 * A saved URL usually ends in the stream key, so no URL, path or address is
 * ever logged here, the desired-state file is written 0600 below the backend's
 * private runtime directory, and the config key is named so that the shared
 * key rules keep it out of log records and local config frames. The list is
 * read back through `network.getSavedIngest` only. The gateway and the relay
 * do name the path in the journal; `collectHeldSecrets` hands the saved paths
 * to the log export so they are masked there.
 */

import { open, rename, unlink } from "node:fs/promises";
import type {
	SavedIngestEntry,
	SavedIngestRejection,
	SavedIngestStatus,
} from "@ceraui/rpc/schemas";
import { SAVED_INGEST_URL_LIMIT } from "@ceraui/rpc/schemas";

import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { type ExecResult, execFileP } from "../../helpers/exec.ts";
import { logger } from "../../helpers/logger.ts";
import { getConfig, saveConfig } from "../config.ts";
import { hasCapability } from "../system/board-capabilities.ts";
import { readIngestDesired } from "./network-ingest-control.ts";
import {
	getNetworkInterfaces,
	type NetworkInterface,
	onNetworkInterfacesChange,
} from "./network-interfaces.ts";
import { isClientZoneInterface } from "./uplink-steering/state-builder.ts";
import { cidrsOverlap, subnetCidr } from "./uplink-steering/subnet.ts";

/** The image carrier, and the file it reads (its script header is the contract). */
export const INGEST_ALIAS_SERVICE = "ceralive-ingest-alias.service";
export const INGEST_ALIAS_CONF_PATH = "/run/ceralive/ingest-alias.conf";

const RTMP_DEFAULT_PORT = 1935;
/** The carrier takes at most this many zones. */
const ZONE_LIMIT = 4;

// The carrier's own field rules, mirrored so a file it would reject is never
// written. The carrier still validates everything itself.
const IFNAME_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,14}$/;
const WAN_CLASS_RE = /^(?:usb|enx|ww|ppp)/;
const PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const PATH_MAX_LENGTH = 128;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export type SavedIngestEndpoint = {
	protocol: "rtmp" | "srt";
	address: string;
	port: number;
	path: string;
};

export type SavedIngestParse =
	| { ok: true; endpoint: SavedIngestEndpoint }
	| { ok: false; reason: SavedIngestRejection };

export type IngestAliasZone = { ifname: string; address: string; cidr: string };

/** A unicast IPv4 literal a host can have, without leading zeros. */
function isUnicastIpv4(value: string): boolean {
	const match = IPV4_RE.exec(value);
	if (!match) return false;
	const octets = match.slice(1);
	if (octets.some((octet) => octet.length > 1 && octet.startsWith("0")))
		return false;
	const numbers = octets.map(Number);
	if (numbers.some((octet) => octet > 255)) return false;
	const first = numbers[0] ?? 0;
	return first >= 1 && first <= 223 && first !== 127;
}

/**
 * A dot inside a segment is part of a name. A whole `.` or `..` segment is
 * not: the gateway refuses a configuration that names one and would not start.
 */
function isUsablePath(path: string): boolean {
	return (
		path.length <= PATH_MAX_LENGTH &&
		PATH_RE.test(path) &&
		!path.split("/").some((segment) => segment === "." || segment === "..")
	);
}

/**
 * Split `scheme://host[:port]/path[?query]` by hand. `URL` is not used: it
 * rewrites what it parses (a non-special scheme keeps the host opaque, an
 * IPv4-looking host is renumbered) and what is stored must be what was typed.
 */
function splitUrl(url: string):
	| {
			scheme: string;
			host: string;
			port: string | undefined;
			path: string;
			query: string;
	  }
	| undefined {
	const match =
		/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?$/.exec(url);
	if (!match) return undefined;
	const authority = match[2] ?? "";
	if (authority.includes("@")) return undefined;
	const bracketed = /^\[[^\]]*\](?::(\d*))?$/.exec(authority);
	if (bracketed)
		return {
			scheme: (match[1] ?? "").toLowerCase(),
			host: authority.slice(0, authority.indexOf("]") + 1),
			port: bracketed[1],
			path: match[3] ?? "",
			query: match[4] ?? "",
		};
	const colon = authority.lastIndexOf(":");
	return {
		scheme: (match[1] ?? "").toLowerCase(),
		host: colon === -1 ? authority : authority.slice(0, colon),
		port: colon === -1 ? undefined : authority.slice(colon + 1),
		path: match[3] ?? "",
		query: match[4] ?? "",
	};
}

function parsePort(port: string | undefined): number | undefined {
	if (port === undefined || !/^[1-9]\d{0,4}$/.test(port)) return undefined;
	const value = Number(port);
	return value <= 65535 ? value : undefined;
}

/**
 * PURE: what the carrier needs from one saved URL, or why it cannot serve it.
 *
 *   rtmp://<ipv4>[:port]/<app>/<key>           port defaults to 1935
 *   srt://<ipv4>:<port>?streamid=publish:<path>
 *
 * The carrier rewrites an IPv4 destination, so a host name or an IPv6 literal
 * is refused, and SRT is only served for the stream id form the gateway reads.
 * The path is taken as written. A trailing or doubled slash, or a second
 * `streamid`, is refused instead of being tidied: publishers and the gateway
 * do not agree on how to read those, and the name served has to be the name
 * the publisher asks for.
 */
export function parseSavedIngestUrl(url: string): SavedIngestParse {
	const parts = splitUrl(url.trim());
	if (!parts) return { ok: false, reason: "not_a_url" };
	if (parts.scheme !== "rtmp" && parts.scheme !== "srt")
		return { ok: false, reason: "protocol" };
	if (parts.host.startsWith("[")) return { ok: false, reason: "address" };
	if (!isUnicastIpv4(parts.host)) return { ok: false, reason: "address" };

	if (parts.scheme === "rtmp") {
		const port =
			parts.port === undefined ? RTMP_DEFAULT_PORT : parsePort(parts.port);
		if (port === undefined) return { ok: false, reason: "port" };
		// A query is the publisher's own business (MediaMTX does not make it
		// part of the path), so it is dropped rather than refused.
		const path = parts.path.replace(/^\//, "");
		if (!isUsablePath(path)) return { ok: false, reason: "path" };
		return {
			ok: true,
			endpoint: { protocol: "rtmp", address: parts.host, port, path },
		};
	}

	const port = parsePort(parts.port);
	if (port === undefined) return { ok: false, reason: "port" };
	if (parts.path !== "" && parts.path !== "/")
		return { ok: false, reason: "stream_id" };
	let streamId: string | undefined;
	for (const pair of parts.query.split("&")) {
		const eq = pair.indexOf("=");
		if (eq === -1 || pair.slice(0, eq).toLowerCase() !== "streamid") continue;
		if (streamId !== undefined) return { ok: false, reason: "stream_id" };
		try {
			streamId = decodeURIComponent(pair.slice(eq + 1));
		} catch {
			return { ok: false, reason: "stream_id" };
		}
	}
	if (!streamId?.startsWith("publish:"))
		return { ok: false, reason: "stream_id" };
	const path = streamId.slice("publish:".length);
	if (!isUsablePath(path)) return { ok: false, reason: "stream_id" };
	return {
		ok: true,
		endpoint: { protocol: "srt", address: parts.host, port, path },
	};
}

/** PURE: the client zones the carrier can serve, from an interface snapshot. */
export function collectIngestAliasZones(
	interfaces: Record<string, NetworkInterface | undefined>,
	isClientZone: (ifname: string, entry: NetworkInterface) => boolean,
): IngestAliasZone[] {
	const zones: IngestAliasZone[] = [];
	for (const [ifname, entry] of Object.entries(interfaces)) {
		if (!entry?.ip || !entry.netmask || !isClientZone(ifname, entry)) continue;
		if (!IFNAME_RE.test(ifname) || ifname === "lo" || WAN_CLASS_RE.test(ifname))
			continue;
		if (!isUnicastIpv4(entry.ip)) continue;
		zones.push({
			ifname,
			address: entry.ip,
			cidr: subnetCidr(entry.ip, entry.netmask),
		});
	}
	return zones
		.sort((a, b) => a.ifname.localeCompare(b.ifname))
		.slice(0, ZONE_LIMIT);
}

export type IngestAliasPlan = {
	/** The desired-state file, or undefined when the carrier has nothing to do. */
	conf: string | undefined;
	entries: SavedIngestEntry[];
	zones: IngestAliasZone[];
	/** Entries without a reason: what a client network would serve. */
	servable: number;
};

/**
 * PURE: the desired state for the carrier.
 *
 * An entry is left out, with its reason, when its protocol is switched off or
 * when its address lies inside a client zone's subnet without being the
 * device's own: a publisher there resolves the address on the link and never
 * sends it to the device, so a rule would promise something it cannot deliver.
 * One of the device's own addresses is fine. The rewrite is then a no-op and
 * the entry is served for its path alone.
 */
export function planIngestAlias(
	urls: readonly string[],
	zones: readonly IngestAliasZone[],
	enabled: { rtmp: boolean; srt: boolean },
	ownAddresses: ReadonlySet<string>,
): IngestAliasPlan {
	const entries: SavedIngestEntry[] = [];
	const endpoints: SavedIngestEndpoint[] = [];
	const seen = new Set<string>();

	for (const url of urls) {
		const parsed = parseSavedIngestUrl(url);
		if (!parsed.ok) {
			entries.push({ url, served: false, reason: parsed.reason });
			continue;
		}
		const { endpoint } = parsed;
		const key = `${endpoint.protocol} ${endpoint.address} ${endpoint.port} ${endpoint.path}`;
		let reason: SavedIngestRejection | undefined;
		if (seen.has(key)) reason = "duplicate";
		else if (!enabled[endpoint.protocol]) reason = "protocol_off";
		else if (
			!ownAddresses.has(endpoint.address) &&
			zones.some((zone) => cidrsOverlap(zone.cidr, `${endpoint.address}/32`))
		)
			reason = "same_network";
		if (reason) {
			entries.push({ url, served: false, reason });
			continue;
		}
		seen.add(key);
		endpoints.push(endpoint);
		entries.push({ url, served: zones.length > 0 });
	}

	const servable = endpoints.length;
	if (zones.length === 0 || servable === 0)
		return { conf: undefined, entries, zones: [...zones], servable };

	const lines = [
		...zones.map((zone) => `zone ${zone.ifname} ${zone.address}`),
		...endpoints.map(
			(endpoint) =>
				`endpoint ${endpoint.protocol} ${endpoint.address} ${endpoint.port} ${endpoint.path}`,
		),
	];
	return {
		conf: `${lines.join("\n")}\n`,
		entries,
		zones: [...zones],
		servable,
	};
}

/** Read the saved URLs from config; a missing key is an empty list. */
export function readSavedIngestUrls(config: RuntimeConfig): string[] {
	return [...(config.saved_ingest_key_urls ?? [])];
}

/** The one path the gateway serves on its own; it is a name, never a key. */
const GATEWAY_PATH = "publish/live";

/**
 * The gateway paths the saved URLs name, for the log export to mask. The
 * gateway and the relay write the path to the journal and it usually ends in
 * the stream key.
 *
 * Only a path with a key part is held: two segments or more, and not the
 * gateway's own path. A single segment (`live`, `camera`) is a name. Masked as
 * a secret it would also match unrelated text, and a match in a bundle's own
 * file names fails every export.
 */
export function savedIngestPaths(config: RuntimeConfig): string[] {
	const paths = new Set<string>();
	for (const url of readSavedIngestUrls(config)) {
		const parsed = parseSavedIngestUrl(url);
		if (!parsed.ok) continue;
		const { path } = parsed.endpoint;
		if (path.includes("/") && path !== GATEWAY_PATH) paths.add(path);
	}
	return [...paths];
}

/** Effectful collaborators, injected so the reconcile is tested without a device. */
export interface IngestAliasDeps {
	getConfig: () => RuntimeConfig;
	saveConfig: () => void;
	canManageIngest: () => Promise<boolean>;
	/** Whether the image ships the carrier unit (older images do not). */
	carrierPresent: () => Promise<boolean>;
	interfaces: () => Record<string, NetworkInterface | undefined>;
	isClientZone: (ifname: string, entry: NetworkInterface) => boolean;
	readConf: () => Promise<string | undefined>;
	/** Replace the file atomically, mode 0600. */
	writeConf: (contents: string) => Promise<void>;
	removeConf: () => Promise<void>;
	isActive: () => Promise<boolean>;
	systemctl: (args: string[]) => Promise<ExecResult>;
	log: (msg: string) => void;
}

async function probeActive(): Promise<boolean> {
	try {
		const { stdout } = await execFileP("systemctl", [
			"is-active",
			INGEST_ALIAS_SERVICE,
		]);
		return stdout.trim() === "active";
	} catch (err) {
		const stdout = (err as { stdout?: string } | null)?.stdout ?? "";
		return stdout.trim() === "active";
	}
}

async function probeCarrierPresent(): Promise<boolean> {
	try {
		const { stdout } = await execFileP("systemctl", [
			"list-unit-files",
			INGEST_ALIAS_SERVICE,
		]);
		return stdout.includes(INGEST_ALIAS_SERVICE);
	} catch {
		return false;
	}
}

let tempSequence = 0;

/**
 * Replace `target` with `contents`: a new 0600 file beside it, renamed over
 * it, so a reader sees the old file or the new one and nobody else can read
 * either. `wx` refuses a name that already exists rather than writing into it.
 */
export async function writeConfAtomically(
	contents: string,
	target: string = INGEST_ALIAS_CONF_PATH,
): Promise<void> {
	tempSequence++;
	const temp = `${target}.${process.pid}.${tempSequence}.tmp`;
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

async function removeConfIfPresent(): Promise<void> {
	try {
		await unlink(INGEST_ALIAS_CONF_PATH);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function readConfIfPresent(): Promise<string | undefined> {
	const file = Bun.file(INGEST_ALIAS_CONF_PATH);
	if (!(await file.exists())) return undefined;
	return await file.text();
}

export const defaultIngestAliasDeps: IngestAliasDeps = {
	getConfig,
	saveConfig,
	canManageIngest: () => hasCapability("network-ingest"),
	carrierPresent: probeCarrierPresent,
	interfaces: getNetworkInterfaces,
	isClientZone: isClientZoneInterface,
	readConf: readConfIfPresent,
	writeConf: (contents) => writeConfAtomically(contents),
	removeConf: removeConfIfPresent,
	isActive: probeActive,
	systemctl: (args) => execFileP("systemctl", args),
	log: (msg) => logger.info(msg),
};

let lastStatus: SavedIngestStatus = { state: "off", entries: [], zones: [] };

/**
 * Set by a pass that failed. The withdraw after it is best effort, so the
 * file and the unit can both still be there while the carrier serves nothing.
 * Until a pass succeeds, a unit listed as active is restarted, not trusted.
 */
let unconfirmed = false;

/**
 * Whether this process has seen the carrier reach the desired state. The
 * marker above does not survive a backend restart, while the file and an
 * active unit can. So the first pass that finds the unit active has it apply
 * the file again (a reload, which leaves a running publish alone) and only
 * then reports what is served.
 */
let confirmedOnce = false;

/** The outcome of the last reconcile (or of a status read on a mock host). */
export function getSavedIngestStatus(): SavedIngestStatus {
	return lastStatus;
}

function ownAddressesOf(
	interfaces: Record<string, NetworkInterface | undefined>,
): Set<string> {
	const addresses = new Set<string>();
	for (const entry of Object.values(interfaces))
		if (entry?.ip) addresses.add(entry.ip);
	return addresses;
}

/**
 * One reconcile pass: bring the carrier to the state the saved URLs and the
 * current zones ask for. Starts the unit only when there is something to
 * serve, reloads it only when the file changed, and stops it (removing the
 * file first) when there is nothing left. Returns the status it reached.
 *
 * Any step that fails withdraws: the file is removed and the unit stopped, so
 * nothing stays served that this pass did not confirm. The next pass does not
 * trust what is left either: a unit still listed as active is restarted, so it
 * applies the file again, even when the file did not change. A unit this
 * process has not confirmed yet is reloaded for the same reason.
 */
export async function applyIngestAlias(
	deps: IngestAliasDeps = defaultIngestAliasDeps,
): Promise<SavedIngestStatus> {
	const config = deps.getConfig();
	const urls = readSavedIngestUrls(config);
	const interfaces = deps.interfaces();
	const zones = collectIngestAliasZones(interfaces, deps.isClientZone);
	const plan = planIngestAlias(
		urls,
		zones,
		readIngestDesired(config),
		ownAddressesOf(interfaces),
	);
	const zoneNames = plan.zones.map((zone) => zone.ifname);
	const status = (
		state: SavedIngestStatus["state"],
		served: boolean,
	): SavedIngestStatus => ({
		state,
		entries: served
			? plan.entries
			: plan.entries.map((entry) => ({ ...entry, served: false })),
		zones: zoneNames,
	});

	if (!(await deps.canManageIngest()) || !(await deps.carrierPresent()))
		return status(urls.length === 0 ? "off" : "unsupported", false);

	try {
		if (plan.conf === undefined) {
			// File first: a gateway restart in between must not find a stale alias.
			await deps.removeConf();
			if (await deps.isActive())
				await deps.systemctl(["stop", INGEST_ALIAS_SERVICE]);
			// Waiting is only for a client network. Entries that all carry a
			// reason would not be served by one either.
			unconfirmed = false;
			return status(plan.servable === 0 ? "off" : "waiting", false);
		}

		const changed = (await deps.readConf()) !== plan.conf;
		if (changed) await deps.writeConf(plan.conf);
		if (!(await deps.isActive()))
			await deps.systemctl(["start", INGEST_ALIAS_SERVICE]);
		else if (unconfirmed)
			await deps.systemctl(["restart", INGEST_ALIAS_SERVICE]);
		else if (changed || !confirmedOnce)
			await deps.systemctl(["reload", INGEST_ALIAS_SERVICE]);
	} catch {
		// The carrier says why in its own journal line. Nothing from the error
		// is logged here: it can carry the path.
		deps.log(
			`network-ingest-alias: ${INGEST_ALIAS_SERVICE} did not reach the desired state, withdrawn`,
		);
		unconfirmed = true;
		await withdraw(deps);
		return status("failed", false);
	}
	unconfirmed = false;
	confirmedOnce = true;
	return status("active", true);
}

/** Best effort, in the order a gateway restart needs: file first, then the unit. */
async function withdraw(deps: IngestAliasDeps): Promise<void> {
	try {
		await deps.removeConf();
	} catch {
		// Reported as failed by the caller either way.
	}
	try {
		await deps.systemctl(["stop", INGEST_ALIAS_SERVICE]);
	} catch {
		// As above.
	}
}

/** What is known when a pass could not even be planned: nothing is served. */
function failedStatus(deps: IngestAliasDeps): SavedIngestStatus {
	try {
		return {
			...previewSavedIngestStatus(deps.getConfig()),
			state: "failed",
		};
	} catch {
		return { state: "failed", entries: [], zones: [] };
	}
}

let running: Promise<void> | undefined;
let rerun = false;

/**
 * Request a reconcile. Never throws and never runs two passes at once: a
 * request during a pass schedules exactly one more, so the last interface or
 * setting change always gets a pass of its own. A pass that throws leaves the
 * status at failed, never at what an earlier pass reached.
 */
export function requestIngestAliasReconcile(
	deps: IngestAliasDeps = defaultIngestAliasDeps,
): Promise<void> {
	if (running) {
		rerun = true;
		return running;
	}
	running = (async () => {
		try {
			do {
				rerun = false;
				try {
					lastStatus = await applyIngestAlias(deps);
				} catch {
					lastStatus = failedStatus(deps);
					deps.log("network-ingest-alias: reconcile failed (non-fatal)");
				}
			} while (rerun);
		} finally {
			running = undefined;
		}
	})();
	return running;
}

/** PURE: trimmed, empty entries dropped, repeats kept out, bounded. */
export function cleanSavedIngestUrls(urls: readonly string[]): string[] {
	return [
		...new Set(urls.map((url) => url.trim()).filter((url) => url !== "")),
	].slice(0, SAVED_INGEST_URL_LIMIT);
}

/** PURE: the entries of a list that can never be served, with the reason. */
export function unusableSavedIngestUrls(
	urls: readonly string[],
): SavedIngestEntry[] {
	const entries: SavedIngestEntry[] = [];
	for (const url of urls) {
		const parsed = parseSavedIngestUrl(url);
		if (!parsed.ok) entries.push({ url, served: false, reason: parsed.reason });
	}
	return entries;
}

/**
 * Replace the saved URLs. A list with an entry that can never be served is
 * refused as a whole and nothing is stored. Otherwise it is persisted through
 * the config singleton and the carrier is reconciled.
 */
export async function setSavedIngestUrls(
	urls: readonly string[],
	deps: IngestAliasDeps = defaultIngestAliasDeps,
): Promise<{ saved: boolean; status: SavedIngestStatus }> {
	const cleaned = cleanSavedIngestUrls(urls);
	const unusable = unusableSavedIngestUrls(cleaned);
	if (unusable.length > 0)
		return {
			saved: false,
			status: { state: lastStatus.state, entries: unusable, zones: [] },
		};
	persistSavedIngestUrls(cleaned, deps);
	await requestIngestAliasReconcile(deps);
	return { saved: true, status: lastStatus };
}

/** The sole persistence path: the config singleton, like the ingest toggles. */
export function persistSavedIngestUrls(
	urls: readonly string[],
	deps: Pick<
		IngestAliasDeps,
		"getConfig" | "saveConfig"
	> = defaultIngestAliasDeps,
): void {
	const config = deps.getConfig();
	if (urls.length === 0) delete config.saved_ingest_key_urls;
	else config.saved_ingest_key_urls = [...urls];
	deps.saveConfig();
}

/**
 * A status for a host without the carrier (mock or emulated): what each URL
 * would resolve to, nothing applied.
 */
export function previewSavedIngestStatus(
	config: RuntimeConfig,
): SavedIngestStatus {
	const urls = readSavedIngestUrls(config);
	const plan = planIngestAlias(urls, [], readIngestDesired(config), new Set());
	return {
		state: urls.length === 0 ? "off" : "unsupported",
		entries: plan.entries,
		zones: [],
	};
}

let unsubscribe: (() => void) | undefined;

/**
 * Boot wiring: reconcile once, then on every interface change (a hotspot
 * coming up, going down or changing its address is what moves a zone).
 */
export async function initIngestAlias(
	deps: IngestAliasDeps = defaultIngestAliasDeps,
): Promise<void> {
	if (unsubscribe !== undefined) return;
	unsubscribe = onNetworkInterfacesChange(() => {
		void requestIngestAliasReconcile(deps);
	});
	await requestIngestAliasReconcile(deps);
}

export function stopIngestAliasForTest(): void {
	unsubscribe?.();
	unsubscribe = undefined;
	lastStatus = { state: "off", entries: [], zones: [] };
	rerun = false;
	unconfirmed = false;
	confirmedOnce = false;
}
