/**
 * The actuator's backend for the current NetworkManager patch design: the
 * BSSID lock through `Reapply` on a live Wi-Fi station, with a private flag,
 * two keys in `user.data` and a downstream D-Bus interface for results.
 * Every call to the daemon for a lock is in this file; the request rules
 * and settlement are the actuator's (`nm-actuator.ts`). If the daemon's
 * interface changes, this file is replaced, not the actuator.
 *
 * Nothing in CeraUI loads it yet. On a stock NetworkManager it stays inert:
 * the patch's `Version` property does not exist there, and the stock daemon
 * refuses the private flag with nothing changed.
 *
 * What it may call, and nothing else (the guard test holds this list):
 * - `GetNameOwner` on the bus, to bind NetworkManager's unique name. Every
 *   other call goes to that unique name, so a call meant for a daemon that
 *   has since restarted fails at the bus instead of reaching the new one.
 * - `GetConnectionUnixProcessID` on the bus, with the process's start time
 *   from `/proc`, read again whenever the name or the bus connection
 *   changes: a restarted bus can hand the same unique name to a new daemon,
 *   so the daemon is the name and the process together. A change of either
 *   drops every binding.
 * - `GetDevices` and property reads (`Get`, `GetAll`) of devices, access
 *   points and the lock interface.
 * - `GetAppliedConnection(0)`: the applied settings, without secrets, and
 *   their version id.
 * - `RequestScan` with one SSID, at most once per 8 s per radio.
 * - `Reapply`, in one wire format only: the settings just read with
 *   `802-11-wireless.bssid` set, moved or cleared; the marker
 *   `v1:<instance>:<seq>` in `user.data`; the two keys
 *   `org.openstreambox.expect-bssid` and `org.openstreambox.not-after` from
 *   the actuator's request; the version id read with them (never 0); flags
 *   `PRESERVE_EXTERNAL_IP | EXPECT_BSSID`.
 *
 * Device binding: the sysfs ifindex of the admitted radio is read before and
 * after NetworkManager's reads and must be the admitted one both times; the
 * device's `Interface` is the name, its `PermHwAddress` the radio's identity,
 * its active connection the same before and after the applied connection is
 * read.
 *
 * Outcomes: the patch publishes one entry per accepted request in `Results`.
 * An entry is this request's when it has the same unique name, device,
 * active connection and base version id. `Busy` false means no request of
 * any caller is open on the radio.
 */

import { readFileSync } from "node:fs";

import type {
	DbusTransport,
	DbusValue,
	DbusVariant,
	MethodReply,
} from "@ceralive/modem-control/transport";
import { variant } from "@ceralive/modem-control/transport";

import {
	type AccessPointRead,
	type BssidLockBackend,
	type MatchedOutcome,
	normalizeBssid,
	type Observation,
	type Ownership,
	type PendingRequest,
	type Probe,
	type RadioIdentity,
	type RadioState,
	type ReadFailure,
	type ReadResult,
	type RefusalClass,
	type ReplyOutcome,
	type RequestKind,
	type Submitted,
	type Verdict,
	type WireRequest,
} from "./nm-actuator.ts";

// ─── The patch's interface ───────────────────────────────────────────────────

const BUS = "org.freedesktop.DBus";
export const NM_SERVICE = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const PROPERTIES = "org.freedesktop.DBus.Properties";
const NM_DEVICE = "org.freedesktop.NetworkManager.Device";
const NM_WIRELESS = "org.freedesktop.NetworkManager.Device.Wireless";
const NM_ACCESS_POINT = "org.freedesktop.NetworkManager.AccessPoint";
export const BSSID_LOCK_INTERFACE =
	"org.openstreambox.NetworkManager.Device.BssidLock";

/** The coordinator's marker in `user.data`. */
export const MARKER_KEY = "org.openstreambox.roaming";
/** The patch's expectation key: the BSSID the radio must still be on. */
export const EXPECT_BSSID_KEY = "org.openstreambox.expect-bssid";
/** The patch's expiry key: CLOCK_BOOTTIME ms after which nothing may act. */
export const NOT_AFTER_KEY = "org.openstreambox.not-after";

export const REAPPLY_FLAG_PRESERVE_EXTERNAL_IP = 0x1;
export const REAPPLY_FLAG_EXPECT_BSSID = 0x40000000;
/** The one flag word every request carries. */
export const REAPPLY_FLAGS =
	REAPPLY_FLAG_PRESERVE_EXTERNAL_IP | REAPPLY_FLAG_EXPECT_BSSID;

/** NetworkManager's own limit on explicit scans while activated. */
export const SCAN_SPACING_MS = 8_000;

const NM_STATE_ACTIVATED = 100;
const NM_DEVICE_TYPE_WIFI = 2;
const READ_TIMEOUT_MS = 2_000;
/** Root's reapply is answered promptly; a stalled supplicant may hold it. */
const REAPPLY_TIMEOUT_MS = 25_000;

/** Every NetworkManager and bus member this module calls. */
const MEMBERS = {
	nameOwner: { iface: BUS, member: "GetNameOwner" },
	processId: { iface: BUS, member: "GetConnectionUnixProcessID" },
	devices: { iface: NM_SERVICE, member: "GetDevices" },
	get: { iface: PROPERTIES, member: "Get" },
	getAll: { iface: PROPERTIES, member: "GetAll" },
	applied: { iface: NM_DEVICE, member: "GetAppliedConnection" },
	reapply: { iface: NM_DEVICE, member: "Reapply" },
	scan: { iface: NM_WIRELESS, member: "RequestScan" },
} as const;
type Member = keyof typeof MEMBERS;

// ─── Values ──────────────────────────────────────────────────────────────────

const INSTANCE_RE = /^[0-9a-f]{8,32}$/;
const MARKER_RE = /^v1:([0-9a-f]{8,32}):(\d{1,15})$/;

function bssidFromBytes(bytes: Uint8Array): string | null {
	if (bytes.length !== 6) return null;
	return [...bytes]
		.map((b) => b.toString(16).padStart(2, "0").toUpperCase())
		.join(":");
}

function bssidToBytes(bssid: string): Uint8Array {
	return new Uint8Array(bssid.split(":").map((h) => Number.parseInt(h, 16)));
}

/** The applied connection as the bus decodes `a{sa{sv}}`. */
export type AppliedSettings = readonly (readonly [
	string,
	readonly (readonly [string, DbusVariant])[],
])[];

export interface Marker {
	readonly instance: string;
	readonly seq: number;
}

export function parseMarker(text: string | undefined): Marker | null {
	const m = text === undefined ? null : MARKER_RE.exec(text);
	return m ? { instance: m[1] as string, seq: Number(m[2]) } : null;
}

function isVariantValue(v: unknown): v is DbusVariant {
	return (
		typeof v === "object" &&
		v !== null &&
		typeof (v as DbusVariant).signature === "string" &&
		"value" in (v as object)
	);
}

/** Checks the decoded shape, so nothing below works on a guess. */
function parseSettings(value: DbusValue | undefined): AppliedSettings | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	for (const setting of value) {
		if (!Array.isArray(setting) || setting.length !== 2) return null;
		const [name, props] = setting;
		if (typeof name !== "string" || !Array.isArray(props)) return null;
		for (const prop of props) {
			if (!Array.isArray(prop) || prop.length !== 2) return null;
			if (typeof prop[0] !== "string" || !isVariantValue(prop[1])) return null;
		}
	}
	return value as unknown as AppliedSettings;
}

function settingProp(
	s: AppliedSettings,
	setting: string,
	key: string,
): DbusVariant | undefined {
	return s.find(([n]) => n === setting)?.[1].find(([k]) => k === key)?.[1];
}

/** `802-11-wireless.bssid` of the applied connection, or null. */
export function appliedLock(s: AppliedSettings): string | null {
	const v = settingProp(s, "802-11-wireless", "bssid");
	if (v?.signature !== "ay" || !(v.value instanceof Uint8Array)) return null;
	return v.value.length === 0 ? null : bssidFromBytes(v.value);
}

/** `user.data` of the applied connection. */
export function appliedUserData(s: AppliedSettings): Map<string, string> {
	const out = new Map<string, string>();
	const v = settingProp(s, "user", "data");
	if (v?.signature !== "a{ss}" || !Array.isArray(v.value)) return out;
	for (const pair of v.value)
		if (
			Array.isArray(pair) &&
			typeof pair[0] === "string" &&
			typeof pair[1] === "string"
		)
			out.set(pair[0], pair[1]);
	return out;
}

/**
 * Read from the applied connection: no BSSID is free whatever the marker
 * says (a lock cleared on link loss leaves the marker); a BSSID with this
 * instance's marker is its own, with another instance's marker foreign, and
 * without a marker an operator's.
 */
export function ownershipOf(
	lock: string | null,
	marker: Marker | null,
	instance: string,
): Ownership {
	if (lock === null) return "free";
	if (marker === null) return "operator";
	return marker.instance === instance ? "own" : "foreign";
}

/**
 * The settings of one request: the applied ones, with the BSSID changed,
 * the marker and the patch's two keys in `user.data`. Throws on a request
 * the wire format does not allow; `submit` refuses those first.
 */
export function buildReapplySettings(
	applied: AppliedSettings,
	opts: {
		readonly target: string | null;
		readonly marker: string;
		readonly expect: string;
		readonly notAfterMs: number;
	},
): AppliedSettings {
	if (applied.length === 0) throw new Error("empty connection");
	if (!applied.some(([n]) => n === "802-11-wireless"))
		throw new Error("not a Wi-Fi connection");
	if (normalizeBssid(opts.expect) === null) throw new Error("bad expectation");
	if (opts.target !== null && normalizeBssid(opts.target) === null)
		throw new Error("bad target");
	if (appliedLock(applied) === opts.target) throw new Error("no change");
	const data = appliedUserData(applied);
	data.delete(EXPECT_BSSID_KEY);
	data.delete(NOT_AFTER_KEY);
	data.set(MARKER_KEY, opts.marker);
	data.set(EXPECT_BSSID_KEY, opts.expect);
	data.set(NOT_AFTER_KEY, String(Math.floor(opts.notAfterMs)));
	const out: (readonly [
		string,
		readonly (readonly [string, DbusVariant])[],
	])[] = [];
	for (const [name, props] of applied) {
		if (name === "user") continue;
		if (name !== "802-11-wireless") {
			out.push([name, props]);
			continue;
		}
		const rest = props.filter(([k]) => k !== "bssid");
		out.push([
			name,
			opts.target === null
				? rest
				: [...rest, ["bssid", variant("ay", bssidToBytes(opts.target))]],
		]);
	}
	out.push([
		"user",
		[
			[
				"data",
				variant(
					"a{ss}",
					[...data].map(([k, v]) => [k, v]),
				),
			],
		],
	]);
	return out;
}

// ─── Results and replies ────────────────────────────────────────────────────

/** One entry of the patch's `Results`. */
export interface ResultEntry {
	readonly generation: bigint | null;
	readonly baseVersionId: bigint | null;
	readonly versionId: bigint | null;
	readonly activeConnection: string | null;
	readonly kind: string;
	readonly target: string | null;
	readonly outcome: string;
	readonly reason: string | null;
	readonly lock: string | null;
	readonly bssid: string | null;
}

function asBigint(v: DbusValue | undefined): bigint | null {
	if (typeof v === "bigint") return v;
	if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
	return null;
}

function asString(v: DbusValue | undefined): string | null {
	return typeof v === "string" ? v : null;
}

function dict(value: DbusValue | undefined): Map<string, DbusValue> {
	const out = new Map<string, DbusValue>();
	if (!Array.isArray(value)) return out;
	for (const pair of value)
		if (Array.isArray(pair) && typeof pair[0] === "string") {
			const v = pair[1] as DbusValue;
			out.set(pair[0], isVariantValue(v) ? v.value : v);
		}
	return out;
}

export function parseResults(value: DbusValue | undefined): ResultEntry[] {
	if (!Array.isArray(value)) return [];
	return value.map((raw) => {
		const e = dict(raw);
		return {
			generation: asBigint(e.get("generation")),
			baseVersionId: asBigint(e.get("base-version-id")),
			versionId: asBigint(e.get("version-id")),
			activeConnection: asString(e.get("active-connection")),
			kind: asString(e.get("kind")) ?? "",
			target: normalizeBssid(asString(e.get("target"))),
			outcome: asString(e.get("outcome")) ?? "",
			reason: asString(e.get("reason")),
			lock: normalizeBssid(asString(e.get("lock"))),
			bssid: normalizeBssid(asString(e.get("bssid"))),
		};
	});
}

const LOST_BUS_ERRORS = new Set([
	"org.freedesktop.DBus.Error.NoReply",
	"org.freedesktop.DBus.Error.Timeout",
	"org.freedesktop.DBus.Error.TimedOut",
	"org.freedesktop.DBus.Error.Disconnected",
]);
const GONE_BUS_ERRORS = new Set([
	"org.freedesktop.DBus.Error.ServiceUnknown",
	"org.freedesktop.DBus.Error.NameHasNoOwner",
]);

/** A D-Bus error's name and text, as the bus client surfaces it. */
export function dbusErrorParts(
	err: unknown,
): { name: string; text: string } | null {
	const e = err as { name?: unknown; message?: unknown } | null;
	const message = typeof e?.message === "string" ? e.message : "";
	const m = /^([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+): ?([\s\S]*)$/.exec(message);
	if (m) return { name: m[1] as string, text: m[2] as string };
	if (typeof e?.name === "string" && e.name.includes("."))
		return { name: e.name, text: message };
	return null;
}

/** What each reply error means for the request. */
export function classifyReplyError(err: unknown): ReplyOutcome {
	const parts = dbusErrorParts(err);
	if (parts === null)
		return {
			kind: "lost",
			detail: err instanceof Error ? err.message : String(err),
		};
	const { name, text } = parts;
	const error = name;
	if (LOST_BUS_ERRORS.has(name)) return { kind: "lost", detail: name };
	if (GONE_BUS_ERRORS.has(name))
		return {
			kind: "refused",
			refusal: { class: "nm-gone", reason: "nm-gone", error },
		};
	if (name === `${NM_DEVICE}.IncompatibleConnection`) {
		const r = /^bssid-reapply: ([a-z0-9-]+):/.exec(text);
		const reason = r ? (r[1] as string) : "incompatible";
		const cls: RefusalClass =
			reason === "target-unknown" || reason === "target-incompatible"
				? "hold-target"
				: reason === "busy"
					? "retry"
					: reason === "ap-on-phy"
						? "reserved"
						: "reread";
		return { kind: "refused", refusal: { class: cls, reason, error } };
	}
	const last = name.slice(name.lastIndexOf(".") + 1);
	if (name === `${NM_DEVICE}.Failed` || last === "InvalidArgument")
		return { kind: "refused", refusal: { class: "bug", reason: last, error } };
	return { kind: "refused", refusal: { class: "reread", reason: last, error } };
}

const EXPECTED_OUTCOME: Record<RequestKind, string> = {
	move: "moved",
	lock: "locked",
	clear: "cleared",
};

/** What an entry means for the caller. */
export function entryVerdict(kind: RequestKind, entry: ResultEntry): Verdict {
	if (entry.outcome === EXPECTED_OUTCOME[kind]) return "done";
	switch (entry.outcome) {
		case "not-moved":
			return "not-moved";
		case "failed":
			return "target-failed";
		case "aborted":
			return entry.reason === "deadline" ? "target-failed" : "reread";
		case "ap-on-phy":
			return "reserved";
		default:
			return "reread";
	}
}

// ─── The backend ─────────────────────────────────────────────────────────────

/** A read of a radio under this design. */
export interface R7State extends RadioState {
	readonly accessPointPaths: readonly string[];
	readonly versionId: bigint;
	readonly applied: AppliedSettings;
	readonly marker: Marker | null;
}

/** `Version`, `Busy` and `Results` from one `GetAll`. */
export interface R7Observation extends Observation {
	readonly version: number | null;
	readonly busy: boolean;
	readonly results: readonly ResultEntry[];
}

/** How this design finds a request's entry. */
export interface R7Correlation {
	readonly baseVersionId: bigint;
	readonly activeConnection: string;
}

export interface R7BackendDeps {
	/** One bus connection, used for nothing else. */
	readonly transport: DbusTransport;
	/** This backend instance's id: 8–32 lower-case hex, new per start. */
	readonly instance: string;
	/** CLOCK_BOOTTIME ms, the lower end of its reading; undefined if unreadable. */
	readonly boottimeMs: () => number | undefined;
	/** The sysfs ifindex of an interface name, or null. */
	readonly readIfindex: (ifname: string) => number | null;
	/** A process's start time (`/proc/<pid>/stat` field 22), or null. */
	readonly readProcessStart: (pid: number) => string | null;
}

export interface R7Backend extends BssidLockBackend<R7State, R7Observation> {
	readonly instance: string;
	/**
	 * Read which daemon owns NetworkManager's name: the unique name and its
	 * process. A change drops every binding. Null when absent or unreadable.
	 */
	bindOwner(): Promise<string | null>;
}

/** `/proc/uptime` is CLOCK_BOOTTIME in 10 ms steps; this is the lower end. */
export function readBoottimeMs(): number | undefined {
	try {
		const s = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		return Number.isFinite(s) ? Math.round(s * 100) * 10 : undefined;
	} catch {
		return undefined;
	}
}

export function readProcessStart(pid: number): string | null {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const start = fields[19];
		return start !== undefined && /^\d+$/.test(start) ? start : null;
	} catch {
		return null;
	}
}

/** The unique bus name inside a daemon token (`<name>@<pid>:<start>`). */
function busOf(daemon: string): string {
	return daemon.slice(0, daemon.indexOf("@"));
}

export function readSysfsIfindex(ifname: string): number | null {
	if (!/^[A-Za-z0-9_.-]{1,15}$/.test(ifname)) return null;
	try {
		const n = Number(readFileSync(`/sys/class/net/${ifname}/ifindex`, "utf8"));
		return Number.isSafeInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

function propValue(reply: MethodReply): DbusValue | undefined {
	const v = reply.body[0];
	return v !== undefined && isVariantValue(v) ? v.value : v;
}

export function createR7Backend(deps: R7BackendDeps): R7Backend {
	if (!INSTANCE_RE.test(deps.instance)) throw new Error("bad instance id");
	const { transport, instance } = deps;
	/** The daemon token `<unique name>@<pid>:<start>`, or null. */
	let owner: string | null = null;
	/** The (connection epoch, unique name) the token was checked under. */
	let checkedUnder = "";
	let epoch = 0;
	let seq = 0;
	let markerSeq = 0;
	/** (owner, ifname, ifindex) → device path. */
	const bindings = new Map<string, string>();
	/** devicePath → boottime of the last scan request. */
	const lastScan = new Map<string, number>();

	const bump = () => {
		epoch += 1;
	};
	transport.on("disconnected", bump);
	transport.on("reconnected", bump);
	transport.on("connected", bump);

	/** The one place a call leaves; numbered in send order. */
	function call(
		which: Member,
		destination: string,
		path: string,
		signature: string,
		args: DbusValue[],
		timeoutMs = READ_TIMEOUT_MS,
	): {
		seq: number;
		epoch: number;
		sentAtMs: number | undefined;
		reply: Promise<MethodReply>;
	} {
		const { iface, member } = MEMBERS[which];
		seq += 1;
		const stamp = { seq, epoch, sentAtMs: deps.boottimeMs() };
		const reply = transport.callMethod({
			destination,
			path,
			interface: iface,
			member,
			signature,
			args,
			timeoutMs,
		});
		return { ...stamp, reply };
	}

	async function get(dest: string, path: string, iface: string, prop: string) {
		return propValue(await call("get", dest, path, "ss", [iface, prop]).reply);
	}
	async function getAll(dest: string, path: string, iface: string) {
		return dict((await call("getAll", dest, path, "s", [iface]).reply).body[0]);
	}

	function setOwner(next: string | null): void {
		if (next === owner) return;
		owner = next;
		bindings.clear();
		lastScan.clear();
	}

	async function bindOwner(): Promise<string | null> {
		const startEpoch = epoch;
		let name: string | null;
		try {
			const r = await call("nameOwner", BUS, "/org/freedesktop/DBus", "s", [
				NM_SERVICE,
			]).reply;
			const v = r.body[0];
			name = typeof v === "string" && /^:[\d.]+$/.test(v) ? v : null;
		} catch (e) {
			const parts = dbusErrorParts(e);
			if (parts?.name !== "org.freedesktop.DBus.Error.NameHasNoOwner") throw e;
			name = null;
		}
		if (name === null) {
			setOwner(null);
			return null;
		}
		const under = `${startEpoch}\n${name}`;
		if (owner !== null && under === checkedUnder && busOf(owner) === name)
			return owner;
		const r = await call("processId", BUS, "/org/freedesktop/DBus", "s", [name])
			.reply;
		const pid = r.body[0];
		const start = typeof pid === "number" ? deps.readProcessStart(pid) : null;
		if (start === null || epoch !== startEpoch) {
			// Unreadable, or the connection changed meanwhile: fail closed.
			checkedUnder = "";
			setOwner(null);
			return null;
		}
		checkedUnder = under;
		setOwner(`${name}@${pid}:${start}`);
		return owner;
	}

	async function findDevice(
		at: string,
		ifname: string,
	): Promise<string | null> {
		const r = await call("devices", at, NM_PATH, "", []).reply;
		const paths = Array.isArray(r.body[0]) ? (r.body[0] as DbusValue[]) : [];
		for (const p of paths) {
			if (typeof p !== "string") continue;
			if ((await get(at, p, NM_DEVICE, "Interface")) === ifname) return p;
		}
		return null;
	}

	async function read(
		identity: RadioIdentity,
		opts: { expectAp?: string } = {},
	): Promise<ReadResult<R7State>> {
		const fail = (reason: ReadFailure, detail?: string): ReadResult<R7State> =>
			detail === undefined
				? { ok: false, reason }
				: { ok: false, reason, detail };
		const permMac = normalizeBssid(identity.permMac);
		if (permMac === null) return fail("identity-mismatch", "permanent MAC");
		try {
			const daemon = await bindOwner();
			if (daemon === null) return fail("nm-absent");
			const at = busOf(daemon);
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return fail("ifindex-changed");
			const key = `${daemon}\n${identity.ifname}\n${identity.ifindex}`;
			let path = bindings.get(key) ?? null;
			if (path === null) {
				path = await findDevice(at, identity.ifname);
				if (path === null) return fail("no-device");
				bindings.set(key, path);
			}
			const dev = await getAll(at, path, NM_DEVICE);
			if (dev.get("Interface") !== identity.ifname) {
				bindings.delete(key);
				return fail("identity-mismatch", "interface");
			}
			if (dev.get("DeviceType") !== NM_DEVICE_TYPE_WIFI)
				return fail("not-wifi");
			const wifi = await getAll(at, path, NM_WIRELESS);
			if (normalizeBssid(asString(wifi.get("PermHwAddress"))) !== permMac) {
				bindings.delete(key);
				return fail("identity-mismatch", "permanent MAC");
			}
			if (dev.get("State") !== NM_STATE_ACTIVATED) return fail("not-activated");
			const activeConnection = asString(dev.get("ActiveConnection"));
			if (activeConnection === null || activeConnection === "/")
				return fail("not-activated");
			const apPath = asString(wifi.get("ActiveAccessPoint"));
			const apBssid =
				apPath === null || apPath === "/"
					? null
					: normalizeBssid(
							asString(await get(at, apPath, NM_ACCESS_POINT, "HwAddress")),
						);
			const appliedReply = await call("applied", at, path, "u", [0]).reply;
			const applied = parseSettings(appliedReply.body[0]);
			const versionId = asBigint(appliedReply.body[1]);
			if (applied === null || versionId === null || versionId === 0n)
				return fail("state-unreadable");
			// The sandwich: the same activation and radio after the applied read.
			const after = await getAll(at, path, NM_DEVICE);
			if (
				after.get("ActiveConnection") !== activeConnection ||
				after.get("State") !== NM_STATE_ACTIVATED
			)
				return fail("activation-changed");
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return fail("ifindex-changed");
			if (owner !== daemon) return fail("nm-absent", "owner changed");
			// The radio is where the caller chose; the expectation sent with the
			// request fences what happens after this read.
			if (
				opts.expectAp !== undefined &&
				normalizeBssid(opts.expectAp) !== apBssid
			)
				return fail("expect-mismatch");
			const lock = appliedLock(applied);
			const marker = parseMarker(appliedUserData(applied).get(MARKER_KEY));
			const paths = wifi.get("AccessPoints");
			return {
				ok: true,
				read: {
					identity,
					daemon,
					device: path,
					activation: activeConnection,
					apBssid,
					lock,
					ownership: ownershipOf(lock, marker, instance),
					readAtMs: deps.boottimeMs() ?? 0,
					accessPointPaths: Array.isArray(paths)
						? paths.filter((p): p is string => typeof p === "string")
						: [],
					versionId,
					applied,
					marker,
				},
			};
		} catch (e) {
			const parts = dbusErrorParts(e);
			if (parts && GONE_BUS_ERRORS.has(parts.name))
				return fail("nm-absent", parts.name);
			return fail("bus-error", parts?.name ?? String(e));
		}
	}

	async function probe(r: R7State): Promise<Probe> {
		if (r.daemon !== owner) return "unsupported";
		try {
			const v = await get(
				busOf(r.daemon),
				r.device,
				BSSID_LOCK_INTERFACE,
				"Version",
			);
			if (v === 1) return "patched";
			if (v === 0) return "supplicant-unpatched";
			return "unsupported";
		} catch {
			return "unsupported";
		}
	}

	async function accessPoints(r: R7State): Promise<AccessPointRead[] | null> {
		if (r.daemon !== owner) return null;
		try {
			const out: AccessPointRead[] = [];
			for (const path of r.accessPointPaths) {
				const ap = await getAll(busOf(r.daemon), path, NM_ACCESS_POINT);
				const bssid = normalizeBssid(asString(ap.get("HwAddress")));
				const ssid = ap.get("Ssid");
				if (bssid === null || !(ssid instanceof Uint8Array)) continue;
				const num = (k: string) => {
					const v = ap.get(k);
					return typeof v === "number" ? v : -1;
				};
				out.push({
					path,
					bssid,
					ssid,
					strength: num("Strength"),
					frequency: num("Frequency"),
					lastSeen: num("LastSeen"),
					flags: num("Flags"),
					wpaFlags: num("WpaFlags"),
					rsnFlags: num("RsnFlags"),
				});
			}
			return owner === r.daemon ? out : null;
		} catch {
			return null;
		}
	}

	async function requestScan(
		r: R7State,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused"> {
		if (r.daemon !== owner || ssid.length === 0 || ssid.length > 32)
			return "refused";
		const now = deps.boottimeMs();
		if (now === undefined) return "refused";
		const last = lastScan.get(r.device);
		if (last !== undefined && now - last < SCAN_SPACING_MS) return "spacing";
		lastScan.set(r.device, now);
		try {
			await call("scan", busOf(r.daemon), r.device, "a{sv}", [
				[["ssids", variant("aay", [ssid])]],
			]).reply;
			return "requested";
		} catch {
			return "refused";
		}
	}

	async function observe(
		r: Pick<R7State, "daemon" | "device">,
	): Promise<R7Observation | null> {
		if (r.daemon !== owner) return null;
		const sent = call("getAll", busOf(r.daemon), r.device, "s", [
			BSSID_LOCK_INTERFACE,
		]);
		try {
			const all = dict((await sent.reply).body[0]);
			const version = all.get("Version");
			const busy = all.get("Busy");
			if (typeof busy !== "boolean") return null;
			return {
				daemon: r.daemon,
				device: r.device,
				quiet: !busy,
				stamp: {
					seq: sent.seq,
					epoch: sent.epoch,
					sentAtMs: sent.sentAtMs ?? Number.NEGATIVE_INFINITY,
				},
				version: typeof version === "number" ? version : null,
				busy,
				results: parseResults(all.get("Results")),
			};
		} catch {
			return null;
		}
	}

	function submit(r: R7State, wire: WireRequest): Submitted | null {
		if (r.daemon !== owner) return null;
		// Never version id 0 (it skips the compare-and-swap) and never an empty
		// connection (it falls back to the stored profile).
		if (r.versionId === 0n || r.applied.length === 0) return null;
		let settings: AppliedSettings;
		try {
			settings = buildReapplySettings(r.applied, {
				target: wire.target,
				marker: `v1:${instance}:${markerSeq + 1}`,
				expect: wire.expect,
				notAfterMs: wire.notAfterMs,
			});
		} catch {
			return null;
		}
		markerSeq += 1;
		const sent = call(
			"reapply",
			busOf(r.daemon),
			r.device,
			"a{sa{sv}}tu",
			[settings as unknown as DbusValue, r.versionId, REAPPLY_FLAGS],
			REAPPLY_TIMEOUT_MS,
		);
		const correlation: R7Correlation = {
			baseVersionId: r.versionId,
			activeConnection: r.activation,
		};
		return {
			stamp: {
				seq: sent.seq,
				epoch: sent.epoch,
				sentAtMs: sent.sentAtMs ?? wire.notAfterMs,
			},
			correlation,
			reply: sent.reply.then(
				(): ReplyOutcome => ({ kind: "success" }),
				(e: unknown) => classifyReplyError(e),
			),
		};
	}

	function match(
		obs: R7Observation,
		req: PendingRequest,
	): MatchedOutcome | "mismatch" | null {
		const c = req.correlation as R7Correlation;
		const entry = obs.results.find(
			(e) =>
				e.baseVersionId === c.baseVersionId &&
				e.activeConnection === c.activeConnection,
		);
		if (!entry) return null;
		if (entry.kind !== req.kind) return "mismatch";
		if (req.target !== null && entry.target !== req.target) return "mismatch";
		return {
			verdict: entryVerdict(req.kind, entry),
			detail: { ...entry },
		};
	}

	return {
		instance,
		daemon: () => owner,
		bindOwner,
		read,
		probe,
		accessPoints,
		requestScan,
		observe,
		submit,
		match,
		dispose() {
			transport.off("disconnected", bump);
			transport.off("reconnected", bump);
			transport.off("connected", bump);
		},
	};
}
