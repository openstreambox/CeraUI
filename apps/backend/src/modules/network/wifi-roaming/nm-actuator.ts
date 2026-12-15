/**
 * The roaming actuator: the one place `steer` reads and writes a radio's
 * lock. The rules (what a write may change, when a station is settled, what
 * proves a commit) are in `actuator-rules.ts`; this file makes the calls.
 *
 * Nothing in CeraUI loads it yet. It needs NetworkManager with the BSSID
 * reapply change and the fork's Wi-Fi client; on a stock NetworkManager the
 * wrong-version probe answers `IncompatibleConnection` and nothing is written.
 *
 * What it may call, and nothing else (the guard test holds these lists):
 * - On the bus: `GetNameOwner` for NetworkManager and the Wi-Fi client, and
 *   `GetConnectionUnixProcessID` with the process's start time from `/proc`,
 *   because a restarted bus can hand a unique name to a new process. Every
 *   other call goes to a unique name, so a call meant for a daemon that has
 *   since restarted fails at the bus instead of reaching the new one.
 * - NetworkManager: `GetDevices`, property reads (`Get`, `GetAll`),
 *   `GetAppliedConnection(0)` (no secrets), `RequestScan` with one SSID at
 *   most every 8 s per radio, and stock `Reapply` with the version id read
 *   with the settings (never 0, except the probe's deliberately wrong one)
 *   and only `PRESERVE_EXTERNAL_IP`.
 * - The Wi-Fi client: property reads only. To bind: its interface list, an
 *   interface's `Ifname`, `Networks` and `CurrentNetwork`. Then an
 *   interface's `State` and `Scanning`, and a network's `Properties` for its
 *   `bssid`.
 * - The kernel: `iw dev <radio> station dump`, read-only.
 * - Files, through the caller's readers: the daemon's `/proc` start time and
 *   `exe` link, the boot id, and dpkg's status for the installed
 *   `network-manager` version (the bus reports upstream's version only).
 *
 * Every BSSID write is four steps: the caller's admission read (a `Sample`),
 * a tick on the counter connection and a read of its version id P, the write
 * (a compare-and-swap on the admission's version id), and a read of the
 * station that proves the commit or leaves it ambiguous. A write is refused
 * while the same radio has an earlier write between its send and its
 * provenance read.
 *
 * The owned file keeps proven pairs per device for one NetworkManager
 * instance (its unique name, process and boot id), so a record from an
 * earlier instance owns nothing. It is written before the caller acts on the
 * next read.
 */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";

import type {
	DbusTransport,
	DbusValue,
	MethodReply,
} from "@ceralive/modem-control/transport";
import { variant } from "@ceralive/modem-control/transport";

import { argMatch, ID_RE } from "../../../helpers/run.ts";
import {
	type AdmittedWrite,
	type Applied,
	ATTEMPT_STATES,
	admitWrite,
	appliedOf,
	buildBssidWrite,
	buildFence,
	buildProbe,
	buildTick,
	type ClientBox,
	COUNTER_CONNECTION_ID,
	type Confirmation,
	classify,
	classifyReply,
	commitOf,
	confirmWrite,
	dbusErrorParts,
	dpkgStatusVersion,
	type FenceAttempt,
	formatMarker,
	GONE_BUS_ERRORS,
	isInstanceId,
	isNonce,
	type KernelEntry,
	LAST_READ_MS,
	type NmInstance,
	normalizeBssid,
	type OwnedFile,
	type OwnedPair,
	ownedPairOf,
	PROBE_VERSION_ID,
	type ProbeAnswer,
	parseOwned,
	parseSettings,
	parseStationDump,
	probeAnswer,
	provenBy,
	qualifiedBuild,
	type ReplyOutcome,
	readMismatch,
	reapplyArgs,
	type Sample,
	type SentWrite,
	sameInstance,
	sameRoster,
	serializeOwned,
	settingsWifi,
	takenOver,
	type WriteRefusal,
	type WriteRequest,
} from "./actuator-rules.ts";
import type { ApSecurity, OwnScan } from "./steer-candidates.ts";

// ─── Names ───────────────────────────────────────────────────────────────────

const BUS = "org.freedesktop.DBus";
const BUS_PATH = "/org/freedesktop/DBus";
const NM_SERVICE = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const PROPERTIES = "org.freedesktop.DBus.Properties";
const NM_DEVICE = "org.freedesktop.NetworkManager.Device";
const NM_WIRELESS = "org.freedesktop.NetworkManager.Device.Wireless";
const NM_ACCESS_POINT = "org.freedesktop.NetworkManager.AccessPoint";
const NM_ACTIVE = "org.freedesktop.NetworkManager.Connection.Active";
const CLIENT_SERVICE = "fi.w1.wpa_supplicant1";
const CLIENT_PATH = "/fi/w1/wpa_supplicant1";
const CLIENT_INTERFACE = "fi.w1.wpa_supplicant1.Interface";
const CLIENT_NETWORK = "fi.w1.wpa_supplicant1.Network";

/** Every bus and NetworkManager member this module calls. */
const MEMBERS = {
	nameOwner: { iface: BUS, member: "GetNameOwner" },
	processId: { iface: BUS, member: "GetConnectionUnixProcessID" },
	devices: { iface: NM_SERVICE, member: "GetDevices" },
	get: { iface: PROPERTIES, member: "Get" },
	getAll: { iface: PROPERTIES, member: "GetAll" },
	applied: { iface: NM_DEVICE, member: "GetAppliedConnection" },
	reapply: { iface: NM_DEVICE, member: "Reapply" },
	scan: { iface: NM_WIRELESS, member: "RequestScan" },
	// The one Wi-Fi client method: reassociate with the access point it is on.
	reattach: { iface: CLIENT_INTERFACE, member: "Reattach" },
} as const;
type Member = keyof typeof MEMBERS;

/** The only Wi-Fi client properties it reads, each a `Get`. */
const CLIENT_READS = {
	interfaces: { iface: CLIENT_SERVICE, property: "Interfaces" },
	ifname: { iface: CLIENT_INTERFACE, property: "Ifname" },
	networks: { iface: CLIENT_INTERFACE, property: "Networks" },
	currentNetwork: { iface: CLIENT_INTERFACE, property: "CurrentNetwork" },
	state: { iface: CLIENT_INTERFACE, property: "State" },
	scanning: { iface: CLIENT_INTERFACE, property: "Scanning" },
	network: { iface: CLIENT_NETWORK, property: "Properties" },
} as const;
type ClientRead = keyof typeof CLIENT_READS;

/** The owned file, 0600 in a 0700 directory. */
export const OWNED_DIR = "/run/ceralive/wifi-roaming";
/** dpkg's record of installed packages. */
export const DPKG_STATUS = "/var/lib/dpkg/status";

/** NetworkManager's own limit on explicit scans while activated. */
export const SCAN_SPACING_MS = 8_000;
/** A radio is reassociated at most this often. */
export const REATTACH_SPACING_MS = 8_000;
/** How long a scan of ours may run before another one is asked for. */
export const SCAN_RUNS_MS = 15_000;
/** D-Bus's default timeout, after which a reapply's reply counts as lost. */
export const REAPPLY_TIMEOUT_MS = 25_000;
const READ_TIMEOUT_MS = 2_000;
const IW_TIMEOUT_MS = 2_000;

const NM_STATE_ACTIVATED = 100;
const NM_ACTIVE_ACTIVATED = 2;
const NM_DEVICE_TYPE_WIFI = 2;
const NM_802_11_MODE_INFRA = 2;
/** `NM_802_11_AP_FLAGS_PRIVACY`. */
const AP_FLAG_PRIVACY = 0x1;
/** How the bus answers for an object that has gone. */
const OBJECT_GONE: ReadonlySet<string> = new Set([
	"org.freedesktop.DBus.Error.UnknownObject",
	"org.freedesktop.DBus.Error.UnknownMethod",
]);

// ─── Values ──────────────────────────────────────────────────────────────────

function isVariantValue(x: unknown): x is { value: DbusValue } {
	return (
		typeof x === "object" &&
		x !== null &&
		!Array.isArray(x) &&
		!(x instanceof Uint8Array) &&
		typeof (x as { signature?: unknown }).signature === "string" &&
		"value" in (x as object)
	);
}

function unwrap(x: DbusValue | undefined): DbusValue | undefined {
	return isVariantValue(x) ? x.value : x;
}

function asBigint(x: DbusValue | undefined): bigint | null {
	if (typeof x === "bigint") return x;
	if (typeof x === "number" && Number.isSafeInteger(x)) return BigInt(x);
	return null;
}

function asString(x: DbusValue | undefined): string | null {
	return typeof x === "string" ? x : null;
}

function asPaths(x: DbusValue | undefined): string[] {
	return Array.isArray(x)
		? x.filter((p): p is string => typeof p === "string" && p !== "/")
		: [];
}

function dict(x: DbusValue | undefined): Map<string, DbusValue> {
	const out = new Map<string, DbusValue>();
	if (!Array.isArray(x)) return out;
	for (const pair of x)
		if (Array.isArray(pair) && typeof pair[0] === "string") {
			const val = unwrap(pair[1] as DbusValue);
			if (val !== undefined) out.set(pair[0], val);
		}
	return out;
}

// ─── Types ───────────────────────────────────────────────────────────────────

/** The admitted radio: its name, sysfs ifindex and permanent MAC. */
export interface RadioIdentity {
	readonly ifname: string;
	readonly ifindex: number;
	readonly permMac: string;
}

/** A station bound for one activation under both daemons' unique names. */
export interface Station {
	readonly identity: RadioIdentity;
	readonly nm: NmInstance;
	/** The Wi-Fi client's unique name. */
	readonly client: string;
	readonly device: string;
	readonly activeConnection: string;
	readonly clientInterface: string;
	/** The client network NetworkManager created for this activation. */
	readonly network: string;
}

export type Failure =
	| "nm-absent"
	| "client-absent"
	| "ifindex-changed"
	| "no-device"
	| "identity-mismatch"
	| "not-wifi"
	| "not-infrastructure"
	| "not-activated"
	| "client-interface-unknown"
	| "client-network-unknown"
	| "teardown"
	| "unreadable"
	| "bus-error";

export type Result<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly reason: Failure; readonly detail?: string };

export type WriteFailure =
	| WriteRefusal
	| "barrier"
	| "no-counter"
	| "tick-conflict"
	| "prechecked-out"
	/** The look after the tick: the radio is in an attempt. */
	| "attempt"
	| "client-unreadable"
	/** The Wi-Fi client runs other interfaces than before the tick. */
	| "roster-changed"
	| "reads-too-old"
	| Failure
	| "station-changed";

/** The look after the tick; `states` are the client's, by interface. */
export interface Fresh {
	readonly sample: Sample;
	readonly states: ReadonlyMap<string, string>;
}

/**
 * What a request must pass on its way out. Between the decision and the send
 * lies the counter's tick, so what was read before it proves nothing.
 */
export interface SendGuard {
	/** Asked in one step with the tick; false sends neither. */
	readonly tick: () => boolean;
	/** What `send` needs besides the radio and the client's states. */
	readonly look?: (() => Promise<void>) | undefined;
	/** Asked in one step with the send, on what was read after the tick. */
	readonly send: (fresh: Fresh) => boolean;
}

export type Sent<T> =
	| ({ readonly ok: true } & T)
	| { readonly ok: false; readonly reason: WriteFailure };

/** How long the look after the tick took; not there when it never began. */
export interface Looked {
	readonly lookMs?: number;
}

/** A sent BSSID write: the wire values and its reply. */
export interface PendingWrite extends SentWrite {
	readonly device: string;
	/** The client, its interface and the network the write is meant for. */
	readonly client: string;
	readonly clientInterface: string;
	readonly network: string;
	/** The admission's association (O, T0), for a lock or move. */
	readonly origin: AdmittedWrite["origin"];
	readonly reply: Promise<ReplyOutcome>;
}

/** One activation and the client objects that belong to it. */
type ActivationRef = Pick<
	Station,
	"device" | "activeConnection" | "client" | "clientInterface" | "network"
>;

export interface PendingFence {
	readonly attempt: FenceAttempt;
	readonly reply: Promise<ReplyOutcome>;
}

/** A confirmation and whether its bracketed read was also a mismatch. */
export interface ConfirmRead {
	readonly result: Confirmation;
	/** Null when the client could not be read after A1 showed a takeover. */
	readonly mismatch: boolean | null;
}

export interface ClientView {
	readonly state: string;
	/** The client network's `bssid`, null when unset. */
	readonly readback: string | null;
	readonly scanning: boolean;
}

export interface AccessPointRead {
	readonly path: string;
	readonly bssid: string;
	readonly ssid: Uint8Array;
	/** Null when a part of it is missing: it fits no network then. */
	readonly security: ApSecurity | null;
	readonly strength: number;
	readonly frequency: number;
	/** CLOCK_BOOTTIME s of the last sighting, -1 never. */
	readonly lastSeen: number;
}

/** An activated Wi-Fi station radio, whoever uses it. */
export interface WifiRadio {
	readonly identity: RadioIdentity;
	readonly activeConnection: string;
	/** The SSID of its applied connection; empty without one. */
	readonly ssid: Uint8Array;
}

export type Runner = (
	bin: string,
	args: string[],
	opts?: { timeout?: number; quiet?: boolean },
) => Promise<string>;

export interface OwnedStore {
	read(): Promise<string | null>;
	write(text: string): Promise<void>;
}

export interface ActuatorDeps {
	/** One bus connection, used for nothing else. */
	readonly transport: DbusTransport;
	/** This instance's id: 8–32 lower-case hex, new per start. */
	readonly instance: string;
	/** Runs `iw` read-only. */
	readonly run: Runner;
	/** This process's timers, ms. */
	readonly now: () => number;
	/** CLOCK_BOOTTIME ms; undefined if unreadable. */
	readonly boottimeMs: () => number | undefined;
	readonly readIfindex: (ifname: string) => number | null;
	/** A process's start time (`/proc/<pid>/stat` field 22), or null. */
	readonly readProcessStart: (pid: number) => string | null;
	readonly readBootId: () => string | null;
	/** A process's `/proc/<pid>/exe` link text, or null. */
	readonly readProcessExe: (pid: number) => string | null;
	/** The installed `network-manager` package version, or null. */
	readonly readInstalledVersion: () => Promise<string | null>;
	readonly owned: OwnedStore;
	/** A fresh random nonce, 32 lower-case hex. */
	readonly nonce: () => string;
}

// ─── Production helpers ──────────────────────────────────────────────────────

/** The owned file on disk: 0700 directory, 0600 file, replaced atomically. */
export function ownedFileStore(dir = OWNED_DIR): OwnedStore {
	const file = `${dir}/owned.json`;
	return {
		async read() {
			try {
				return await readFile(file, "utf8");
			} catch {
				return null;
			}
		},
		async write(text: string) {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await chmod(dir, 0o700);
			const tmp = `${file}.tmp`;
			await writeFile(tmp, text, { mode: 0o600 });
			await chmod(tmp, 0o600);
			await rename(tmp, file);
		},
	};
}

/** The installed `network-manager` version from dpkg's status file. */
export async function installedNmVersion(
	status = DPKG_STATUS,
): Promise<string | null> {
	try {
		return dpkgStatusVersion(await readFile(status, "utf8"), "network-manager");
	} catch {
		return null;
	}
}

export function randomNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── The actuator ────────────────────────────────────────────────────────────

export interface NmActuator {
	readonly instance: string;
	/** A qualified build, and the counter connection active. */
	qualification(): Promise<{
		/** The installed package's Debian version. */
		readonly version: string | null;
		/** The daemon's `Version` (upstream's). */
		readonly daemon: string | null;
		readonly qualified: boolean;
		readonly counter: boolean;
	}>;
	bind(identity: RadioIdentity): Promise<Result<Station>>;
	/** The five reads of `settled(L, lock)`, in order. */
	sample(s: Station): Promise<Result<Sample>>;
	/** One applied-connection read, checked against the binding. */
	applied(s: Station): Promise<Result<Applied>>;
	/** The client's `State`, its network's `bssid` and `Scanning`. */
	client(s: Station): Promise<Result<ClientView>>;
	/** The pair this instance owns on the station, from the owned file. */
	owned(s: Station): OwnedPair | null;
	/** Record a proven pair; resolves once the owned file is written. */
	record(s: Station, pair: OwnedPair): Promise<void>;
	/** Drop the station's pair; resolves once the owned file is written. */
	forget(s: Station): Promise<void>;
	/**
	 * A BSSID write: the tick, a new look at the radio, then the guard and the
	 * reapply in one synchronous step. The look must admit the same write, show
	 * no attempt, and be at most `LAST_READ_MS` old. What is refused after the
	 * tick sends nothing; the tick changes nothing.
	 */
	write(
		s: Station,
		req: WriteRequest,
		admission: Sample,
		guard: SendGuard,
	): Promise<Sent<{ readonly write: PendingWrite }> & Looked>;
	/** What a station read says about a sent write; ends the barrier once known. */
	commit(w: PendingWrite, a: Applied): ReturnType<typeof commitOf>;
	/**
	 * Ends the barrier of a write whose activation is gone, once a live read
	 * shows the device on another activation (or gone). True if it ended.
	 */
	release(w: PendingWrite): Promise<boolean>;
	/** Proven (V = P + 1 or a witnessed gap) or ambiguous. */
	prove(w: PendingWrite, a: Applied): Promise<"proven" | "ambiguous">;
	/** The bracketed read-back of a proven write. */
	confirm(
		s: Station,
		w: PendingWrite,
		proven: bigint,
	): Promise<Result<ConfirmRead>>;
	/**
	 * A fence: a new nonce, the BSSID and marker unchanged, compare-and-swap
	 * on `base`'s version id. A timeout fence takes its own tick first; a
	 * restart fence takes none and claims nothing. `precheck` is in the same
	 * step as the tick and the send.
	 */
	fence(
		s: Station,
		mode: "restart" | "timeout",
		base: Applied,
		precheck: () => boolean,
	): Promise<Sent<{ readonly fence: PendingFence }>>;
	/** A live read shows the binding's activation is over; a failed read does not. */
	ended(s: Station): Promise<boolean>;
	/** The Wi-Fi client's interfaces; null when they cannot be read. */
	clientBox(): Promise<ClientBox | null>;
	/** The `State` of every one of them now, by name; null when any is unread. */
	clientStates(box: ClientBox): Promise<ReadonlyMap<string, string> | null>;
	/** Every version id held by an active connection now. */
	held(): Promise<ReadonlySet<bigint>>;
	/** The wrong-version probe, only on an `ACTIVATED` station. */
	probe(s: Station): Promise<ProbeAnswer>;
	accessPoints(s: Station): Promise<AccessPointRead[] | null>;
	/** `LastScan`: CLOCK_BOOTTIME ms of the last finished scan, -1 never. */
	lastScan(s: Station): Promise<number | null>;
	/** The last scan of ours this NetworkManager took; null when none. */
	ownScan(s: Station): Promise<OwnScan | null>;
	/** Every activated Wi-Fi station radio; null when they cannot be read. */
	wifiRadios(): Promise<WifiRadio[] | null>;
	requestScan(
		s: Station,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused">;
	/**
	 * Have the Wi-Fi client drop and remake its association with the access
	 * point it is on. The activation stays; only the link is new.
	 */
	reattach(s: Station): Promise<"requested" | "spacing" | "refused">;
	dispose(): void;
}

export function createNmActuator(deps: ActuatorDeps): NmActuator {
	if (!isInstanceId(deps.instance)) throw new Error("bad instance id");
	const { transport, instance } = deps;
	let epoch = 0;
	/** The instance bound on this connection; null after any reconnect. */
	let nm: NmInstance | null = null;
	/** The last instance seen, which the barriers and scan times belong to. */
	let known: NmInstance | null = null;
	let nmUnder = "";
	/** Owned-file updates, one at a time. */
	let ownedQueue: Promise<void> = Promise.resolve();
	let ownedFile: OwnedFile | null = null;
	let markerSeq = 0;
	let tickSeq = 0;
	/** device → the write between its send and its provenance read. */
	const barrier = new Map<string, PendingWrite>();
	const scannedAt = new Map<string, number>();
	/** Of those, the last one NetworkManager took. */
	const askedAt = new Map<string, number>();
	const reattachedAt = new Map<string, number>();

	// A new connection may reach a new daemon under the old unique name:
	// every binding ends until the next bind reads the instance again.
	const bump = () => {
		epoch += 1;
		nm = null;
		nmUnder = "";
	};
	transport.on("disconnected", bump);
	transport.on("reconnected", bump);
	transport.on("connected", bump);

	/** The one place a call leaves. */
	function call(
		which: Member,
		destination: string,
		path: string,
		signature: string,
		args: DbusValue[],
		timeoutMs = READ_TIMEOUT_MS,
	): Promise<MethodReply> {
		const { iface, member } = MEMBERS[which];
		return transport.callMethod({
			destination,
			path,
			interface: iface,
			member,
			signature,
			args,
			timeoutMs,
		});
	}

	async function get(at: string, path: string, iface: string, name: string) {
		return unwrap((await call("get", at, path, "ss", [iface, name])).body[0]);
	}
	async function getAll(at: string, path: string, iface: string) {
		return dict((await call("getAll", at, path, "s", [iface])).body[0]);
	}
	async function clientGet(at: string, path: string, which: ClientRead) {
		const { iface, property } = CLIENT_READS[which];
		return get(at, path, iface, property);
	}

	async function nameOwner(service: string): Promise<string | null> {
		try {
			const r = await call("nameOwner", BUS, BUS_PATH, "s", [service]);
			const name = r.body[0];
			return typeof name === "string" && /^:[\d.]+$/.test(name) ? name : null;
		} catch (e) {
			if (
				dbusErrorParts(e)?.name === "org.freedesktop.DBus.Error.NameHasNoOwner"
			)
				return null;
			throw e;
		}
	}

	/** NetworkManager's instance: unique name, process and boot id. */
	async function bindNm(): Promise<NmInstance | null> {
		const startEpoch = epoch;
		const name = await nameOwner(NM_SERVICE);
		if (name === null) {
			nm = null;
			return null;
		}
		if (nm !== null && nmUnder === `${startEpoch}\n${name}` && nm.name === name)
			return nm;
		const pid = (await call("processId", BUS, BUS_PATH, "s", [name])).body[0];
		const start = typeof pid === "number" ? deps.readProcessStart(pid) : null;
		const bootId = deps.readBootId();
		if (start === null || bootId === null || epoch !== startEpoch) {
			// Unreadable, or the connection changed meanwhile: fail closed.
			nm = null;
			nmUnder = "";
			return null;
		}
		const next: NmInstance = { name, process: `${pid}:${start}`, bootId };
		// Behind any owned-file update still running for an older instance,
		// so that update cannot put its file back over this one.
		await loadOwned(next);
		if (epoch !== startEpoch) {
			nm = null;
			nmUnder = "";
			return null;
		}
		if (known === null || !sameInstance(known, next)) {
			barrier.clear();
			scannedAt.clear();
			askedAt.clear();
		}
		nm = next;
		known = next;
		nmUnder = `${startEpoch}\n${name}`;
		return nm;
	}

	/** The owned file for this instance, read once, in the update queue. */
	function loadOwned(next: NmInstance): Promise<void> {
		return queueOwned(async () => {
			if (ownedFile !== null && sameInstance(ownedFile.nm, next)) return;
			const file = parseOwned(await deps.owned.read());
			ownedFile =
				file !== null && sameInstance(file.nm, next)
					? file
					: { nm: next, devices: {} };
		});
	}

	/** Runs one owned-file step after the previous one, failed or not. */
	function queueOwned(step: () => Promise<void>): Promise<void> {
		const run = ownedQueue.then(step);
		ownedQueue = run.catch(() => undefined);
		return run;
	}

	function failed<T>(reason: Failure, detail?: string): Result<T> {
		return detail === undefined
			? { ok: false, reason }
			: { ok: false, reason, detail };
	}

	function busFailure<T>(e: unknown): Result<T> {
		const parts = dbusErrorParts(e);
		if (
			parts &&
			(GONE_BUS_ERRORS.has(parts.name) ||
				parts.name === "org.freedesktop.DBus.Error.UnknownObject")
		)
			return failed("teardown", parts.name);
		return failed("bus-error", parts?.name ?? String(e));
	}

	async function findDevice(at: string, ifname: string) {
		const r = await call("devices", at, NM_PATH, "", []);
		for (const p of asPaths(r.body[0]))
			if ((await get(at, p, NM_DEVICE, "Interface")) === ifname) return p;
		return null;
	}

	async function bind(identity: RadioIdentity): Promise<Result<Station>> {
		const permMac = normalizeBssid(identity.permMac);
		if (permMac === null) return failed("identity-mismatch", "permanent MAC");
		try {
			const inst = await bindNm();
			if (inst === null) return failed("nm-absent");
			const at = inst.name;
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return failed("ifindex-changed");
			const device = await findDevice(at, identity.ifname);
			if (device === null) return failed("no-device");
			const dev = await getAll(at, device, NM_DEVICE);
			if (dev.get("Interface") !== identity.ifname)
				return failed("identity-mismatch", "interface");
			if (dev.get("DeviceType") !== NM_DEVICE_TYPE_WIFI)
				return failed("not-wifi");
			const wifi = await getAll(at, device, NM_WIRELESS);
			if (normalizeBssid(asString(wifi.get("PermHwAddress"))) !== permMac)
				return failed("identity-mismatch", "permanent MAC");
			if (wifi.get("Mode") !== NM_802_11_MODE_INFRA)
				return failed("not-infrastructure");
			if (dev.get("State") !== NM_STATE_ACTIVATED)
				return failed("not-activated");
			const activeConnection = asString(dev.get("ActiveConnection"));
			if (activeConnection === null || activeConnection === "/")
				return failed("not-activated");
			const client = await nameOwner(CLIENT_SERVICE);
			if (client === null) return failed("client-absent");
			let clientInterface: string | null = null;
			for (const p of asPaths(
				await clientGet(client, CLIENT_PATH, "interfaces"),
			))
				if ((await clientGet(client, p, "ifname")) === identity.ifname)
					clientInterface = p;
			if (clientInterface === null) return failed("client-interface-unknown");
			// NetworkManager adds one network per activation; anything else is
			// not the object it writes to.
			const networks = asPaths(
				await clientGet(client, clientInterface, "networks"),
			);
			// After a link loss the client has no current network ("/") while
			// NetworkManager keeps the activation; it still binds, so an owned
			// lock can be cleared. Another current network cannot, nor a
			// network list that changed around the read.
			const current = await clientGet(
				client,
				clientInterface,
				"currentNetwork",
			);
			const again = asPaths(
				await clientGet(client, clientInterface, "networks"),
			);
			if (
				networks.length !== 1 ||
				again.length !== 1 ||
				again[0] !== networks[0] ||
				(current !== "/" && current !== networks[0])
			)
				return failed("client-network-unknown");
			const after = await getAll(at, device, NM_DEVICE);
			if (
				after.get("ActiveConnection") !== activeConnection ||
				after.get("State") !== NM_STATE_ACTIVATED
			)
				return failed("teardown", "activation changed");
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return failed("ifindex-changed");
			if (nm === null || !sameInstance(nm, inst))
				return failed("teardown", "NetworkManager changed");
			return {
				ok: true,
				value: {
					identity,
					nm: inst,
					client,
					device,
					activeConnection,
					clientInterface,
					network: networks[0] as string,
				},
			};
		} catch (e) {
			return busFailure(e);
		}
	}

	/** The applied connection, then the device's activation, for one device. */
	async function appliedOn(
		at: string,
		device: string,
		activeConnection: string,
	): Promise<Result<Applied>> {
		const r = await call("applied", at, device, "u", [0]);
		const settings = parseSettings(r.body[0]);
		const v = asBigint(r.body[1]);
		if (settings === null || v === null || v === 0n)
			return failed("unreadable", "applied connection");
		const now = asString(await get(at, device, NM_DEVICE, "ActiveConnection"));
		if (now !== activeConnection)
			return failed("teardown", "activation changed");
		return { ok: true, value: appliedOf(settings, v, activeConnection) };
	}

	async function applied(s: Station): Promise<Result<Applied>> {
		if (!stillBound(s)) return failed("teardown", "binding changed");
		try {
			const r = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!stillBound(s)) return failed("teardown", "binding changed");
			return r;
		} catch (e) {
			return busFailure(e);
		}
	}

	async function kernel(s: Station): Promise<KernelEntry[] | null> {
		try {
			const out = await deps.run(
				"iw",
				["dev", argMatch(ID_RE, s.identity.ifname), "station", "dump"],
				{ timeout: IW_TIMEOUT_MS, quiet: true },
			);
			return parseStationDump(out);
		} catch {
			return null;
		}
	}

	/** The client network's `bssid`: null unset, undefined unreadable. */
	async function readback(s: Station): Promise<string | null | undefined> {
		const props = dict(await clientGet(s.client, s.network, "network"));
		const raw = props.get("bssid");
		if (raw === undefined) return null;
		return normalizeBssid(asString(raw)) ?? undefined;
	}

	function stillBound(s: Station): boolean {
		return (
			nm !== null &&
			sameInstance(nm, s.nm) &&
			deps.readIfindex(s.identity.ifname) === s.identity.ifindex
		);
	}

	async function sample(s: Station): Promise<Result<Sample>> {
		if (!stillBound(s)) return failed("teardown", "binding changed");
		try {
			const k1 = await kernel(s);
			if (k1 === null) return failed("unreadable", "station table");
			const a1 = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!a1.ok) return a1;
			// The client is read only after A1's reply: NetworkManager sent every
			// write up to A1's version to it before answering.
			const state = asString(
				await clientGet(s.client, s.clientInterface, "state"),
			);
			if (state === null) return failed("unreadable", "client state");
			const back = await readback(s);
			if (back === undefined) return failed("unreadable", "client bssid");
			const a2 = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!a2.ok) return a2;
			const k2 = await kernel(s);
			if (k2 === null) return failed("unreadable", "station table");
			if (!stillBound(s)) return failed("teardown", "binding changed");
			return {
				ok: true,
				value: { k1, a1: a1.value, state, readback: back, a2: a2.value, k2 },
			};
		} catch (e) {
			return busFailure(e);
		}
	}

	async function client(s: Station): Promise<Result<ClientView>> {
		if (!stillBound(s)) return failed("teardown", "binding changed");
		try {
			const state = asString(
				await clientGet(s.client, s.clientInterface, "state"),
			);
			const back = await readback(s);
			const scanning = await clientGet(s.client, s.clientInterface, "scanning");
			if (state === null || back === undefined || typeof scanning !== "boolean")
				return failed("unreadable", "client");
			if (!stillBound(s)) return failed("teardown", "binding changed");
			return { ok: true, value: { state, readback: back, scanning } };
		} catch (e) {
			return busFailure(e);
		}
	}

	async function clientBox(): Promise<ClientBox | null> {
		try {
			const client = await nameOwner(CLIENT_SERVICE);
			if (client === null) return null;
			const paths = asPaths(await clientGet(client, CLIENT_PATH, "interfaces"));
			const interfaces: ClientBox["interfaces"][number][] = [];
			for (const [i, ifname] of (
				await Promise.all(paths.map((p) => clientGet(client, p, "ifname")))
			)
				.map(asString)
				.entries()) {
				if (ifname === null) return null;
				const ifindex = deps.readIfindex(ifname);
				interfaces.push({ path: paths[i] as string, ifname, ifindex });
			}
			return { client, interfaces };
		} catch {
			return null;
		}
	}

	async function clientStates(
		box: ClientBox,
	): Promise<ReadonlyMap<string, string> | null> {
		try {
			const out = new Map<string, string>();
			const { client } = box;
			await Promise.all(
				box.interfaces.map(async ({ path, ifname }) => {
					const state = asString(await clientGet(client, path, "state"));
					if (state !== null) out.set(ifname, state);
				}),
			);
			return out.size === box.interfaces.length ? out : null;
		} catch {
			return null;
		}
	}

	/** The counter connection: its device and applied connection, or null. */
	async function counter(
		at: string,
	): Promise<{ device: string; active: string; applied: Applied } | null> {
		const actives = asPaths(
			await get(at, NM_PATH, NM_SERVICE, "ActiveConnections"),
		);
		const found: { device: string; active: string }[] = [];
		for (const p of actives) {
			const a = await getAll(at, p, NM_ACTIVE);
			if (
				a.get("Id") === COUNTER_CONNECTION_ID &&
				a.get("Type") === "dummy" &&
				a.get("State") === NM_ACTIVE_ACTIVATED
			) {
				const devs = asPaths(a.get("Devices"));
				if (devs.length === 1)
					found.push({ device: devs[0] as string, active: p });
			}
		}
		const only = found.length === 1 ? found[0] : undefined;
		if (only === undefined) return null;
		const r = await appliedOn(at, only.device, only.active);
		return r.ok
			? { device: only.device, active: only.active, applied: r.value }
			: null;
	}

	/** Tick the counter connection, then read its version id P. */
	async function tick(
		at: string,
		allowed: () => boolean,
	): Promise<{ ok: true; p: bigint } | { ok: false; reason: WriteFailure }> {
		const c = await counter(at);
		if (c === null) return { ok: false, reason: "no-counter" };
		if (!allowed()) return { ok: false, reason: "prechecked-out" };
		tickSeq += 1;
		const marker = { instance, seq: tickSeq, bssid: null };
		const settings = buildTick(c.applied.settings, marker);
		try {
			await call(
				"reapply",
				at,
				c.device,
				"a{sa{sv}}tu",
				reapplyArgs(settings, c.applied.v, "write"),
				REAPPLY_TIMEOUT_MS,
			);
		} catch (e) {
			const o = classifyReply(e);
			return {
				ok: false,
				reason:
					o.kind === "refused" && o.reason === "version-mismatch"
						? "tick-conflict"
						: "no-counter",
			};
		}
		// P counts only from this tick's own commit: the same activation, a
		// later version and this tick's marker. A reactivated counter or
		// another tick in between proves nothing.
		const after = await appliedOn(at, c.device, c.active);
		if (!after.ok) return { ok: false, reason: "no-counter" };
		if (
			after.value.v <= c.applied.v ||
			after.value.markerText !== formatMarker(marker)
		)
			return { ok: false, reason: "tick-conflict" };
		return { ok: true, p: after.value.v };
	}

	async function held(): Promise<ReadonlySet<bigint>> {
		const out = new Set<bigint>();
		const inst = nm;
		if (inst === null) return out;
		const at = inst.name;
		for (const p of asPaths(
			await get(at, NM_PATH, NM_SERVICE, "ActiveConnections"),
		)) {
			const a = await getAll(at, p, NM_ACTIVE);
			for (const d of asPaths(a.get("Devices"))) {
				try {
					const v = asBigint((await call("applied", at, d, "u", [0])).body[1]);
					if (v !== null && v !== 0n) out.add(v);
				} catch {
					// A device without an applied connection holds no id.
				}
			}
		}
		return out;
	}

	function sendReapply(s: Station, args: DbusValue[]): Promise<ReplyOutcome> {
		return call(
			"reapply",
			s.nm.name,
			s.device,
			"a{sa{sv}}tu",
			args,
			REAPPLY_TIMEOUT_MS,
		).then(
			(): ReplyOutcome => ({ kind: "success" }),
			(e: unknown) => classifyReply(e),
		);
	}

	async function write(
		s: Station,
		req: WriteRequest,
		admission: Sample,
		guard: SendGuard,
	): Promise<Sent<{ readonly write: PendingWrite }> & Looked> {
		const no = (reason: WriteFailure) => ({
			ok: false as const,
			reason,
			...(readMs === null ? {} : { lookMs: deps.now() - readMs }),
		});
		let readMs: number | null = null;
		const owned = () => ownedPairOf(ownedFile, s.nm, s.device);
		if (!stillBound(s)) return no("station-changed");
		if (barrier.has(s.device)) return no("barrier");
		if (admission.a2.activeConnection !== s.activeConnection)
			return no("station-changed");
		const before = admitWrite(req, admission, owned());
		if (typeof before === "string") return no(before);
		const box = await clientBox();
		if (box === null) return no("client-unreadable");
		let p: bigint;
		try {
			const t = await tick(s.nm.name, guard.tick);
			if (!t.ok) return no(t.reason);
			p = t.p;
		} catch {
			return no("no-counter");
		}
		readMs = deps.now();
		const [sampled, [roster, states]] = await Promise.all([
			sample(s),
			// Read anew: one that came during the tick may be in an attempt.
			clientBox().then(
				async (b) => [b, b === null ? null : await clientStates(b)] as const,
			),
			guard.look?.(),
		]);
		if (!sampled.ok) return no(sampled.reason);
		if (roster === null || states === null) return no("client-unreadable");
		if (!sameRoster(box, roster)) return no("roster-changed");
		const fresh = sampled.value;
		if (
			classify(fresh).phase === "attempt" ||
			ATTEMPT_STATES.has(states.get(s.identity.ifname) ?? "")
		)
			return no("attempt");
		const admitted = admitWrite(req, fresh, owned());
		if (typeof admitted === "string") return no(admitted);
		if (
			admitted.va !== before.va ||
			admitted.activeConnection !== before.activeConnection ||
			admitted.origin?.bssid !== before.origin?.bssid ||
			admitted.origin?.t !== before.origin?.t
		)
			return no("station-changed");
		// From here to the send nothing awaits: the checks and the write are
		// one step.
		if (!stillBound(s) || barrier.has(s.device)) return no("station-changed");
		const lookMs = deps.now() - readMs;
		if (lookMs > LAST_READ_MS) return no("reads-too-old");
		if (!guard.send({ sample: fresh, states })) return no("prechecked-out");
		const seq = markerSeq + 1;
		const settings = buildBssidWrite(admitted.settings, {
			target: admitted.target,
			marker: { instance, seq, bssid: admitted.target },
		});
		const args = reapplyArgs(settings, admitted.va, "write");
		markerSeq = seq;
		const reply = sendReapply(s, args);
		const w: PendingWrite = {
			kind: admitted.kind,
			target: admitted.target,
			va: admitted.va,
			activeConnection: admitted.activeConnection,
			instance,
			seq,
			p,
			device: s.device,
			client: s.client,
			clientInterface: s.clientInterface,
			network: s.network,
			origin: admitted.origin,
			reply,
		};
		barrier.set(s.device, w);
		// A refusal commits nothing: the barrier ends with it.
		void reply.then((o) => {
			if (o.kind === "refused" && barrier.get(s.device) === w)
				barrier.delete(s.device);
		});
		return { ok: true, write: w, lookMs };
	}

	function commit(w: PendingWrite, a: Applied) {
		const c = commitOf(w, a);
		if (c !== "pending" && barrier.get(w.device) === w)
			barrier.delete(w.device);
		return c;
	}

	async function release(w: PendingWrite): Promise<boolean> {
		if (barrier.get(w.device) !== w) return true;
		try {
			const inst = await bindNm();
			// A new instance has already dropped every barrier.
			if (inst === null) return barrier.get(w.device) !== w;
			if (!(await activationGone(inst.name, w))) return false;
			if (barrier.get(w.device) === w) barrier.delete(w.device);
			return true;
		} catch {
			return false;
		}
	}

	/** The device is on another activation (or gone), or its client network is. */
	async function activationGone(
		at: string,
		w: ActivationRef,
	): Promise<boolean> {
		let now: string | null;
		try {
			now = asString(await get(at, w.device, NM_DEVICE, "ActiveConnection"));
		} catch (e) {
			const f = busFailure(e);
			if (f.ok || f.reason !== "teardown") return false;
			now = null;
		}
		return now !== w.activeConnection || (await clientGone(w));
	}

	async function ended(s: Station): Promise<boolean> {
		try {
			if ((await nameOwner(NM_SERVICE)) === null) return true;
			const inst = await bindNm();
			if (inst === null) return false;
			if (!sameInstance(inst, s.nm)) return true;
			if (deps.readIfindex(s.identity.ifname) !== s.identity.ifindex)
				return true;
			return await activationGone(inst.name, s);
		} catch {
			return false;
		}
	}

	/**
	 * The client network the write was meant for is gone: another client
	 * process, or the network left its interface. A failed read is not.
	 */
	async function clientGone(w: ActivationRef): Promise<boolean> {
		try {
			if ((await nameOwner(CLIENT_SERVICE)) !== w.client) return true;
			return !asPaths(
				await clientGet(w.client, w.clientInterface, "networks"),
			).includes(w.network);
		} catch (e) {
			const f = busFailure(e);
			return !f.ok && f.reason === "teardown";
		}
	}

	async function prove(
		w: PendingWrite,
		a: Applied,
	): Promise<"proven" | "ambiguous"> {
		if (commitOf(w, a) !== "ours") return "ambiguous";
		if (a.v === w.p + 1n) return "proven";
		try {
			// The witness read is taken after the read that showed V.
			return provenBy(w.p, a.v, await held()) ? "proven" : "ambiguous";
		} catch {
			return "ambiguous";
		}
	}

	async function confirm(
		s: Station,
		w: PendingWrite,
		proven: bigint,
	): Promise<Result<ConfirmRead>> {
		if (!stillBound(s)) return failed("teardown", "binding changed");
		let a1: Applied;
		try {
			const r = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!r.ok) return r;
			a1 = r.value;
		} catch (e) {
			return busFailure(e);
		}
		if (!stillBound(s)) return failed("teardown", "binding changed");
		// A takeover A1 already shows stands whatever the later reads do.
		const early = takenOver(w, proven, a1);
		const takeover = (): Result<ConfirmRead> => ({
			ok: true,
			value: { result: "taken-over", mismatch: null },
		});
		let back: string | null | undefined;
		try {
			back = await readback(s);
		} catch (e) {
			return early ? takeover() : busFailure(e);
		}
		if (back === undefined)
			return early ? takeover() : failed("unreadable", "client bssid");
		let a2: Applied;
		try {
			const r = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!r.ok) return early ? takeover() : r;
			a2 = r.value;
		} catch (e) {
			return early ? takeover() : busFailure(e);
		}
		if (!stillBound(s))
			return early ? takeover() : failed("teardown", "binding changed");
		return {
			ok: true,
			value: {
				result: confirmWrite(w, proven, a1, back, a2),
				mismatch: readMismatch(a1, back, a2),
			},
		};
	}

	async function fence(
		s: Station,
		mode: "restart" | "timeout",
		base: Applied,
		precheck: () => boolean,
	): Promise<Sent<{ readonly fence: PendingFence }>> {
		const no = (reason: WriteFailure) => ({ ok: false as const, reason });
		if (!stillBound(s) || base.activeConnection !== s.activeConnection)
			return no("station-changed");
		let p: bigint | null = null;
		if (mode === "timeout") {
			try {
				const t = await tick(s.nm.name, precheck);
				if (!t.ok) return no(t.reason);
				p = t.p;
			} catch {
				return no("no-counter");
			}
			if (!stillBound(s)) return no("station-changed");
		}
		const nonce = deps.nonce();
		if (!isNonce(nonce) || !precheck()) return no("prechecked-out");
		const args = reapplyArgs(buildFence(base.settings, nonce), base.v, "write");
		const attempt: FenceAttempt = {
			nonce,
			p,
			va: base.v,
			activeConnection: base.activeConnection,
			bssid: base.bssid,
			markerText: base.markerText,
		};
		return { ok: true, fence: { attempt, reply: sendReapply(s, args) } };
	}

	async function probe(s: Station): Promise<ProbeAnswer> {
		if (!stillBound(s)) return "unknown";
		try {
			const dev = await getAll(s.nm.name, s.device, NM_DEVICE);
			if (
				dev.get("State") !== NM_STATE_ACTIVATED ||
				dev.get("ActiveConnection") !== s.activeConnection
			)
				return "unknown";
			const a = await appliedOn(s.nm.name, s.device, s.activeConnection);
			if (!a.ok) return "unknown";
			let target: string | null = null;
			if (a.value.bssid === null) {
				const ap = asString(
					await get(s.nm.name, s.device, NM_WIRELESS, "ActiveAccessPoint"),
				);
				if (ap === null || ap === "/") return "unknown";
				target = normalizeBssid(
					asString(await get(s.nm.name, ap, NM_ACCESS_POINT, "HwAddress")),
				);
				if (target === null) return "unknown";
			}
			const args = reapplyArgs(
				buildProbe(a.value.settings, target),
				PROBE_VERSION_ID,
				"probe",
			);
			if (!stillBound(s)) return "unknown";
			return probeAnswer(await sendReapply(s, args));
		} catch {
			return "unknown";
		}
	}

	/**
	 * One owned-file update at a time, each built from the file as the
	 * previous update left it, so two radios' records never overwrite each
	 * other.
	 */
	function persist(
		s: Station,
		change: (devices: OwnedFile["devices"]) => OwnedFile["devices"] | null,
	): Promise<void> {
		return queueOwned(async () => {
			if (ownedFile === null || !sameInstance(ownedFile.nm, s.nm))
				throw new Error("owned file of another NetworkManager instance");
			const devices = change({ ...ownedFile.devices });
			if (devices === null) return;
			const next: OwnedFile = { nm: s.nm, devices };
			await deps.owned.write(serializeOwned(next));
			ownedFile = next;
		});
	}

	async function wifiRadios(): Promise<WifiRadio[] | null> {
		try {
			const inst = await bindNm();
			if (inst === null) return null;
			const at = inst.name;
			const out: WifiRadio[] = [];
			const r = await call("devices", at, NM_PATH, "", []);
			for (const path of asPaths(r.body[0])) {
				const dev = await getAll(at, path, NM_DEVICE);
				if (
					dev.get("DeviceType") !== NM_DEVICE_TYPE_WIFI ||
					dev.get("State") !== NM_STATE_ACTIVATED
				)
					continue;
				const wifi = await getAll(at, path, NM_WIRELESS);
				if (wifi.get("Mode") !== NM_802_11_MODE_INFRA) continue;
				const ifname = asString(dev.get("Interface"));
				const permMac = normalizeBssid(asString(wifi.get("PermHwAddress")));
				const activeConnection = asString(dev.get("ActiveConnection"));
				if (ifname === null || activeConnection === null) return null;
				const ifindex = deps.readIfindex(ifname);
				// Without these it cannot be bound, so nothing of ours is on it.
				if (permMac === null || ifindex === null) continue;
				const a = await appliedOn(at, path, activeConnection);
				if (!a.ok) return null;
				out.push({
					identity: { ifname, ifindex, permMac },
					activeConnection,
					ssid: settingsWifi(a.value.settings).ssid,
				});
			}
			return out;
		} catch {
			return null;
		}
	}

	/** An access point's properties, null when it has left the list since. */
	async function accessPoint(at: string, path: string) {
		try {
			return await getAll(at, path, NM_ACCESS_POINT);
		} catch (e) {
			if (OBJECT_GONE.has(dbusErrorParts(e)?.name ?? "")) return null;
			throw e;
		}
	}

	async function lastScan(s: Station): Promise<number | null> {
		if (!stillBound(s)) return null;
		try {
			const x = asBigint(
				await get(s.nm.name, s.device, NM_WIRELESS, "LastScan"),
			);
			return stillBound(s) && x !== null ? Number(x) : null;
		} catch {
			return null;
		}
	}

	async function accessPoints(s: Station): Promise<AccessPointRead[] | null> {
		if (!stillBound(s)) return null;
		try {
			const paths = asPaths(
				await get(s.nm.name, s.device, NM_WIRELESS, "AccessPoints"),
			);
			const out: AccessPointRead[] = [];
			for (const path of paths) {
				const ap = await accessPoint(s.nm.name, path);
				if (ap === null) continue;
				const bssid = normalizeBssid(asString(ap.get("HwAddress")));
				const ssid = ap.get("Ssid");
				if (bssid === null || !(ssid instanceof Uint8Array)) continue;
				const num = (k: string) => {
					const x = ap.get(k);
					return typeof x === "number" ? x : -1;
				};
				const u32 = (k: string) => {
					const x = num(k);
					return Number.isInteger(x) && x >= 0 && x < 2 ** 32 ? x : null;
				};
				const flags = u32("Flags");
				const wpaFlags = u32("WpaFlags");
				const rsnFlags = u32("RsnFlags");
				out.push({
					path,
					bssid,
					ssid,
					security:
						flags === null || wpaFlags === null || rsnFlags === null
							? null
							: {
									wpaFlags,
									rsnFlags,
									privacy: (flags & AP_FLAG_PRIVACY) !== 0,
								},
					strength: num("Strength"),
					frequency: num("Frequency"),
					lastSeen: num("LastSeen"),
				});
			}
			return stillBound(s) ? out : null;
		} catch {
			return null;
		}
	}

	async function ownScan(s: Station): Promise<OwnScan | null> {
		const endedMs = await lastScan(s);
		const askedMs = stillBound(s) ? askedAt.get(s.device) : undefined;
		return askedMs === undefined || endedMs === null
			? null
			: { askedMs, endedMs };
	}

	async function reattach(
		s: Station,
	): Promise<"requested" | "spacing" | "refused"> {
		if (!stillBound(s)) return "refused";
		const now = deps.boottimeMs();
		if (now === undefined) return "refused";
		const last = reattachedAt.get(s.device);
		if (last !== undefined && now - last < REATTACH_SPACING_MS)
			return "spacing";
		reattachedAt.set(s.device, now);
		try {
			await call("reattach", s.client, s.clientInterface, "", []);
			return "requested";
		} catch {
			return "refused";
		}
	}

	async function requestScan(
		s: Station,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused"> {
		if (!stillBound(s) || ssid.length === 0 || ssid.length > 32)
			return "refused";
		const now = deps.boottimeMs();
		if (now === undefined) return "refused";
		const last = scannedAt.get(s.device);
		if (last !== undefined && now - last < SCAN_SPACING_MS) return "spacing";
		// NetworkManager takes a request during a scan too, and the client then
		// refuses it: what is being heard would count as heard before we asked.
		const asked = askedAt.get(s.device);
		if (asked !== undefined && now - asked < SCAN_RUNS_MS) {
			const ended = await lastScan(s);
			if (ended === null || ended < asked) return "spacing";
			if (!stillBound(s)) return "refused";
			if (scannedAt.get(s.device) !== last) return "spacing";
		}
		scannedAt.set(s.device, now);
		try {
			await call("scan", s.nm.name, s.device, "a{sv}", [
				[["ssids", variant("aay", [ssid])]],
			]);
			if (stillBound(s)) askedAt.set(s.device, now);
			return "requested";
		} catch {
			return "refused";
		}
	}

	return {
		instance,
		async qualification() {
			const none = {
				version: null,
				daemon: null,
				qualified: false,
				counter: false,
			};
			try {
				const inst = await bindNm();
				if (inst === null) return none;
				const daemon = asString(
					await get(inst.name, NM_PATH, NM_SERVICE, "Version"),
				);
				const installed = await deps.readInstalledVersion();
				const pid = Number(inst.process.split(":")[0]);
				const exe = Number.isSafeInteger(pid) ? deps.readProcessExe(pid) : null;
				const hasCounter = (await counter(inst.name)) !== null;
				// The reads belong to one daemon only if it is still the one bound.
				const same = nm !== null && sameInstance(nm, inst);
				return {
					version: installed,
					daemon,
					qualified: same && qualifiedBuild({ daemon, installed, exe }),
					counter: same && hasCounter,
				};
			} catch {
				return none;
			}
		},
		bind,
		sample,
		applied,
		client,
		owned: (s) => ownedPairOf(ownedFile, s.nm, s.device),
		record(s, pair) {
			return persist(s, (devices) => ({ ...devices, [s.device]: pair }));
		},
		async forget(s) {
			if (ownedFile === null || !sameInstance(ownedFile.nm, s.nm)) return;
			await persist(s, (devices) => {
				if (!(s.device in devices)) return null;
				return Object.fromEntries(
					Object.entries(devices).filter(([d]) => d !== s.device),
				);
			});
		},
		write,
		commit,
		release,
		ended,
		clientBox,
		clientStates,
		prove,
		confirm,
		fence,
		held,
		probe,
		accessPoints,
		lastScan,
		wifiRadios,
		ownScan,
		requestScan,
		reattach,
		dispose() {
			transport.off("disconnected", bump);
			transport.off("reconnected", bump);
			transport.off("connected", bump);
		},
	};
}
