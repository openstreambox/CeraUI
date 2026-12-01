/**
 * The roaming coordinator's one actuator: NetworkManager's BSSID lock on a
 * live Wi-Fi station, through the downstream `Reapply` patch.
 *
 * Nothing in CeraUI loads this file yet. The `steer` level wires it in; until
 * then it is inert, and on a stock NetworkManager it stays inert: the
 * `Version` probe fails there and no request is ever built for such a radio.
 *
 * What it may do, and nothing else (the guard test holds this list):
 * - `GetNameOwner` on the bus, to bind NetworkManager's unique name. Every
 *   other call goes to that unique name, so a call meant for a daemon that
 *   has since restarted fails at the bus instead of reaching the new one. A
 *   name change drops every version id this module holds.
 * - `GetDevices` and property reads (`Get`, `GetAll`) of devices, access
 *   points and the lock interface.
 * - `GetAppliedConnection(0)`: the applied settings, without secrets, and
 *   their version id.
 * - `RequestScan` with one SSID, at most once per 8 s per radio.
 * - `Reapply`, in one wire format only: the settings just read with
 *   `802-11-wireless.bssid` set, moved or cleared; the marker
 *   `v1:<instance>:<seq>` in `user.data`; the two keys
 *   `org.openstreambox.expect-bssid` (the BSSID the radio was read on) and
 *   `org.openstreambox.not-after` (CLOCK_BOOTTIME ms, send time + 1 s); the
 *   version id read with them (never 0); flags `PRESERVE_EXTERNAL_IP |
 *   EXPECT_BSSID`. Every request changes the BSSID: a lock from free, a
 *   move, or a clear of a locked radio that is `COMPLETED`.
 *
 * Device binding: the sysfs ifindex of the admitted radio is read before and
 * after NetworkManager's reads and must be the admitted one both times; the
 * device's `Interface` is the name, its `PermHwAddress` the radio's identity,
 * its active connection the same before and after the applied connection is
 * read.
 *
 * Settlement (one predicate). A request is settled by
 * - a received refusal: nothing changed;
 * - a received success, then the request's entry in `Results` (same unique
 *   name, device, active connection and base version id). An entry is taken
 *   as this request's only after its success reply was received: without it,
 *   an entry from the same version may be another writer's;
 * - ordered proof: `Busy` read false on the same bus connection, sent after
 *   the request. The bus keeps one connection's messages in order, so the
 *   daemon had the request before that read, and `Busy` false means it was
 *   refused or its entry is out. No entry is consumed this way unless the
 *   success reply was received; otherwise the radio is re-read. After a
 *   reconnect the order is gone, so the same proof needs a read sent at least
 *   1 s past the request's `not-after`: a request the daemon had not received
 *   by then is refused `expired` with nothing changed;
 * - NetworkManager's unique name or the device's activation changing.
 * A request that none of these settles within 14 s is reported stuck and
 * stays pending; the lock's truth is the applied connection, read again.
 */

import { readFileSync } from "node:fs";

import type {
	DbusTransport,
	DbusValue,
	DbusVariant,
	MethodReply,
} from "@ceralive/modem-control/transport";
import { variant } from "@ceralive/modem-control/transport";

// ─── The contract ────────────────────────────────────────────────────────────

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

/** `not-after` is the send time plus this, the window a send decision holds for. */
export const NOT_AFTER_MS = 1_000;
/** Past `not-after`, a read on any connection orders after the request. */
export const FENCE_MARGIN_MS = 1_000;
/** The patch's 9 s operation bound plus 5 s: past this an unsettled request is reported stuck. */
export const SETTLE_BOUND_MS = 14_000;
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
	devices: { iface: NM_SERVICE, member: "GetDevices" },
	get: { iface: PROPERTIES, member: "Get" },
	getAll: { iface: PROPERTIES, member: "GetAll" },
	applied: { iface: NM_DEVICE, member: "GetAppliedConnection" },
	reapply: { iface: NM_DEVICE, member: "Reapply" },
	scan: { iface: NM_WIRELESS, member: "RequestScan" },
} as const;
type Member = keyof typeof MEMBERS;

// ─── Values ──────────────────────────────────────────────────────────────────

const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const INSTANCE_RE = /^[0-9a-f]{8,32}$/;
const MARKER_RE = /^v1:([0-9a-f]{8,32}):(\d{1,15})$/;

/** Upper-case, colon-separated, or null when not a MAC. */
export function normalizeBssid(text: string | null | undefined): string | null {
	if (typeof text !== "string") return null;
	const up = text.trim().toUpperCase();
	return MAC_RE.test(up) ? up : null;
}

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

export type Ownership = "free" | "own" | "foreign" | "operator";

/**
 * Read from the applied connection: no BSSID is free whatever the
 * marker says (a lock cleared on link loss leaves the marker); a BSSID with this instance's marker is ours, with another
 * instance's marker foreign, and without a marker an operator's.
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

// ─── Reads ───────────────────────────────────────────────────────────────────

/** The admitted radio: its name, sysfs ifindex and permanent MAC. */
export interface RadioIdentity {
	readonly ifname: string;
	readonly ifindex: number;
	readonly permMac: string;
}

/** One read of a radio, at one unique name, before a request. */
export interface RadioRead {
	readonly identity: RadioIdentity;
	readonly owner: string;
	readonly devicePath: string;
	readonly activeConnection: string;
	/** The access point NetworkManager has the radio on, or null. */
	readonly apBssid: string | null;
	readonly accessPointPaths: readonly string[];
	readonly versionId: bigint;
	readonly applied: AppliedSettings;
	readonly lock: string | null;
	readonly marker: Marker | null;
	readonly ownership: Ownership;
	readonly readAtMs: number;
}

export type ReadFailure =
	| "nm-absent"
	| "ifindex-changed"
	| "no-device"
	| "identity-mismatch"
	| "not-wifi"
	| "not-activated"
	| "activation-changed"
	| "applied-unreadable"
	| "expect-mismatch"
	| "bus-error";

export type ReadResult =
	| { readonly ok: true; readonly read: RadioRead }
	| {
			readonly ok: false;
			readonly reason: ReadFailure;
			readonly detail?: string;
	  };

export interface AccessPointRead {
	readonly path: string;
	readonly bssid: string;
	readonly ssid: Uint8Array;
	readonly strength: number;
	readonly frequency: number;
	/** CLOCK_BOOTTIME seconds; -1 never seen. */
	readonly lastSeen: number;
	readonly flags: number;
	readonly wpaFlags: number;
	readonly rsnFlags: number;
}

export type Probe = "patched" | "supplicant-unpatched" | "unsupported";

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

/** `Version`, `Busy` and `Results` from one `GetAll`, stamped with its send. */
export interface LockSnapshot {
	readonly owner: string;
	readonly devicePath: string;
	readonly version: number | null;
	readonly busy: boolean;
	readonly results: readonly ResultEntry[];
	readonly epoch: number;
	readonly seq: number;
	readonly sentAtMs: number;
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
			const v = pair[1];
			out.set(
				pair[0],
				isVariantValue(v as DbusValue)
					? (v as DbusVariant).value
					: (v as DbusValue),
			);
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

// ─── Requests, refusals and entries ─────────────────────────────────────────

export type ActuatorRequest =
	/** Lock the radio where it is (the target is the expectation). */
	| { readonly kind: "lock" }
	/** Move the radio to `target` and lock it there. */
	| { readonly kind: "move"; readonly target: string }
	/**
	 * Clear a lock. `completed` is the supplicant feed's word that the radio
	 * is `COMPLETED` on the BSS it was read on; a clear goes only then.
	 */
	| { readonly kind: "clear"; readonly completed: boolean };

export type SendRefusal =
	| "owner-changed"
	| "unsettled"
	| "guarded"
	| "operator-lock"
	| "foreign-lock"
	| "not-locked"
	| "no-access-point"
	| "not-completed"
	| "no-change"
	| "bad-target"
	| "bad-version"
	| "empty-connection"
	| "clock-unreadable";

/** What a refusal asks of the caller. */
export type RefusalClass =
	| "hold-target"
	| "retry"
	| "reserved"
	| "reread"
	| "bug"
	| "nm-gone";

export interface Refusal {
	readonly class: RefusalClass;
	/** The patch's reason, the stock error's last name part, or the bus error. */
	readonly reason: string;
	readonly error: string;
}

export type ReplyOutcome =
	| { readonly kind: "success" }
	| { readonly kind: "refused"; readonly refusal: Refusal }
	| { readonly kind: "lost"; readonly detail: string };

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

/** What an entry means for the caller. */
export type EntryVerdict =
	| "done"
	| "not-moved"
	| "target-failed"
	| "reserved"
	| "reread";

const EXPECTED_OUTCOME = { move: "moved", lock: "locked", clear: "cleared" };

export function entryVerdict(
	kind: ActuatorRequest["kind"],
	entry: ResultEntry,
): EntryVerdict {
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

/** A request on the wire. */
export interface PendingRequest {
	readonly kind: ActuatorRequest["kind"];
	readonly owner: string;
	readonly devicePath: string;
	readonly activeConnection: string;
	readonly baseVersionId: bigint;
	readonly target: string | null;
	readonly expect: string;
	readonly marker: string;
	readonly notAfterMs: number;
	readonly sentAtMs: number;
	readonly epoch: number;
	readonly seq: number;
	/** Resolves when the reply is in; never rejects. */
	readonly reply: Promise<ReplyOutcome>;
	/** The reply, or null while it is awaited. */
	replyOutcome(): ReplyOutcome | null;
}

export type SendResult =
	| { readonly ok: true; readonly pending: PendingRequest }
	| { readonly ok: false; readonly reason: SendRefusal };

export type Settlement =
	| { readonly state: "pending"; readonly stuck: boolean }
	| { readonly state: "refused"; readonly refusal: Refusal }
	| {
			readonly state: "entry";
			readonly entry: ResultEntry;
			readonly verdict: EntryVerdict;
	  }
	| {
			readonly state: "unknown";
			readonly why: "reply-lost" | "entry-missing" | "entry-mismatch";
	  }
	| {
			readonly state: "ended";
			readonly why: "nm-restarted" | "activation-changed";
	  };

/** What settles a request, besides its reply. */
export interface SettlementEvidence {
	/** The unique name NetworkManager has now, as last read. */
	readonly owner: string | null;
	/** A lock snapshot of the request's device, if one was read. */
	readonly snapshot?: LockSnapshot;
	/** The device's active connection, if read at the request's unique name. */
	readonly activeConnection?: string;
	readonly nowMs: number;
}

/** The settlement predicate (see the file comment); pure. */
export function settlementOf(
	req: PendingRequest,
	ev: SettlementEvidence,
): Settlement {
	const reply = req.replyOutcome();
	if (reply?.kind === "refused")
		return { state: "refused", refusal: reply.refusal };
	if (ev.owner !== req.owner) return { state: "ended", why: "nm-restarted" };
	const snap = ev.snapshot;
	if (snap && snap.owner === req.owner && snap.devicePath === req.devicePath) {
		const after = snap.seq > req.seq;
		if (reply?.kind === "success" && after) {
			const entry = snap.results.find(
				(e) =>
					e.baseVersionId === req.baseVersionId &&
					e.activeConnection === req.activeConnection,
			);
			if (entry) {
				if (entry.kind !== req.kind)
					return { state: "unknown", why: "entry-mismatch" };
				if (req.target !== null && entry.target !== req.target)
					return { state: "unknown", why: "entry-mismatch" };
				return {
					state: "entry",
					entry,
					verdict: entryVerdict(req.kind, entry),
				};
			}
		}
		const ordered = after && snap.epoch === req.epoch;
		const fenced = snap.sentAtMs >= req.notAfterMs + FENCE_MARGIN_MS;
		if (!snap.busy && (ordered || (after && fenced)))
			return {
				state: "unknown",
				why: reply?.kind === "success" ? "entry-missing" : "reply-lost",
			};
	}
	if (
		ev.activeConnection !== undefined &&
		ev.activeConnection !== req.activeConnection
	)
		return { state: "ended", why: "activation-changed" };
	return { state: "pending", stuck: ev.nowMs - req.sentAtMs > SETTLE_BOUND_MS };
}

/**
 * The settings of one request: the applied ones, with the BSSID changed,
 * the marker and the patch's two keys in `user.data`. Throws on a
 * request the wire format does not allow; `send` refuses those first.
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

// ─── The actuator ────────────────────────────────────────────────────────────

export interface NmActuatorDeps {
	/** One bus connection, used for nothing else. */
	readonly transport: DbusTransport;
	/** This backend instance's id: 8–32 lower-case hex, new per start. */
	readonly instance: string;
	/** CLOCK_BOOTTIME ms, the lower end of its reading; undefined if unreadable. */
	readonly boottimeMs: () => number | undefined;
	/** The sysfs ifindex of an interface name, or null. */
	readonly readIfindex: (ifname: string) => number | null;
}

export interface NmActuator {
	readonly instance: string;
	/** NetworkManager's unique name, as last read; null if absent or unread. */
	owner(): string | null;
	/** Read NetworkManager's unique name; a change drops every binding. */
	bindOwner(): Promise<string | null>;
	/** The patch's `Version` on the radio's device. */
	probe(read: RadioRead): Promise<Probe>;
	/** The radio, its device, activation, access point and applied lock. */
	read(
		identity: RadioIdentity,
		opts?: { expectAp?: string },
	): Promise<ReadResult>;
	accessPoints(read: RadioRead): Promise<AccessPointRead[] | null>;
	requestScan(
		read: RadioRead,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused">;
	/** `Version`, `Busy` and `Results` in one read, ordered after earlier sends. */
	lockState(
		read: Pick<RadioRead, "owner" | "devicePath">,
	): Promise<LockSnapshot | null>;
	/**
	 * Build and send one request, synchronously. `guard` runs last,
	 * just before the send, with no await in between.
	 */
	send(
		read: RadioRead,
		request: ActuatorRequest,
		guard?: () => boolean,
	): SendResult;
	/** Evaluate the predicate; a settled request releases its radio. */
	settle(
		req: PendingRequest,
		evidence?: { snapshot?: LockSnapshot; activeConnection?: string },
	): Settlement;
	/** This instance's unsettled request on a device, if any. */
	unsettled(devicePath: string): PendingRequest | null;
	dispose(): void;
}

/** `/proc/uptime` is CLOCK_BOOTTIME in 10 ms steps; this is the lower end. */
export function readBoottimeMs(): number | undefined {
	try {
		const s = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		return Number.isFinite(s)
			? Math.floor(Math.round(s * 100) * 10)
			: undefined;
	} catch {
		return undefined;
	}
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

export function createNmActuator(deps: NmActuatorDeps): NmActuator {
	if (!INSTANCE_RE.test(deps.instance)) throw new Error("bad instance id");
	const { transport, instance } = deps;
	let owner: string | null = null;
	let epoch = 0;
	let seq = 0;
	let markerSeq = 0;
	/** (owner, ifname, ifindex) → device path. */
	const bindings = new Map<string, string>();
	/** devicePath → this instance's unsettled request (the local barrier). */
	const inflight = new Map<string, PendingRequest>();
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
		inflight.clear();
		lastScan.clear();
	}

	async function bindOwner(): Promise<string | null> {
		try {
			const r = await call("nameOwner", BUS, "/org/freedesktop/DBus", "s", [
				NM_SERVICE,
			]).reply;
			const name = r.body[0];
			setOwner(typeof name === "string" && name.startsWith(":") ? name : null);
		} catch (e) {
			const parts = dbusErrorParts(e);
			if (parts?.name === "org.freedesktop.DBus.Error.NameHasNoOwner")
				setOwner(null);
			else throw e;
		}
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
	): Promise<ReadResult> {
		const fail = (reason: ReadFailure, detail?: string): ReadResult =>
			detail === undefined
				? { ok: false, reason }
				: { ok: false, reason, detail };
		const permMac = normalizeBssid(identity.permMac);
		if (permMac === null) return fail("identity-mismatch", "permanent MAC");
		try {
			const at = await bindOwner();
			if (at === null) return fail("nm-absent");
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return fail("ifindex-changed");
			const key = `${at}\n${identity.ifname}\n${identity.ifindex}`;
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
				return fail("applied-unreadable");
			// The sandwich: the same activation and radio after the applied read.
			const after = await getAll(at, path, NM_DEVICE);
			if (
				after.get("ActiveConnection") !== activeConnection ||
				after.get("State") !== NM_STATE_ACTIVATED
			)
				return fail("activation-changed");
			if (deps.readIfindex(identity.ifname) !== identity.ifindex)
				return fail("ifindex-changed");
			if (owner !== at) return fail("nm-absent", "owner changed");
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
					owner: at,
					devicePath: path,
					activeConnection,
					apBssid,
					accessPointPaths: Array.isArray(paths)
						? paths.filter((p): p is string => typeof p === "string")
						: [],
					versionId,
					applied,
					lock,
					marker,
					ownership: ownershipOf(lock, marker, instance),
					readAtMs: deps.boottimeMs() ?? 0,
				},
			};
		} catch (e) {
			const parts = dbusErrorParts(e);
			if (parts && GONE_BUS_ERRORS.has(parts.name))
				return fail("nm-absent", parts.name);
			return fail("bus-error", parts?.name ?? String(e));
		}
	}

	async function probe(r: RadioRead): Promise<Probe> {
		if (r.owner !== owner) return "unsupported";
		try {
			const v = await get(
				r.owner,
				r.devicePath,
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

	async function accessPoints(r: RadioRead): Promise<AccessPointRead[] | null> {
		if (r.owner !== owner) return null;
		try {
			const out: AccessPointRead[] = [];
			for (const path of r.accessPointPaths) {
				const ap = await getAll(r.owner, path, NM_ACCESS_POINT);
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
			return owner === r.owner ? out : null;
		} catch {
			return null;
		}
	}

	async function requestScan(
		r: RadioRead,
		ssid: Uint8Array,
	): Promise<"requested" | "spacing" | "refused"> {
		if (r.owner !== owner || ssid.length === 0 || ssid.length > 32)
			return "refused";
		const now = deps.boottimeMs();
		if (now === undefined) return "refused";
		const last = lastScan.get(r.devicePath);
		if (last !== undefined && now - last < SCAN_SPACING_MS) return "spacing";
		lastScan.set(r.devicePath, now);
		try {
			await call("scan", r.owner, r.devicePath, "a{sv}", [
				[["ssids", variant("aay", [ssid])]],
			]).reply;
			return "requested";
		} catch {
			return "refused";
		}
	}

	async function lockState(
		r: Pick<RadioRead, "owner" | "devicePath">,
	): Promise<LockSnapshot | null> {
		if (r.owner !== owner) return null;
		const sent = call("getAll", r.owner, r.devicePath, "s", [
			BSSID_LOCK_INTERFACE,
		]);
		try {
			const all = dict((await sent.reply).body[0]);
			const version = all.get("Version");
			const busy = all.get("Busy");
			if (typeof busy !== "boolean") return null;
			return {
				owner: r.owner,
				devicePath: r.devicePath,
				version: typeof version === "number" ? version : null,
				busy,
				results: parseResults(all.get("Results")),
				epoch: sent.epoch,
				seq: sent.seq,
				sentAtMs: sent.sentAtMs ?? Number.NEGATIVE_INFINITY,
			};
		} catch {
			return null;
		}
	}

	function send(
		r: RadioRead,
		request: ActuatorRequest,
		guard?: () => boolean,
	): SendResult {
		const no = (reason: SendRefusal): SendResult => ({ ok: false, reason });
		if (r.owner !== owner) return no("owner-changed");
		if (inflight.has(r.devicePath)) return no("unsettled");
		if (r.versionId === 0n) return no("bad-version");
		if (r.applied.length === 0) return no("empty-connection");
		if (r.ownership === "operator") return no("operator-lock");
		if (r.apBssid === null) return no("no-access-point");
		let target: string | null;
		if (request.kind === "clear") {
			if (r.lock === null) return no("not-locked");
			if (!request.completed) return no("not-completed");
			target = null;
		} else {
			if (r.ownership === "foreign") return no("foreign-lock");
			target =
				request.kind === "lock" ? r.apBssid : normalizeBssid(request.target);
			if (target === null) return no("bad-target");
			if (request.kind === "move" && target === r.apBssid)
				return no("bad-target");
			if (target === r.lock) return no("no-change");
		}
		const now = deps.boottimeMs();
		if (now === undefined) return no("clock-unreadable");
		const marker = `v1:${instance}:${markerSeq + 1}`;
		const notAfterMs = now + NOT_AFTER_MS;
		const expect = r.apBssid;
		const settings = buildReapplySettings(r.applied, {
			target,
			marker,
			expect,
			notAfterMs,
		});
		// The caller's last checks, in this synchronous step, then the send.
		if (guard && !guard()) return no("guarded");
		markerSeq += 1;
		const sent = call(
			"reapply",
			r.owner,
			r.devicePath,
			"a{sa{sv}}tu",
			[settings as unknown as DbusValue, r.versionId, REAPPLY_FLAGS],
			REAPPLY_TIMEOUT_MS,
		);
		let outcome: ReplyOutcome | null = null;
		const reply = sent.reply
			.then(
				(): ReplyOutcome => ({ kind: "success" }),
				(e: unknown) => classifyReplyError(e),
			)
			.then((o) => {
				outcome = o;
				return o;
			});
		const pending: PendingRequest = {
			kind: request.kind,
			owner: r.owner,
			devicePath: r.devicePath,
			activeConnection: r.activeConnection,
			baseVersionId: r.versionId,
			target,
			expect,
			marker,
			notAfterMs,
			sentAtMs: now,
			epoch: sent.epoch,
			seq: sent.seq,
			reply,
			replyOutcome: () => outcome,
		};
		inflight.set(r.devicePath, pending);
		return { ok: true, pending };
	}

	function settle(
		req: PendingRequest,
		evidence: { snapshot?: LockSnapshot; activeConnection?: string } = {},
	): Settlement {
		const s = settlementOf(req, {
			...evidence,
			owner,
			nowMs: deps.boottimeMs() ?? req.sentAtMs,
		});
		if (s.state !== "pending" && inflight.get(req.devicePath) === req)
			inflight.delete(req.devicePath);
		return s;
	}

	return {
		instance,
		owner: () => owner,
		bindOwner,
		probe,
		read,
		accessPoints,
		requestScan,
		lockState,
		send,
		settle,
		unsettled: (devicePath) => inflight.get(devicePath) ?? null,
		dispose() {
			transport.off("disconnected", bump);
			transport.off("reconnected", bump);
			transport.off("connected", bump);
			inflight.clear();
		},
	};
}
