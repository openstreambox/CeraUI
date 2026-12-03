/**
 * The roaming actuator's rules, kept apart from the calls that carry them out
 * (`nm-actuator.ts`). Everything here is pure: it reads values the actuator
 * already has and talks to nothing.
 *
 * The daemons this works against:
 * - NetworkManager with one change: `Reapply` may change
 *   `802-11-wireless.bssid` on a live, `ACTIVATED` infrastructure station.
 *   NetworkManager writes the new value to the Wi-Fi client's network in the
 *   reapply's own step and, once the client has taken it, asks the client to
 *   roam there. Every other part of `Reapply` is stock: the compare-and-swap
 *   on the version id, the version bump on any change, the refusals.
 * - The Wi-Fi client with small fixes: a write of a network's `bssid` voids
 *   the queued roams and selection work the new value excludes.
 * - Neither daemon reports an outcome. Every outcome here comes from live
 *   reads: the applied connection and its version id, the client's `State`
 *   and the network's `bssid`, and the kernel's station table.
 *
 * Ownership comes from commit provenance. NetworkManager issues every version
 * id, for activations and bumps alike, from one process-wide counter. Before
 * each BSSID write the actuator ticks a connection nobody else writes (the
 * counter connection) and reads its version id P. The write's commit is
 * proven when the station's next read shows V = P + 1, or every id between
 * them is held by another active connection. Anything else is ambiguous, and
 * an ambiguous lock is treated as another writer's.
 */

import type { DbusValue, DbusVariant } from "@ceralive/modem-control/transport";

// ─── Wire values ─────────────────────────────────────────────────────────────

/** The coordinator's marker in `user.data`: `v1:<instance>:<seq>:<bssid|none>`. */
export const MARKER_KEY = "org.openstreambox.roaming";
/** The fence nonce, written only by a fence. */
export const FENCE_KEY = `${MARKER_KEY}.fence`;
/** The profile only the coordinator writes, whose version id is the counter. */
export const COUNTER_CONNECTION_ID = "ceralive-roaming-counter";

/** Keeps addresses and routes NetworkManager did not configure. */
export const REAPPLY_FLAG_PRESERVE_EXTERNAL_IP = 0x1;
/** The one flag word every reapply carries, the counter tick included. */
export const REAPPLY_FLAGS = REAPPLY_FLAG_PRESERVE_EXTERNAL_IP;
/**
 * The detection probe's deliberately wrong version id: far above anything the
 * counter reaches, so it never matches by chance.
 */
export const PROBE_VERSION_ID = 9_007_199_254_740_991n;

const MAC_RE = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;
const INSTANCE_RE = /^[0-9a-f]{8,32}$/;
const MARKER_RE = /^v1:([0-9a-f]{8,32}):(\d{1,15}):([0-9A-F:]{17}|none)$/;
const NONCE_RE = /^[0-9a-f]{16,64}$/;

/** A MAC or BSSID in upper case with colons, or null. */
export function normalizeBssid(text: string | null | undefined): string | null {
	if (typeof text !== "string") return null;
	const up = text.trim().toUpperCase();
	return MAC_RE.test(up) ? up : null;
}

export function isInstanceId(text: string): boolean {
	return INSTANCE_RE.test(text);
}

export function isNonce(text: string): boolean {
	return NONCE_RE.test(text);
}

export interface Marker {
	readonly instance: string;
	readonly seq: number;
	/** The BSSID that write set, null for a clear. */
	readonly bssid: string | null;
}

export function formatMarker(m: Marker): string {
	if (!INSTANCE_RE.test(m.instance)) throw new Error("bad instance id");
	if (!Number.isSafeInteger(m.seq) || m.seq < 1) throw new Error("bad seq");
	const bssid = m.bssid === null ? "none" : normalizeBssid(m.bssid);
	if (bssid === null) throw new Error("bad marker BSSID");
	return `v1:${m.instance}:${m.seq}:${bssid}`;
}

export function parseMarker(text: string | null | undefined): Marker | null {
	const m = typeof text === "string" ? MARKER_RE.exec(text) : null;
	if (!m) return null;
	const bssid = m[3] === "none" ? null : normalizeBssid(m[3]);
	if (m[3] !== "none" && bssid === null) return null;
	return { instance: m[1] as string, seq: Number(m[2]), bssid };
}

// ─── The applied connection ──────────────────────────────────────────────────

/** `a{sa{sv}}` as the bus decodes it. */
export type Settings = readonly (readonly [
	string,
	readonly (readonly [string, DbusVariant])[],
])[];

const v = (signature: string, value: DbusValue): DbusVariant => ({
	signature,
	value,
});

function isVariant(x: unknown): x is DbusVariant {
	return (
		typeof x === "object" &&
		x !== null &&
		!Array.isArray(x) &&
		!(x instanceof Uint8Array) &&
		typeof (x as DbusVariant).signature === "string" &&
		"value" in (x as object)
	);
}

/** Checks the decoded shape, so nothing below works on a guess. */
export function parseSettings(value: DbusValue | undefined): Settings | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	for (const setting of value) {
		if (!Array.isArray(setting) || setting.length !== 2) return null;
		const [name, props] = setting;
		if (typeof name !== "string" || !Array.isArray(props)) return null;
		for (const prop of props) {
			if (!Array.isArray(prop) || prop.length !== 2) return null;
			if (typeof prop[0] !== "string" || !isVariant(prop[1])) return null;
		}
	}
	return value as unknown as Settings;
}

function prop(s: Settings, setting: string, key: string) {
	return s.find(([n]) => n === setting)?.[1].find(([k]) => k === key)?.[1];
}

function bssidFromBytes(bytes: Uint8Array): string | null {
	if (bytes.length !== 6) return null;
	return [...bytes]
		.map((b) => b.toString(16).padStart(2, "0").toUpperCase())
		.join(":");
}

/** What an applied connection says about the network it is for. */
export interface WifiSettings {
	/** `802-11-wireless.ssid`, empty when unset. */
	readonly ssid: Uint8Array;
	readonly band: "a" | "bg" | null;
	readonly channel: number | null;
	/** `802-11-wireless-security.key-mgmt`, "" when unset. */
	readonly keyMgmt: string;
	/** Enterprise authentication, whose handshake needs a server. */
	readonly eap: boolean;
}

const EAP_KEY_MGMT: ReadonlySet<string> = new Set([
	"wpa-eap",
	"wpa-eap-suite-b-192",
	"ieee8021x",
]);

export function settingsWifi(s: Settings): WifiSettings {
	const ssid = prop(s, "802-11-wireless", "ssid")?.value;
	const band = prop(s, "802-11-wireless", "band")?.value;
	const channel = prop(s, "802-11-wireless", "channel")?.value;
	const mgmt = prop(s, "802-11-wireless-security", "key-mgmt")?.value;
	const keyMgmt = typeof mgmt === "string" ? mgmt : "";
	return {
		ssid: ssid instanceof Uint8Array ? ssid : new Uint8Array(),
		band: band === "a" || band === "bg" ? band : null,
		channel: typeof channel === "number" && channel > 0 ? channel : null,
		keyMgmt,
		eap:
			EAP_KEY_MGMT.has(keyMgmt) || s.some(([setting]) => setting === "802-1x"),
	};
}

function bssidToBytes(bssid: string): Uint8Array {
	return new Uint8Array(bssid.split(":").map((h) => Number.parseInt(h, 16)));
}

/** `802-11-wireless.bssid`, or null when unset. */
export function settingsBssid(s: Settings): string | null {
	const x = prop(s, "802-11-wireless", "bssid");
	if (x?.signature !== "ay" || !(x.value instanceof Uint8Array)) return null;
	return x.value.length === 0 ? null : bssidFromBytes(x.value);
}

/** `user.data`. */
export function settingsUserData(s: Settings): Map<string, string> {
	const out = new Map<string, string>();
	const x = prop(s, "user", "data");
	if (x?.signature !== "a{ss}" || !Array.isArray(x.value)) return out;
	for (const pair of x.value)
		if (
			Array.isArray(pair) &&
			typeof pair[0] === "string" &&
			typeof pair[1] === "string"
		)
			out.set(pair[0], pair[1]);
	return out;
}

/** One read of a device's applied connection. */
export interface Applied {
	/** The version id, never 0. */
	readonly v: bigint;
	readonly activeConnection: string;
	readonly bssid: string | null;
	readonly markerText: string | null;
	readonly marker: Marker | null;
	readonly fence: string | null;
	readonly settings: Settings;
}

export function appliedOf(
	settings: Settings,
	v: bigint,
	activeConnection: string,
): Applied {
	const data = settingsUserData(settings);
	const markerText = data.get(MARKER_KEY) ?? null;
	return {
		v,
		activeConnection,
		bssid: settingsBssid(settings),
		markerText,
		marker: parseMarker(markerText),
		fence: data.get(FENCE_KEY) ?? null,
		settings,
	};
}

/**
 * The applied settings with only the named parts changed: the BSSID (null
 * unsets it) and the `user.data` keys given (each other key is kept).
 */
function edit(
	s: Settings,
	change: {
		readonly bssid?: string | null;
		readonly data?: Readonly<Record<string, string>>;
	},
): Settings {
	if (s.length === 0) throw new Error("empty connection");
	const out: (readonly [
		string,
		readonly (readonly [string, DbusVariant])[],
	])[] = [];
	for (const [name, props] of s) {
		if (name === "user" && change.data !== undefined) continue;
		if (name !== "802-11-wireless" || change.bssid === undefined) {
			out.push([name, props]);
			continue;
		}
		const rest = props.filter(([k]) => k !== "bssid");
		out.push([
			name,
			change.bssid === null
				? rest
				: [...rest, ["bssid", v("ay", bssidToBytes(change.bssid))]],
		]);
	}
	if (change.data !== undefined) {
		const data = settingsUserData(s);
		for (const [k, x] of Object.entries(change.data)) data.set(k, x);
		out.push([
			"user",
			[
				[
					"data",
					v(
						"a{ss}",
						[...data].map(([k, x]) => [k, x]),
					),
				],
			],
		]);
	}
	return out;
}

function wifiSettings(s: Settings): void {
	if (s.length === 0) throw new Error("empty connection");
	if (!s.some(([n]) => n === "802-11-wireless"))
		throw new Error("not a Wi-Fi connection");
}

/** A BSSID write: the BSSID and a new marker naming it; the fence key kept. */
export function buildBssidWrite(
	s: Settings,
	opts: { readonly target: string | null; readonly marker: Marker },
): Settings {
	wifiSettings(s);
	const target = opts.target === null ? null : normalizeBssid(opts.target);
	if (opts.target !== null && target === null) throw new Error("bad target");
	if (opts.marker.bssid !== target)
		throw new Error("marker names another BSSID");
	if (settingsBssid(s) === target) throw new Error("no change");
	return edit(s, {
		bssid: target,
		data: { [MARKER_KEY]: formatMarker(opts.marker) },
	});
}

/** A fence: only the nonce changes; the BSSID and the marker stay as read. */
export function buildFence(s: Settings, nonce: string): Settings {
	wifiSettings(s);
	if (!NONCE_RE.test(nonce)) throw new Error("bad nonce");
	if (settingsUserData(s).get(FENCE_KEY) === nonce)
		throw new Error("no change");
	return edit(s, { data: { [FENCE_KEY]: nonce } });
}

/** The counter tick: only the counter connection's marker changes. */
export function buildTick(s: Settings, marker: Marker): Settings {
	if (s.length === 0) throw new Error("empty connection");
	if (marker.bssid !== null) throw new Error("a tick names no BSSID");
	const text = formatMarker(marker);
	if (settingsUserData(s).get(MARKER_KEY) === text)
		throw new Error("no change");
	return edit(s, { data: { [MARKER_KEY]: text } });
}

/** The detection probe: a real BSSID change, nothing else. */
export function buildProbe(s: Settings, target: string | null): Settings {
	wifiSettings(s);
	const t = target === null ? null : normalizeBssid(target);
	if (target !== null && t === null) throw new Error("bad target");
	if (settingsBssid(s) === t) throw new Error("no change");
	return edit(s, { bssid: t });
}

/**
 * The arguments of every reapply. Never version id 0 (it skips the
 * compare-and-swap), never an empty connection (it falls back to the stored
 * profile), only `PRESERVE_EXTERNAL_IP`, and the probe's wrong id only in the
 * probe.
 */
export function reapplyArgs(
	s: Settings,
	versionId: bigint,
	purpose: "write" | "probe",
): DbusValue[] {
	if (s.length === 0) throw new Error("empty connection");
	if (versionId <= 0n) throw new Error("version id 0");
	if ((purpose === "probe") !== (versionId === PROBE_VERSION_ID))
		throw new Error("the probe's version id only in the probe");
	return [s as unknown as DbusValue, versionId, REAPPLY_FLAGS];
}

// ─── The kernel's station table ──────────────────────────────────────────────

export interface KernelEntry {
	readonly mac: string;
	readonly authorized: boolean;
	readonly tdls: boolean;
	/** CLOCK_BOOTTIME ms of the association; null or 0 while associating. */
	readonly assocAtMs: number | null;
}

/** Parse `iw dev <if> station dump`. Null when the output is not a table. */
export function parseStationDump(stdout: string): KernelEntry[] | null {
	const out: KernelEntry[] = [];
	let cur: {
		mac: string;
		authorized: boolean;
		tdls: boolean;
		assocAtMs: number | null;
	} | null = null;
	for (const line of stdout.split("\n")) {
		const head = /^Station ([0-9a-fA-F:]{17}) \(on [A-Za-z0-9_.-]+\)\s*$/.exec(
			line,
		);
		if (head) {
			const mac = normalizeBssid(head[1]);
			if (mac === null) return null;
			cur = { mac, authorized: false, tdls: false, assocAtMs: null };
			out.push(cur);
			continue;
		}
		if (line.trim() === "") continue;
		if (cur === null) return null;
		const kv = /^\s+([^:]+(?:\[[a-z]+\])?):\s*(.*)$/.exec(line);
		if (!kv) continue;
		const key = (kv[1] as string).trim();
		const val = (kv[2] as string).trim();
		if (key === "authorized") cur.authorized = val === "yes";
		else if (key === "TDLS peer") cur.tdls = val === "yes";
		else if (key === "associated at [boottime]") {
			const m = /^(\d+)\.(\d{3})s$/.exec(val);
			cur.assocAtMs = m ? Number(m[1]) * 1000 + Number(m[2]) : null;
		}
	}
	return out;
}

/**
 * The one association a settled radio has: exactly one entry besides TDLS
 * peers, authorized, with a non-zero association time. Null otherwise.
 */
export function singleAssociation(
	entries: readonly KernelEntry[],
): { readonly bssid: string; readonly t: number } | null {
	const own = entries.filter((e) => !e.tdls);
	if (own.length !== 1) return null;
	const e = own[0] as KernelEntry;
	if (!e.authorized || e.assocAtMs === null || e.assocAtMs <= 0) return null;
	return { bssid: e.mac, t: e.assocAtMs };
}

/** Every interface the Wi-Fi client runs, as one read found them. */
export interface ClientBox {
	/** The Wi-Fi client's unique name. */
	readonly client: string;
	readonly interfaces: readonly {
		readonly path: string;
		readonly ifname: string;
		/** The kernel's device of that name then. */
		readonly ifindex: number | null;
	}[];
}

/** The same client with the same interfaces, on the same devices. */
export function sameRoster(a: ClientBox, b: ClientBox): boolean {
	return (
		a.client === b.client &&
		a.interfaces.length === b.interfaces.length &&
		a.interfaces.every((x) =>
			b.interfaces.some(
				(y) =>
					y.path === x.path && y.ifname === x.ifname && y.ifindex === x.ifindex,
			),
		)
	);
}

// ─── settled(L, lock) ────────────────────────────────────────────────────────

/** The client's states inside one attempt. */
/** What a request goes out on is read at most this long before it. */
export const LAST_READ_MS = 100;

export const ATTEMPT_STATES: ReadonlySet<string> = new Set([
	"authenticating",
	"associating",
	"associated",
	"4way_handshake",
	"group_handshake",
]);
/** The client's states that mean the link is lost, whatever the kernel lists. */
export const LINK_LOSS_STATES: ReadonlySet<string> = new Set([
	"disconnected",
	"inactive",
	"scanning",
]);

/**
 * One coherent observation, five reads in this order: K1 the station table,
 * A1 the applied connection, the client's `State` and its network's `bssid`
 * (read after A1's reply), A2 the applied connection again, K2 the station
 * table again.
 */
export interface Sample {
	readonly k1: readonly KernelEntry[];
	readonly a1: Applied;
	readonly state: string;
	/** The client network's `bssid`; null when unset. */
	readonly readback: string | null;
	readonly a2: Applied;
	readonly k2: readonly KernelEntry[];
}

export type Phase = "settled" | "attempt" | "link-loss" | "unsettled";

export interface Classified {
	readonly phase: Phase;
	/** A1 and A2 show one version id, so the client read belongs to it. */
	readonly bracketed: boolean;
	/** Bracketed, and the applied BSSID and the client's read-back differ. */
	readonly mismatch: boolean;
	/** The bracketed version id, or null. */
	readonly v: bigint | null;
	/** For `settled`: where the radio is (L) and its association time T. */
	readonly position: { readonly bssid: string; readonly t: number } | null;
	/** For `settled`: the lock the reads agree on, null when unset. */
	readonly lock: string | null;
}

/**
 * A bracketed read (A1 and A2 on one version id) whose applied BSSID the
 * client does not hold; null when the client read is missing.
 */
export function readMismatch(
	a1: Applied,
	readback: string | null | undefined,
	a2: Applied,
): boolean | null {
	if (readback === undefined) return null;
	const bracketed =
		a1.v === a2.v && a1.activeConnection === a2.activeConnection;
	return bracketed && a1.bssid !== readback;
}

/**
 * What one sample shows. `settled(L, lock)` needs all five reads to agree:
 * the same single authorized association in K1 and K2, the same version id
 * in A1 and A2, the client `completed`, and its read-back equal to the
 * applied BSSID. A mismatched station never satisfies it.
 */
export function classify(s: Sample): Classified {
	const bracketed =
		s.a1.v === s.a2.v && s.a1.activeConnection === s.a2.activeConnection;
	const mismatch = readMismatch(s.a1, s.readback, s.a2) === true;
	const base = {
		bracketed,
		mismatch,
		v: bracketed ? s.a1.v : null,
		position: null,
		lock: null,
	};
	if (ATTEMPT_STATES.has(s.state)) return { ...base, phase: "attempt" };
	if (LINK_LOSS_STATES.has(s.state)) return { ...base, phase: "link-loss" };
	const k1 = singleAssociation(s.k1);
	const k2 = singleAssociation(s.k2);
	if (
		s.state === "completed" &&
		bracketed &&
		!mismatch &&
		k1 !== null &&
		k2 !== null &&
		k1.bssid === k2.bssid &&
		k1.t === k2.t
	)
		return { ...base, phase: "settled", position: k1, lock: s.a1.bssid };
	return { ...base, phase: "unsettled" };
}

// ─── Ownership ───────────────────────────────────────────────────────────────

/** A proven lock: the active connection and the version id its write produced. */
export interface OwnedPair {
	readonly activeConnection: string;
	readonly versionId: bigint;
}

/** The NetworkManager instance a record belongs to. */
export interface NmInstance {
	/** Its unique bus name. */
	readonly name: string;
	/** Its process id and start time, so a reused name is told apart. */
	readonly process: string;
	readonly bootId: string;
}

export function sameInstance(a: NmInstance, b: NmInstance): boolean {
	return a.name === b.name && a.process === b.process && a.bootId === b.bootId;
}

/** The owned file: proven pairs per device, for one NetworkManager instance. */
export interface OwnedFile {
	readonly nm: NmInstance;
	readonly devices: Readonly<Record<string, OwnedPair>>;
}

export function serializeOwned(f: OwnedFile): string {
	const devices: Record<
		string,
		{ activeConnection: string; versionId: string }
	> = {};
	for (const [k, p] of Object.entries(f.devices))
		devices[k] = {
			activeConnection: p.activeConnection,
			versionId: p.versionId.toString(),
		};
	return `${JSON.stringify({ v: 1, nm: f.nm, devices })}\n`;
}

/** Null for anything but a well-formed file: a bad file owns nothing. */
export function parseOwned(text: string | null): OwnedFile | null {
	if (text === null) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	const r = raw as {
		v?: unknown;
		nm?: { name?: unknown; process?: unknown; bootId?: unknown };
		devices?: unknown;
	};
	if (r?.v !== 1 || typeof r.nm !== "object" || r.nm === null) return null;
	const { name, process, bootId } = r.nm;
	if (
		typeof name !== "string" ||
		typeof process !== "string" ||
		typeof bootId !== "string"
	)
		return null;
	if (typeof r.devices !== "object" || r.devices === null) return null;
	const devices: Record<string, OwnedPair> = {};
	for (const [k, p] of Object.entries(r.devices as Record<string, unknown>)) {
		const q = p as { activeConnection?: unknown; versionId?: unknown };
		if (
			typeof q?.activeConnection !== "string" ||
			typeof q.versionId !== "string" ||
			!/^[1-9]\d{0,19}$/.test(q.versionId)
		)
			return null;
		devices[k] = {
			activeConnection: q.activeConnection,
			versionId: BigInt(q.versionId),
		};
	}
	return { nm: { name, process, bootId }, devices };
}

/** The pair this instance owns on a device, or null. */
export function ownedPairOf(
	file: OwnedFile | null,
	nm: NmInstance,
	device: string,
): OwnedPair | null {
	if (file === null || !sameInstance(file.nm, nm)) return null;
	return file.devices[device] ?? null;
}

/** The lock read in `a` is the owned pair's. */
export function owns(pair: OwnedPair | null, a: Applied): boolean {
	return (
		pair !== null &&
		a.bssid !== null &&
		pair.activeConnection === a.activeConnection &&
		pair.versionId === a.v
	);
}

// ─── Admission of a write ────────────────────────────────────────────────────

export type WriteKind = "lock" | "move" | "clear";

/** What a clear is decided on, and must still find when it goes. */
export interface DecidedOn {
	readonly conn: string;
	readonly v: bigint;
	/** The association; null when there is none, or none with a date. */
	readonly association: string | null;
}

/**
 * A radio whose link is lost has none, whatever the kernel still lists: there
 * the loss itself is what must still be so.
 */
export function decidedOn(
	s: Readonly<{
		a2: Pick<Applied, "activeConnection" | "v">;
		state: string;
		k2: Sample["k2"];
	}>,
): DecidedOn {
	const { activeConnection: conn, v } = s.a2;
	if (LINK_LOSS_STATES.has(s.state)) return { conn, v, association: "lost" };
	const own = s.k2.filter((e) => !e.tdls);
	const dated = own.filter((e) => (e.assocAtMs ?? 0) > 0);
	const known = own.length > 0 && dated.length === own.length;
	const association = own.map((e) => `${e.mac} ${e.assocAtMs}`).join(", ");
	return { conn, v, association: known ? association : null };
}

export type WriteRequest =
	| { readonly kind: "lock" }
	| {
			readonly kind: "move";
			readonly target: string;
			/** The origin O the operation selected when it started. */
			readonly origin: string;
	  }
	| { readonly kind: "clear"; readonly on: DecidedOn };

export type WriteRefusal =
	| "association-changed"
	| "association-unknown"
	| "not-settled"
	| "mismatched"
	| "not-owned"
	| "not-free"
	| "origin-moved"
	| "bad-target"
	| "no-change"
	| "not-bracketed"
	| "not-locked";

/** What a write sends, read from its admission sample. */
export interface AdmittedWrite {
	readonly kind: WriteKind;
	/** The BSSID it sets, null for a clear. */
	readonly target: string | null;
	/** The compare-and-swap's version id. */
	readonly va: bigint;
	readonly activeConnection: string;
	readonly settings: Settings;
	/** For a lock or move: the admission's association (O, T0). */
	readonly origin: { readonly bssid: string; readonly t: number } | null;
}

/**
 * Read before write. A lock names the BSS of its admission `settled(L,
 * unset)`. A move goes only from `settled(O, O)` owned or `settled(O, unset)`
 * on the selected origin, to another BSS. A clear goes only to an owned lock,
 * on its recorded version id. Every write changes the BSSID and is a
 * compare-and-swap on the admission's version id.
 */
export function admitWrite(
	req: WriteRequest,
	sample: Sample,
	owned: OwnedPair | null,
): AdmittedWrite | WriteRefusal {
	const c = classify(sample);
	const a = sample.a2;
	if (req.kind === "clear") {
		if (!c.bracketed) return "not-bracketed";
		if (a.bssid === null) return "not-locked";
		if (!owns(owned, a)) return "not-owned";
		const now = decidedOn(sample);
		if (now.association === null) return "association-unknown";
		if (
			now.conn !== req.on.conn ||
			now.v !== req.on.v ||
			now.association !== req.on.association
		)
			return "association-changed";
		return {
			kind: "clear",
			target: null,
			va: a.v,
			activeConnection: a.activeConnection,
			settings: a.settings,
			origin: null,
		};
	}
	if (c.mismatch) return "mismatched";
	if (c.phase !== "settled" || c.position === null || c.v === null)
		return "not-settled";
	const here = c.position;
	if (req.kind === "lock") {
		if (c.lock !== null)
			return c.lock === here.bssid ? "no-change" : "not-free";
		return {
			kind: "lock",
			target: here.bssid,
			va: c.v,
			activeConnection: a.activeConnection,
			settings: a.settings,
			origin: here,
		};
	}
	const target = normalizeBssid(req.target);
	if (target === null) return "bad-target";
	if (normalizeBssid(req.origin) !== here.bssid) return "origin-moved";
	if (c.lock !== null && (c.lock !== here.bssid || !owns(owned, a)))
		return "not-owned";
	if (target === here.bssid) return "no-change";
	return {
		kind: "move",
		target,
		va: c.v,
		activeConnection: a.activeConnection,
		settings: a.settings,
		origin: here,
	};
}

// ─── Provenance and confirmation ─────────────────────────────────────────────

/**
 * The commit took an id in (P, V]. It is proven when V = P + 1, or when every
 * id in (P, V) is held by another active connection at a read taken after V's.
 */
export function provenBy(
	p: bigint,
	vv: bigint,
	held: ReadonlySet<bigint>,
): boolean {
	if (vv <= p) return false;
	if (vv === p + 1n) return true;
	if (vv - p - 1n > BigInt(held.size)) return false;
	for (let id = p + 1n; id < vv; id++) if (!held.has(id)) return false;
	return true;
}

/** A BSSID write on the wire. */
export interface SentWrite {
	readonly kind: WriteKind;
	readonly target: string | null;
	readonly va: bigint;
	readonly activeConnection: string;
	readonly instance: string;
	readonly seq: number;
	/** The counter at the tick. */
	readonly p: bigint;
}

/**
 * What a station read says about a sent write: still on Va (`pending`), this
 * write committed (`ours`: its sequence and its BSSID), something else
 * committed (`other`), or the activation is gone (`teardown`).
 */
export function commitOf(
	w: SentWrite,
	a: Applied,
): "pending" | "ours" | "other" | "teardown" {
	if (a.activeConnection !== w.activeConnection) return "teardown";
	if (a.v === w.va) return "pending";
	const m = a.marker;
	if (
		m !== null &&
		m.instance === w.instance &&
		m.seq === w.seq &&
		m.bssid === w.target &&
		a.bssid === w.target
	)
		return "ours";
	return "other";
}

export type Confirmation = "took" | "rejected" | "set-rejected" | "taken-over";

/** One applied read that no longer shows this proven write. */
export function takenOver(w: SentWrite, proven: bigint, a: Applied): boolean {
	return (
		a.v !== proven ||
		a.activeConnection !== w.activeConnection ||
		commitOf(w, a) !== "ours"
	);
}

/**
 * The bracketed read-back of a proven write: A1, the client network's
 * `bssid`, A2. Takeover first: another id, marker or applied BSSID in A1 or
 * A2 is `taken-over`, whatever the client says. Then a lock or move that
 * reads back something else is `rejected` (one clear follows); a clear that
 * reads back a set value is `set-rejected`.
 */
export function confirmWrite(
	w: SentWrite,
	proven: bigint,
	a1: Applied,
	readback: string | null,
	a2: Applied,
): Confirmation {
	if (takenOver(w, proven, a1) || takenOver(w, proven, a2)) return "taken-over";
	if (readback === w.target) return "took";
	return w.kind === "clear" ? "set-rejected" : "rejected";
}

// ─── Fences ──────────────────────────────────────────────────────────────────

/** One fence sent: its nonce, its tick (none for a restart fence) and base. */
export interface FenceAttempt {
	readonly nonce: string;
	/** The counter at this attempt's own tick; null for a restart fence. */
	readonly p: bigint | null;
	readonly va: bigint;
	readonly activeConnection: string;
	/** The BSSID and marker the fence must leave as they are. */
	readonly bssid: string | null;
	readonly markerText: string | null;
}

export type FenceVerdict =
	| "pending"
	| "teardown"
	| "request-committed"
	| "fence-proven"
	| "fence-unproven"
	| "fence-unclaimed"
	| "other";

/**
 * What a read says after a timeout fence (or a restart fence, `request`
 * null). The read still on Va is `pending`. The request's own sequence means
 * it committed and goes on to its provenance read. A fence nonce counts only
 * for the one attempt that carried it, and is proven only against that
 * attempt's own tick: a version with no nonce of this instance's, one two
 * attempts share, one whose BSSID or marker moved, or one no tick was taken
 * for proves nothing.
 */
export function afterFence(
	request: SentWrite | null,
	attempts: readonly FenceAttempt[],
	a: Applied,
	held: ReadonlySet<bigint>,
): FenceVerdict {
	const first = attempts[0];
	const base = request ?? first;
	if (base === undefined) return "other";
	if (a.activeConnection !== base.activeConnection) return "teardown";
	if (a.v === base.va) return "pending";
	if (request !== null && commitOf(request, a) === "ours")
		return "request-committed";
	const carrying = attempts.filter((f) => f.nonce === a.fence);
	if (carrying.length !== 1) return "other";
	const f = carrying[0] as FenceAttempt;
	if (f.va !== base.va || a.bssid !== f.bssid || a.markerText !== f.markerText)
		return "other";
	if (f.p === null) return "fence-unclaimed";
	return provenBy(f.p, a.v, held) ? "fence-proven" : "fence-unproven";
}

// ─── Replies ─────────────────────────────────────────────────────────────────

export type ReplyOutcome =
	| { readonly kind: "success" }
	| {
			readonly kind: "refused";
			/** Nothing was committed. */
			readonly reason:
				| "incompatible"
				| "version-mismatch"
				| "not-active"
				| "nm-gone"
				| "bug";
			readonly error: string;
	  }
	/** The reply is lost: the request may still commit. */
	| { readonly kind: "lost"; readonly detail: string };

const LOST_BUS_ERRORS = new Set([
	"org.freedesktop.DBus.Error.NoReply",
	"org.freedesktop.DBus.Error.Timeout",
	"org.freedesktop.DBus.Error.TimedOut",
	"org.freedesktop.DBus.Error.Disconnected",
]);
export const GONE_BUS_ERRORS: ReadonlySet<string> = new Set([
	"org.freedesktop.DBus.Error.ServiceUnknown",
	"org.freedesktop.DBus.Error.NameHasNoOwner",
]);
const DEVICE_ERROR = "org.freedesktop.NetworkManager.Device";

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

/** What a reapply's error reply means. */
export function classifyReply(err: unknown): ReplyOutcome {
	const parts = dbusErrorParts(err);
	if (parts === null)
		return {
			kind: "lost",
			detail: err instanceof Error ? err.message : String(err),
		};
	const { name } = parts;
	if (LOST_BUS_ERRORS.has(name)) return { kind: "lost", detail: name };
	if (GONE_BUS_ERRORS.has(name))
		return { kind: "refused", reason: "nm-gone", error: name };
	if (name === `${DEVICE_ERROR}.IncompatibleConnection`)
		return { kind: "refused", reason: "incompatible", error: name };
	if (name === `${DEVICE_ERROR}.VersionIdMismatch`)
		return { kind: "refused", reason: "version-mismatch", error: name };
	if (name === `${DEVICE_ERROR}.NotActive`)
		return { kind: "refused", reason: "not-active", error: name };
	return { kind: "refused", reason: "bug", error: name };
}

export type ProbeAnswer = "patched" | "stock" | "changed" | "unknown";

/**
 * The wrong-version probe's answer. NetworkManager checks the setting diff
 * before the version id: stock refuses the BSSID change as incompatible, the
 * patched build reaches the version check and refuses that. A success means
 * the probe changed something, which must never happen.
 */
export function probeAnswer(outcome: ReplyOutcome): ProbeAnswer {
	if (outcome.kind === "success") return "changed";
	if (outcome.kind === "lost") return "unknown";
	if (outcome.reason === "version-mismatch") return "patched";
	if (outcome.reason === "incompatible") return "stock";
	return "unknown";
}

/** What identifies the running NetworkManager build. */
export interface BuildRead {
	/** `Version` on the bus: the compile-time upstream version only. */
	readonly daemon: string | null;
	/** The installed `network-manager` package's Debian version. */
	readonly installed: string | null;
	/** The daemon's `/proc/<pid>/exe` link text. */
	readonly exe: string | null;
}

/** Where the `network-manager` package installs the daemon. */
export const NM_EXE = "/usr/sbin/NetworkManager";

/**
 * The NetworkManager builds trusted to hand out version ids from one
 * counter: the fork's `+ceralive.N` packages. The bus reports only the
 * upstream version, so the Debian version comes from dpkg, and the daemon
 * must be running the package's binary: its path, not one built and started
 * from elsewhere, and not marked deleted (an upgrade without a restart
 * leaves the old one running), of the same upstream version.
 */
export function qualifiedBuild(b: BuildRead): boolean {
	if (b.daemon === null || b.installed === null) return false;
	const m = /^(1\.52\.\d+)-[\w.~+]+\+ceralive\.\d+$/.exec(b.installed);
	return m !== null && m[1] === b.daemon && b.exe === NM_EXE;
}

/** One installed package's version from dpkg's status file, or null. */
export function dpkgStatusVersion(
	status: string | null,
	pkg: string,
): string | null {
	if (status === null) return null;
	for (const stanza of status.split(/\n\s*\n/)) {
		const field = (name: string) =>
			new RegExp(`^${name}: *(.+)$`, "m").exec(stanza)?.[1]?.trim() ?? null;
		if (field("Package") !== pkg) continue;
		// Installed, whether or not held at its version.
		if (!/^(install|hold) ok installed$/.test(field("Status") ?? ""))
			return null;
		return field("Version");
	}
	return null;
}
