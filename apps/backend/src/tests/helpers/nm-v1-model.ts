/*
  A model of the box's Wi-Fi stack as the roaming actuator sees it:
  NetworkManager 1.52 with the BSSID reapply change, the Wi-Fi client with
  its fixes, and the kernel's station table.

  - NetworkManager issues every version id, for activations and bumps alike,
    from one process-wide counter. Activations elsewhere (a modem, a failed
    attempt) take ids too; a failed one cannot be read afterwards.
  - `Reapply` is stock: the setting diff is checked before the version id,
    a change bumps the version, a no-change reapply does nothing. With the
    change, a BSSID diff is admitted only on an `ACTIVATED` station (unset or
    the current AP always; another BSS only with the client `completed` and
    the BSS in the AP list). The client's network `bssid` is written in the
    reapply's own step, before the reply; the roam follows later, from the
    write's reply callback, re-checked and cancelled by the next BSSID
    reapply.
  - Without the change (`patched = false`), a BSSID diff is refused as
    incompatible.

  It is written from that description, not from the caller, so it keeps its
  own literals: a caller that sends a wrong flag, version id 0 or an empty
  connection is recorded as a violation.

  One caller connection: calls are handled in the order sent. Other writers
  (an operator, a modem activation) act at once, between the caller's calls.
*/
import type {
	DbusTransport,
	DbusValue,
	DbusVariant,
	MethodCall,
	MethodReply,
	SignalListener,
	Subscription,
	TransportEvent,
} from "@ceralive/modem-control/transport";
import { variant } from "@ceralive/modem-control/transport";

const BUS = "org.freedesktop.DBus";
const NM = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const PROPS = "org.freedesktop.DBus.Properties";
const DEVICE = "org.freedesktop.NetworkManager.Device";
const WIRELESS = "org.freedesktop.NetworkManager.Device.Wireless";
const AP = "org.freedesktop.NetworkManager.AccessPoint";
const ACTIVE = "org.freedesktop.NetworkManager.Connection.Active";
const WPA = "fi.w1.wpa_supplicant1";
const WPA_PATH = "/fi/w1/wpa_supplicant1";
const WPA_IFACE = "fi.w1.wpa_supplicant1.Interface";
const WPA_NETWORK = "fi.w1.wpa_supplicant1.Network";

export type Settings = [string, [string, DbusVariant][]][];

export function busError(name: string, text: string): Error {
	return new Error(`${name}: ${text}`);
}

const bytesOf = (mac: string) =>
	new Uint8Array(mac.split(":").map((h) => Number.parseInt(h, 16)));
const macOf = (b: Uint8Array) =>
	[...b].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":");

/** Settings as anyone may hold them, the model or the code under test. */
type AnySettings = readonly (readonly [
	string,
	readonly (readonly [string, DbusVariant])[],
])[];

export function settingBssid(s: AnySettings): string | null {
	const v = s
		.find(([n]) => n === "802-11-wireless")?.[1]
		.find(([k]) => k === "bssid")?.[1];
	return v && v.value instanceof Uint8Array && v.value.length === 6
		? macOf(v.value)
		: null;
}

export function userData(s: AnySettings): Map<string, string> {
	const v = s.find(([n]) => n === "user")?.[1].find(([k]) => k === "data")?.[1];
	const out = new Map<string, string>();
	if (v?.signature === "a{ss}" && Array.isArray(v.value))
		for (const p of v.value as DbusValue[])
			if (Array.isArray(p)) out.set(String(p[0]), String(p[1]));
	return out;
}

export function cloneSettings(s: Settings): Settings {
	return s.map(([n, props]) => [n, props.map(([k, v]) => [k, v])]);
}

/** The settings with `user.data` replaced. */
export function withUserData(s: Settings, data: Map<string, string>): Settings {
	const out = cloneSettings(s).filter(([n]) => n !== "user");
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

/** The settings with the BSSID set or unset. */
export function withBssid(s: Settings, bssid: string | null): Settings {
	return cloneSettings(s).map(([n, props]) => {
		if (n !== "802-11-wireless") return [n, props];
		const rest = props.filter(([k]) => k !== "bssid");
		return [
			n,
			bssid === null
				? rest
				: [...rest, ["bssid", variant("ay", bytesOf(bssid))]],
		];
	});
}

/** Everything but the BSSID and `user`, to tell an incompatible change. */
function rest(s: Settings): string {
	return JSON.stringify(
		withBssid(s, null)
			.filter(([n]) => n !== "user")
			.map(([n, p]) => [
				n,
				p.map(([k, v]) => [
					k,
					v.signature,
					v.value instanceof Uint8Array ? [...v.value] : v.value,
				]),
			]),
	);
}

export function wifiProfile(ssid = "venue"): Settings {
	return [
		[
			"connection",
			[
				["id", variant("s", ssid)],
				["type", variant("s", "802-11-wireless")],
			],
		],
		[
			"802-11-wireless",
			[
				["ssid", variant("ay", new TextEncoder().encode(ssid))],
				["mode", variant("s", "infrastructure")],
			],
		],
		["802-11-wireless-security", [["key-mgmt", variant("s", "wpa-psk")]]],
		["ipv4", [["method", variant("s", "auto")]]],
	];
}

function dummyProfile(id: string): Settings {
	return [
		[
			"connection",
			[
				["id", variant("s", id)],
				["type", variant("s", "dummy")],
			],
		],
		["ipv4", [["method", variant("s", "disabled")]]],
		["ipv6", [["method", variant("s", "disabled")]]],
	];
}

export interface ModelAp {
	readonly path: string;
	readonly bssid: string;
	strength: number;
	lastSeen: number;
	frequency?: number;
	ssid?: Uint8Array;
	/** `Flags`, `WpaFlags` and `RsnFlags`; a WPA2 network without them. */
	flags?: readonly [number, number, number];
}

export interface KernelEntryModel {
	mac: string;
	authorized: boolean;
	tdls: boolean;
	/** Boottime ms; 0 while associating. */
	assocAt: number;
}

export interface ModelDevice {
	readonly path: string;
	readonly kind: "wifi" | "dummy" | "modem";
	iface: string;
	permMac: string;
	ifindex: number;
	state: number;
	active: string | null;
	applied: Settings | null;
	v: bigint;
	profile: Settings;
	readonly aps: ModelAp[];
	/** The Wi-Fi client interface for this radio. */
	client: string | null;
	/** NetworkManager's `Mode`; a station without one. */
	mode?: number;
	/** `LastScan`, CLOCK_BOOTTIME ms; never without one. */
	lastScan?: bigint;
}

export interface ModelActive {
	readonly path: string;
	id: string;
	type: string;
	devices: string[];
	state: number;
}

export interface ModelClientIface {
	readonly path: string;
	ifname: string;
	state: string;
	scanning: boolean;
	/** network path → its `bssid` (null unset). */
	networks: Map<string, string | null>;
	/** A write of `bssid` fails at the client. */
	rejectSet: boolean;
	/** `CurrentNetwork` when set; otherwise the first network, or "/". */
	current?: string;
	/** Runs once, right after the next `CurrentNetwork` read. */
	afterCurrentRead?: () => void;
}

export interface PendingRoam {
	readonly device: string;
	readonly target: string;
	readonly network: string;
}

interface Inbound {
	readonly call: MethodCall;
	readonly resolve: (r: MethodReply) => void;
	readonly reject: (e: unknown) => void;
}

export class NmV1Model {
	/** CLOCK_BOOTTIME ms. */
	now = 100_000;
	counter = 0n;
	owner: string | null = ":1.7";
	clientOwner: string | null = ":1.9";
	pid = 812;
	processStarts = new Map<number, string>([[812, "4711"]]);
	bootId = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
	/** `Version` on the bus: the compile-time project version, never Debian's. */
	version: string | null = "1.52.1";
	/** The installed `network-manager` package, as dpkg records it. */
	packageVersion: string | null = "1.52.1-1+ceralive.1";
	/** The running daemon's binary was replaced on disk after it started. */
	exeReplaced = false;
	/** NetworkManager has the BSSID reapply change. */
	patched = true;
	/** What access points say instead; null leaves it out. */
	apSecurity: Record<string, DbusValue | null> = {};
	/** Devices whose Wi-Fi client never takes the change. */
	readonly stock = new Set<string>();

	readonly devices = new Map<string, ModelDevice>();
	readonly actives = new Map<string, ModelActive>();
	readonly clients = new Map<string, ModelClientIface>();
	readonly kernel = new Map<string, KernelEntryModel[]>();
	readonly calls: MethodCall[] = [];
	readonly violations: string[] = [];
	readonly scans: { device: string; ssids: Uint8Array[] }[] = [];
	/** Client interfaces told to reassociate. */
	readonly reattaches: string[] = [];
	pendingRoams: PendingRoam[] = [];
	/** Reapplies as NetworkManager handled them: device, outcome. */
	readonly reapplies: {
		device: string;
		outcome: string;
		settings: Settings;
		versionId: bigint;
	}[] = [];

	readonly inbox: Inbound[] = [];
	paused = false;
	/** Reapplies wait for authorization here while held; reads still answer. */
	holdReapplies = false;
	readonly held: Inbound[] = [];
	/** One-shot: the reply to the next call it matches is lost. */
	loseReply: ((call: MethodCall) => boolean) | null = null;
	/** One-shot: the next call it matches is lost before NetworkManager sees it. */
	dropCall: ((call: MethodCall) => boolean) | null = null;
	/** NetworkManager refuses the calls it matches, and changes nothing. */
	refuse: ((call: MethodCall) => boolean) | null = null;
	/** Runs right before a call is handled. */
	beforeEach: ((call: MethodCall) => void) | null = null;
	afterEach: ((call: MethodCall) => void) | null = null;

	private nextActive = 1;
	private nextDevice = 1;
	private nextClient = 1;
	private nextNetwork = 1;
	private nextAp = 1;
	private nextUnique = 20;

	readonly transport: FakeTransport;

	constructor() {
		this.transport = new FakeTransport(this);
	}

	nextId(): bigint {
		this.counter += 1n;
		return this.counter;
	}

	// ── setup ─────────────────────────────────────────────────────────────────

	addWifi(opts: {
		iface: string;
		permMac: string;
		ifindex: number;
		aps: string[];
		at: string;
	}): ModelDevice {
		const path = `${NM_PATH}/Devices/${this.nextDevice++}`;
		const aps = opts.aps.map((bssid) => ({
			path: `${NM_PATH}/AccessPoint/${this.nextAp++}`,
			bssid,
			strength: 70,
			lastSeen: Math.floor(this.now / 1000),
		}));
		const client = `${WPA_PATH}/Interfaces/${this.nextClient++}`;
		this.clients.set(client, {
			path: client,
			ifname: opts.iface,
			state: "completed",
			scanning: false,
			networks: new Map(),
			rejectSet: false,
		});
		const d: ModelDevice = {
			path,
			kind: "wifi",
			iface: opts.iface,
			permMac: opts.permMac,
			ifindex: opts.ifindex,
			state: 30,
			active: null,
			applied: null,
			v: 0n,
			profile: wifiProfile(),
			aps,
			client,
		};
		this.devices.set(path, d);
		this.activate(d, opts.at);
		return d;
	}

	addCounter(): ModelDevice {
		const path = `${NM_PATH}/Devices/${this.nextDevice++}`;
		const d: ModelDevice = {
			path,
			kind: "dummy",
			iface: "roam0",
			permMac: "00:00:00:00:00:00",
			ifindex: 90,
			state: 30,
			active: null,
			applied: null,
			v: 0n,
			profile: dummyProfile("ceralive-roaming-counter"),
			aps: [],
			client: null,
		};
		this.devices.set(path, d);
		this.activate(d, null);
		return d;
	}

	/** A modem coming up elsewhere: its activation takes an id it keeps. */
	activateModem(): ModelDevice {
		const path = `${NM_PATH}/Devices/${this.nextDevice++}`;
		const d: ModelDevice = {
			path,
			kind: "modem",
			iface: `wwan${this.nextDevice}`,
			permMac: "00:00:00:00:00:00",
			ifindex: 100 + this.nextDevice,
			state: 30,
			active: null,
			applied: null,
			v: 0n,
			profile: dummyProfile("modem"),
			aps: [],
			client: null,
		};
		this.devices.set(path, d);
		this.activate(d, null);
		return d;
	}

	/** An activation that failed: it took an id nobody can read. */
	failedActivation(): void {
		this.nextId();
	}

	private activate(d: ModelDevice, at: string | null): void {
		const active = `${NM_PATH}/ActiveConnection/${this.nextActive++}`;
		this.actives.set(active, {
			path: active,
			id: userDataId(d.profile),
			type: d.kind === "wifi" ? "802-11-wireless" : "dummy",
			devices: [d.path],
			state: 2,
		});
		d.active = active;
		d.applied = cloneSettings(d.profile);
		d.v = this.nextId();
		d.state = 100;
		if (d.kind === "wifi" && d.client !== null) {
			const c = this.client(d.client);
			c.networks = new Map([
				[`${WPA_PATH}/Networks/${this.nextNetwork++}`, null],
			]);
			c.state = at === null ? "disconnected" : "completed";
			if (at === null) c.current = "/";
			else delete c.current;
			this.kernel.set(
				d.iface,
				at === null
					? []
					: [{ mac: at, authorized: true, tdls: false, assocAt: this.now }],
			);
		}
	}

	/** End the radio's activation and start a new one (autoconnect, the user). */
	reactivate(d: ModelDevice, at: string): void {
		if (d.active) this.actives.delete(d.active);
		this.pendingRoams = this.pendingRoams.filter((r) => r.device !== d.path);
		this.activate(d, at);
	}

	device(path: string): ModelDevice {
		const d = this.devices.get(path);
		if (!d) throw new Error(`no device ${path}`);
		return d;
	}

	wifi(iface: string): ModelDevice {
		for (const d of this.devices.values()) if (d.iface === iface) return d;
		throw new Error(`no radio ${iface}`);
	}

	client(path: string): ModelClientIface {
		const c = this.clients.get(path);
		if (!c) throw new Error(`no client interface ${path}`);
		return c;
	}

	clientOf(d: ModelDevice): ModelClientIface {
		return this.client(d.client as string);
	}

	networkOf(d: ModelDevice): string {
		return [...this.clientOf(d).networks.keys()][0] as string;
	}

	/** Where the kernel has the radio, if on one authorized entry. */
	position(d: ModelDevice): string | null {
		const e = (this.kernel.get(d.iface) ?? []).filter((x) => !x.tdls);
		return e.length === 1 && e[0]?.authorized ? (e[0].mac as string) : null;
	}

	sysfsIfindex(ifname: string): number | null {
		for (const d of this.devices.values())
			if (d.iface === ifname) return d.ifindex;
		return null;
	}

	// ── radio events ──────────────────────────────────────────────────────────

	/** The client roams on its own: a new association, no version bump. */
	selfRoam(d: ModelDevice, bssid: string): void {
		this.clientOf(d).state = "completed";
		delete this.clientOf(d).current;
		this.now += 50;
		this.kernel.set(d.iface, [
			{ mac: bssid, authorized: true, tdls: false, assocAt: this.now },
		]);
	}

	startAttempt(d: ModelDevice, bssid: string): void {
		this.clientOf(d).state = "authenticating";
		this.kernel.set(d.iface, [
			{ mac: bssid, authorized: false, tdls: false, assocAt: 0 },
		]);
	}

	finishAttempt(d: ModelDevice): void {
		const e = this.kernel.get(d.iface)?.[0];
		if (!e) throw new Error("no attempt");
		e.authorized = true;
		this.now += 50;
		e.assocAt = this.now;
		this.clientOf(d).state = "completed";
		delete this.clientOf(d).current;
	}

	linkLoss(d: ModelDevice): void {
		const c = this.clientOf(d);
		c.state = "disconnected";
		// The client drops its current network; NetworkManager keeps the
		// activation while it waits for the link to come back.
		c.current = "/";
		this.kernel.set(d.iface, []);
	}

	/** Run the roams NetworkManager asks for from its write callbacks. */
	runRoams(): void {
		const roams = this.pendingRoams;
		this.pendingRoams = [];
		for (const r of roams) {
			const d = this.device(r.device);
			if (d.state !== 100 || d.applied === null) continue;
			if (settingBssid(d.applied) !== r.target) continue;
			if (this.networkOf(d) !== r.network) continue;
			const c = this.clientOf(d);
			if (c.state !== "completed" || this.position(d) === r.target) continue;
			this.startAttempt(d, r.target);
			this.finishAttempt(d);
		}
	}

	/** Another writer's stock reapply, handled at once. */
	operatorReapply(
		d: ModelDevice,
		change: (s: Settings) => Settings,
	): "ok" | string {
		if (d.applied === null) return "not-active";
		return this.reapply(d, change(cloneSettings(d.applied)), d.v, 0x1);
	}

	/** NetworkManager restarts: new name and process, ids restart, no locks. */
	restartNm(): void {
		this.owner = `:1.${this.nextUnique++}`;
		this.pid += 100;
		this.processStarts.set(this.pid, String(5000 + this.pid));
		this.counter = 0n;
		this.pendingRoams = [];
		this.actives.clear();
		// Object paths restart too: the new daemon's first activations reuse
		// the old one's paths.
		this.nextActive = 1;
		for (const d of this.devices.values()) {
			const at = d.kind === "wifi" ? this.position(d) : null;
			this.now += 50;
			this.activate(d, at);
		}
	}

	/** The bus restarts and hands NetworkManager's old unique name to a new process. */
	reuseNameWithNewProcess(): void {
		const name = this.owner;
		this.restartNm();
		this.owner = name;
	}

	/** The client restarts but the activation survives: its lock is gone. */
	restartClientKeepingActivation(d: ModelDevice): void {
		this.clientOwner = `:1.${this.nextUnique++}`;
		const c = this.clientOf(d);
		for (const k of c.networks.keys()) c.networks.set(k, null);
	}

	/** A write straight to the client network, around NetworkManager. */
	clientDirect(d: ModelDevice, bssid: string | null): void {
		const c = this.clientOf(d);
		c.networks.set(this.networkOf(d), bssid);
	}

	// ── the caller's connection ───────────────────────────────────────────────

	enqueue(entry: Inbound): void {
		this.calls.push(entry.call);
		this.inbox.push(entry);
		if (!this.paused) this.pump();
	}

	pump(): void {
		while (this.inbox.length > 0) this.handleOne(this.inbox.shift() as Inbound);
	}

	deliver(n = 1): void {
		for (let i = 0; i < n && this.inbox.length > 0; i++)
			this.handleOne(this.inbox.shift() as Inbound);
	}

	/** Let held reapplies through, in order (each re-checks its version id). */
	releaseHeld(n = this.held.length): void {
		for (let i = 0; i < n && this.held.length > 0; i++) {
			const m = this.held.shift() as Inbound;
			this.settle(m, () => this.handle(m.call, true));
		}
	}

	private handleOne(m: Inbound): void {
		this.beforeEach?.(m.call);
		if (this.dropCall?.(m.call)) {
			this.dropCall = null;
			m.reject(
				busError(
					"org.freedesktop.DBus.Error.NoReply",
					"Did not receive a reply",
				),
			);
			this.afterEach?.(m.call);
			return;
		}
		if (
			this.holdReapplies &&
			m.call.member === "Reapply" &&
			m.call.destination === this.owner
		) {
			this.held.push(m);
			this.afterEach?.(m.call);
			return;
		}
		this.settle(m, () => {
			if (this.refuse?.(m.call))
				throw busError(`${DEVICE}.IncompatibleConnection`, "refused");
			return this.handle(m.call, false);
		});
		this.afterEach?.(m.call);
	}

	private settle(m: Inbound, run: () => MethodReply): void {
		let reply: MethodReply | undefined;
		let error: unknown;
		try {
			reply = run();
		} catch (e) {
			error = e;
		}
		if (this.loseReply?.(m.call)) {
			this.loseReply = null;
			m.reject(
				busError(
					"org.freedesktop.DBus.Error.NoReply",
					"Did not receive a reply",
				),
			);
		} else if (error !== undefined) m.reject(error);
		else m.resolve(reply as MethodReply);
	}

	private handle(call: MethodCall, _released: boolean): MethodReply {
		const args = (call.args ?? []) as DbusValue[];
		if (call.destination === BUS) {
			if (call.member === "GetNameOwner") {
				const who =
					args[0] === NM
						? this.owner
						: args[0] === WPA
							? this.clientOwner
							: null;
				if (who === null)
					throw busError(
						"org.freedesktop.DBus.Error.NameHasNoOwner",
						"no owner",
					);
				return { signature: "", body: [who] };
			}
			if (call.member === "GetConnectionUnixProcessID") {
				if (args[0] !== this.owner)
					throw busError("org.freedesktop.DBus.Error.NameHasNoOwner", "gone");
				return { signature: "", body: [this.pid] };
			}
			throw busError("org.freedesktop.DBus.Error.UnknownMethod", call.member);
		}
		if (call.destination === this.clientOwner && this.clientOwner !== null)
			return this.clientCall(call, args);
		if (call.destination !== this.owner || this.owner === null)
			throw busError("org.freedesktop.DBus.Error.ServiceUnknown", "gone");
		if (call.interface === PROPS) return this.nmProps(call, args);
		if (call.member === "GetDevices")
			return { signature: "", body: [[...this.devices.keys()]] };
		const d = this.devices.get(call.path);
		if (!d)
			throw busError("org.freedesktop.DBus.Error.UnknownObject", call.path);
		if (call.member === "GetAppliedConnection") {
			if (args[0] !== 0) this.violations.push("applied read with flags");
			if (d.applied === null || d.state !== 100)
				throw busError(`${DEVICE}.NotActive`, "not active");
			return {
				signature: "",
				body: [cloneSettings(d.applied) as unknown as DbusValue, d.v],
			};
		}
		if (call.member === "Reapply") {
			const [settings, versionId, flags] = args as [
				Settings,
				bigint | number,
				number,
			];
			const r = this.reapply(d, settings, BigInt(versionId), flags);
			if (r === "ok") return { signature: "", body: [] };
			const [name, text] = r.split("|") as [string, string];
			throw busError(name, text);
		}
		if (call.member === "RequestScan") {
			const opts = new Map(
				((args[0] ?? []) as DbusValue[]).map(
					(p) => p as unknown as [string, DbusVariant],
				),
			);
			const ssids = (opts.get("ssids")?.value ?? []) as Uint8Array[];
			this.scans.push({ device: d.path, ssids });
			return { signature: "", body: [] };
		}
		throw busError("org.freedesktop.DBus.Error.UnknownMethod", call.member);
	}

	/** Stock `Reapply` with the BSSID change; "ok" or "<error>|<text>". */
	reapply(
		d: ModelDevice,
		settings: Settings,
		versionId: bigint,
		flags: number,
	): string {
		const record = (outcome: string) => {
			this.reapplies.push({ device: d.path, outcome, settings, versionId });
			return outcome;
		};
		if (flags !== 0x1) {
			this.violations.push(`flags ${flags}`);
			return record(`${NM}.Device.InvalidArgument|flags`);
		}
		if (!Array.isArray(settings) || settings.length === 0) {
			this.violations.push("empty connection");
			return record(`${DEVICE}.Failed|empty`);
		}
		if (versionId === 0n) this.violations.push("version id 0");
		if (d.applied === null || d.active === null)
			return record(`${DEVICE}.NotActive|not active`);
		const old = d.applied;
		const oldB = settingBssid(old);
		const newB = settingBssid(settings);
		const bssidChanged = oldB !== newB;
		// The setting diff comes first.
		if (rest(old) !== rest(settings))
			return record(`${DEVICE}.IncompatibleConnection|other settings`);
		if (bssidChanged) {
			if (!this.patched || this.stock.has(d.path) || d.kind !== "wifi")
				return record(
					`${DEVICE}.IncompatibleConnection|Can't reapply changes to '802-11-wireless' setting`,
				);
			const c = this.clientOf(d);
			const here = this.position(d);
			const ok =
				d.state === 100 &&
				(newB === null ||
					newB === here ||
					(c.state === "completed" && d.aps.some((a) => a.bssid === newB)));
			if (!ok)
				return record(`${DEVICE}.IncompatibleConnection|bssid not admitted`);
		}
		if (versionId !== 0n && versionId !== d.v)
			return record(`${DEVICE}.VersionIdMismatch|version id mismatch`);
		const changed =
			JSON.stringify([...userData(old)]) !==
				JSON.stringify([...userData(settings)]) || bssidChanged;
		if (!changed) return record("ok");
		d.applied = cloneSettings(settings);
		d.v = this.nextId();
		if (bssidChanged && d.kind === "wifi") {
			// The next BSSID reapply cancels an earlier write's roam.
			this.pendingRoams = this.pendingRoams.filter((r) => r.device !== d.path);
			const c = this.clientOf(d);
			const net = this.networkOf(d);
			if (!c.rejectSet) {
				c.networks.set(net, newB);
				if (
					newB !== null &&
					c.state === "completed" &&
					this.position(d) !== newB
				)
					this.pendingRoams.push({
						device: d.path,
						target: newB,
						network: net,
					});
			}
		}
		return record("ok");
	}

	private activeAp(d: ModelDevice): string {
		const here = this.position(d);
		return d.aps.find((a) => a.bssid === here)?.path ?? "/";
	}

	private nmProps(call: MethodCall, args: DbusValue[]): MethodReply {
		const [iface, name] = args as [string, string | undefined];
		const all = this.nmObject(call.path, iface);
		if (call.member === "GetAll")
			return {
				signature: "",
				body: [[...all].map(([k, v]) => [k, v] as DbusValue)],
			};
		if (call.member !== "Get")
			throw busError("org.freedesktop.DBus.Error.AccessDenied", "read-only");
		const v = all.get(name as string);
		if (v === undefined)
			throw busError("org.freedesktop.DBus.Error.InvalidArgs", String(name));
		return { signature: "", body: [v] };
	}

	private nmObject(path: string, iface: string): Map<string, DbusVariant> {
		const m = new Map<string, DbusVariant>();
		if (path === NM_PATH && iface === NM) {
			if (this.version !== null) m.set("Version", variant("s", this.version));
			m.set("ActiveConnections", variant("ao", [...this.actives.keys()]));
			return m;
		}
		const active = this.actives.get(path);
		if (active && iface === ACTIVE) {
			m.set("Id", variant("s", active.id));
			m.set("Type", variant("s", active.type));
			m.set("Devices", variant("ao", active.devices));
			m.set("State", variant("u", active.state));
			return m;
		}
		const d = this.devices.get(path);
		if (d && iface === DEVICE) {
			m.set("Interface", variant("s", d.iface));
			m.set(
				"DeviceType",
				variant("u", d.kind === "wifi" ? 2 : d.kind === "dummy" ? 22 : 8),
			);
			m.set("State", variant("u", d.state));
			m.set("ActiveConnection", variant("o", d.active ?? "/"));
			return m;
		}
		if (d && iface === WIRELESS && d.kind === "wifi") {
			m.set("PermHwAddress", variant("s", d.permMac));
			m.set("Mode", variant("u", d.mode ?? 2));
			m.set("LastScan", variant("x", d.lastScan ?? -1n));
			m.set("ActiveAccessPoint", variant("o", this.activeAp(d)));
			m.set(
				"AccessPoints",
				variant(
					"ao",
					d.aps.map((a) => a.path),
				),
			);
			return m;
		}
		for (const dev of this.devices.values())
			for (const a of dev.aps)
				if (a.path === path && iface === AP) {
					m.set("HwAddress", variant("s", a.bssid));
					m.set(
						"Ssid",
						variant("ay", a.ssid ?? new TextEncoder().encode("venue")),
					);
					m.set("Strength", variant("y", a.strength));
					m.set("Frequency", variant("u", a.frequency ?? 5180));
					const [flags, wpa, rsn] = a.flags ?? [1, 0, 0x188];
					m.set("Flags", variant("u", flags));
					m.set("WpaFlags", variant("u", wpa));
					m.set("RsnFlags", variant("u", rsn));
					m.set("LastSeen", variant("i", a.lastSeen));
					for (const [key, value] of Object.entries(this.apSecurity))
						if (value === null) m.delete(key);
						else m.set(key, value as never);
					return m;
				}
		throw busError("org.freedesktop.DBus.Error.UnknownObject", path);
	}

	private clientCall(call: MethodCall, args: DbusValue[]): MethodReply {
		if (call.interface === WPA_IFACE && call.member === "Reattach") {
			if (!this.clients.has(call.path))
				throw busError("org.freedesktop.DBus.Error.UnknownObject", call.path);
			this.reattaches.push(call.path);
			return { signature: "", body: [] };
		}
		if (call.interface !== PROPS || call.member !== "Get") {
			this.violations.push(`client call ${call.interface}.${call.member}`);
			throw busError("org.freedesktop.DBus.Error.AccessDenied", "no");
		}
		const [iface, name] = args as [string, string];
		if (call.path === WPA_PATH && iface === WPA && name === "Interfaces")
			return { signature: "", body: [variant("ao", [...this.clients.keys()])] };
		const c = this.clients.get(call.path);
		if (c && iface === WPA_IFACE) {
			if (name === "Ifname")
				return { signature: "", body: [variant("s", c.ifname)] };
			if (name === "State")
				return { signature: "", body: [variant("s", c.state)] };
			if (name === "Scanning")
				return { signature: "", body: [variant("b", c.scanning)] };
			if (name === "Networks")
				return { signature: "", body: [variant("ao", [...c.networks.keys()])] };
			if (name === "CurrentNetwork") {
				const current = c.current ?? [...c.networks.keys()][0] ?? "/";
				const after = c.afterCurrentRead;
				delete c.afterCurrentRead;
				after?.();
				return { signature: "", body: [variant("o", current)] };
			}
		}
		for (const cl of this.clients.values())
			if (
				cl.networks.has(call.path) &&
				iface === WPA_NETWORK &&
				name === "Properties"
			) {
				const b = cl.networks.get(call.path);
				const props: DbusValue[] = [["ssid", variant("s", '"venue"')]];
				if (b) props.push(["bssid", variant("s", b.toLowerCase())]);
				return { signature: "", body: [variant("a{sv}", props)] };
			}
		throw busError("org.freedesktop.DBus.Error.UnknownObject", call.path);
	}

	/** `iw dev <if> station dump` for the actuator's runner. */
	readonly iw = async (bin: string, args: string[]): Promise<string> => {
		if (
			bin !== "iw" ||
			args.length !== 4 ||
			args[0] !== "dev" ||
			args[2] !== "station" ||
			args[3] !== "dump"
		)
			throw new Error(`unexpected command ${bin} ${args.join(" ")}`);
		this.iwCalls += 1;
		this.afterIw?.();
		const entries = this.kernel.get(args[1] as string);
		if (entries === undefined) throw new Error("No such device");
		return entries
			.map((e) =>
				[
					`Station ${e.mac.toLowerCase()} (on ${args[1]})`,
					"\tinactive time:\t20 ms",
					`\tauthorized:\t${e.authorized ? "yes" : "no"}`,
					`\tassociated at [boottime]:\t${Math.floor(e.assocAt / 1000)}.${String(e.assocAt % 1000).padStart(3, "0")}s`,
					`\tTDLS peer:\t${e.tdls ? "yes" : "no"}`,
				].join("\n"),
			)
			.join("\n");
	};
	iwCalls = 0;
	afterIw: (() => void) | null = null;

	/** `/proc/<pid>/exe` as readlink shows it. */
	readonly exe = (pid: number): string | null =>
		pid === this.pid
			? `/usr/sbin/NetworkManager${this.exeReplaced ? " (deleted)" : ""}`
			: null;
}

function userDataId(profile: Settings): string {
	const v = profile
		.find(([n]) => n === "connection")?.[1]
		.find(([k]) => k === "id")?.[1];
	return typeof v?.value === "string" ? v.value : "";
}

export class FakeTransport implements DbusTransport {
	private readonly handlers = new Map<
		TransportEvent,
		Set<(p?: unknown) => void>
	>();
	connected = true;
	constructor(private readonly model: NmV1Model) {}
	async connect(): Promise<void> {
		this.connected = true;
	}
	async disconnect(): Promise<void> {
		this.connected = false;
	}
	isConnected(): boolean {
		return this.connected;
	}
	callMethod(call: MethodCall): Promise<MethodReply> {
		return new Promise<MethodReply>((resolve, reject) => {
			if (!this.connected) {
				reject(new Error("cannot call method: transport not connected"));
				return;
			}
			this.model.enqueue({ call, resolve, reject });
		});
	}
	async subscribeSignal(
		_spec: unknown,
		_listener: SignalListener,
	): Promise<Subscription> {
		throw new Error("the actuator subscribes to nothing");
	}
	on(event: TransportEvent, handler: (p?: unknown) => void): void {
		const set = this.handlers.get(event) ?? new Set();
		set.add(handler);
		this.handlers.set(event, set);
	}
	off(event: TransportEvent, handler: (p?: unknown) => void): void {
		this.handlers.get(event)?.delete(handler);
	}
	emit(event: TransportEvent): void {
		for (const h of this.handlers.get(event) ?? []) h();
	}
	subscriptionCount(): number {
		return 0;
	}
	listenerCount(event: TransportEvent): number {
		return this.handlers.get(event)?.size ?? 0;
	}
}
