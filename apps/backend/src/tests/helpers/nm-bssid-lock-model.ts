/*
  A model of NetworkManager 1.52.1 with the downstream BSSID lock patch, as far
  as the caller can see it: unique bus names, Wi-Fi devices and their access
  points, the applied connection with its version id, `Reapply` with the
  compare-and-swap, the `EXPECT_BSSID` flag and its two keys, the refusal
  reasons, `Busy`, `Results` and the `Version` probe.

  It is written from the patch's interface description, not from the caller,
  so it keeps its own literals: a caller that sends a wrong key, flag or type
  is refused here the way the daemon would refuse it.

  One caller connection is modelled exactly: its calls reach the daemon in the
  order they were sent, and replies come back in the order the daemon handled
  them. Other writers (support's pin tool, a dead backend) call `external*`
  and are handled at once, between the caller's messages.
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

const NM = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const PROPS = "org.freedesktop.DBus.Properties";
const DEVICE = "org.freedesktop.NetworkManager.Device";
const WIRELESS = "org.freedesktop.NetworkManager.Device.Wireless";
const AP = "org.freedesktop.NetworkManager.AccessPoint";
const LOCK = "org.openstreambox.NetworkManager.Device.BssidLock";
const EXPECT = "org.openstreambox.expect-bssid";
const NOT_AFTER = "org.openstreambox.not-after";
const FLAG_PRESERVE_EXTERNAL_IP = 0x1;
const FLAG_EXPECT_BSSID = 0x40000000;

export type Settings = [string, [string, DbusVariant][]][];

export interface ModelAp {
	readonly path: string;
	bssid: string;
	ssid: Uint8Array;
	strength: number;
	frequency: number;
	lastSeen: number;
}

export interface ResultEntryModel {
	readonly generation: bigint;
	readonly baseVersionId: bigint;
	readonly versionId: bigint;
	readonly activeConnection: string;
	readonly kind: "move" | "lock" | "clear" | "link-lost";
	readonly target: string;
	readonly outcome: string;
	readonly reason?: string;
	readonly lock: string;
	readonly bssid: string;
}

export interface ModelDevice {
	readonly path: string;
	iface: string;
	permMac: string;
	ifindex: number;
	state: number;
	activeConnection: string;
	apBssid: string | null;
	readonly aps: ModelAp[];
	applied: Settings;
	versionId: bigint;
	/** The supplicant is `COMPLETED` on `apBssid`. */
	completed: boolean;
	apOnPhy: boolean;
	busy: boolean;
	/** An accepted move whose supplicant work has not ended. */
	open: {
		base: bigint;
		generation: bigint;
		target: string;
		origin: string;
	} | null;
	results: ResultEntryModel[];
	readonly scans: Uint8Array[][];
}

/** A D-Bus error as the dbus-native client surfaces it. */
export function dbusError(name: string, text: string): Error {
	return new Error(`${name}: ${text}`);
}

const bssidBytes = (mac: string) =>
	new Uint8Array(mac.split(":").map((h) => Number.parseInt(h, 16)));
const bssidText = (bytes: Uint8Array) =>
	[...bytes]
		.map((b) => b.toString(16).padStart(2, "0").toUpperCase())
		.join(":");
const sameMac = (a: string | null | undefined, b: string | null | undefined) =>
	a != null && b != null && a.toLowerCase() === b.toLowerCase();

function getSetting(s: Settings, name: string) {
	return s.find(([n]) => n === name)?.[1];
}
function getProp(s: Settings, setting: string, key: string) {
	return getSetting(s, setting)?.find(([k]) => k === key)?.[1];
}
export function appliedBssid(s: Settings): string | null {
	const v = getProp(s, "802-11-wireless", "bssid");
	return v && v.value instanceof Uint8Array ? bssidText(v.value) : null;
}
export function appliedUserData(s: Settings): Map<string, string> {
	const v = getProp(s, "user", "data");
	const out = new Map<string, string>();
	if (v?.signature === "a{ss}" && Array.isArray(v.value))
		for (const pair of v.value as DbusValue[])
			if (Array.isArray(pair)) out.set(String(pair[0]), String(pair[1]));
	return out;
}
function cloneSettings(s: Settings): Settings {
	return s.map(([n, props]) => [n, props.map(([k, v]) => [k, v])]);
}
function withoutLockKeys(s: Settings): Settings {
	const data = appliedUserData(s);
	data.delete(EXPECT);
	data.delete(NOT_AFTER);
	const out = cloneSettings(s).filter(([n]) => n !== "user");
	if (data.size > 0)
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
function withBssid(s: Settings, bssid: string | null): Settings {
	return cloneSettings(s).map(([n, props]) => {
		if (n !== "802-11-wireless") return [n, props];
		const rest = props.filter(([k]) => k !== "bssid");
		return [
			n,
			bssid === null
				? rest
				: [...rest, ["bssid", variant("ay", bssidBytes(bssid))]],
		];
	});
}

export function storedProfile(ssid = "venue"): Settings {
	return [
		[
			"connection",
			[
				["id", variant("s", ssid)],
				["uuid", variant("s", "5f1c1f2e-6b0c-4d0e-9f53-2f8d7c1a0b11")],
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
		[
			"ipv4",
			[
				["method", variant("s", "auto")],
				["address-data", variant("aa{sv}", [])],
			],
		],
	];
}

interface Inbound {
	readonly call: MethodCall;
	readonly resolve: (r: MethodReply) => void;
	readonly reject: (e: unknown) => void;
}

export class NmBssidLockModel {
	/** CLOCK_BOOTTIME in ms, as both the daemon and the caller read it. */
	now = 100_000;
	owner: string | null = ":1.7";
	/** The daemon's process id and its start time, as `/proc` shows them. */
	pid = 812;
	processStarts = new Map<number, string>([[812, "4711"]]);
	/** `Version`: 1 patched pair, 0 stock supplicant, null stock daemon. */
	version: 0 | 1 | null = 1;
	readonly devices = new Map<string, ModelDevice>();
	/** Every call the caller's connection made, in order. */
	readonly calls: MethodCall[] = [];
	/** Protocol misuse a real daemon would not flag but the caller must never do. */
	readonly violations: string[] = [];
	/** Messages wait here while `paused`; otherwise they are handled at once. */
	paused = false;
	readonly inbox: Inbound[] = [];
	/** Members whose next reply is lost after the daemon handled the call. */
	readonly loseReplyOf = new Set<string>();
	/** Called after each handled caller message, to interleave events. */
	afterEach: ((call: MethodCall) => void) | null = null;
	private ownerCounter = 7;
	private versionCounter = 0n;
	private apCounter = 0;
	private acCounter = 0;
	readonly transport: FakeTransport;

	constructor() {
		this.transport = new FakeTransport(this);
	}

	addDevice(opts: {
		path: string;
		iface: string;
		permMac: string;
		ifindex: number;
		aps: { bssid: string; strength?: number; frequency?: number }[];
		on: string | null;
		ssid?: string;
	}): ModelDevice {
		const ssid = new TextEncoder().encode(opts.ssid ?? "venue");
		const dev: ModelDevice = {
			path: opts.path,
			iface: opts.iface,
			permMac: opts.permMac,
			ifindex: opts.ifindex,
			state: 100,
			activeConnection: this.newActiveConnection(),
			apBssid: opts.on,
			aps: opts.aps.map((a) => ({
				path: `${NM_PATH}/AccessPoint/${++this.apCounter}`,
				bssid: a.bssid,
				ssid,
				strength: a.strength ?? 70,
				frequency: a.frequency ?? 5180,
				lastSeen: Math.floor(this.now / 1000),
			})),
			applied: storedProfile(opts.ssid ?? "venue"),
			versionId: this.nextVersion(),
			completed: opts.on !== null,
			apOnPhy: false,
			busy: false,
			open: null,
			results: [],
			scans: [],
		};
		this.devices.set(dev.path, dev);
		return dev;
	}

	device(path: string): ModelDevice {
		const d = this.devices.get(path);
		if (!d) throw new Error(`no device ${path}`);
		return d;
	}

	/** sysfs `ifindex` of a name, as the caller reads it. */
	sysfsIfindex(ifname: string): number | null {
		for (const d of this.devices.values())
			if (d.iface === ifname) return d.ifindex;
		return null;
	}

	private nextVersion(): bigint {
		this.versionCounter += 1n;
		return this.versionCounter;
	}
	private newActiveConnection(): string {
		return `${NM_PATH}/ActiveConnection/${++this.acCounter}`;
	}

	// ── events from outside the caller ─────────────────────────────────────────

	/** The supplicant roams by itself: no version bump. Only unlocked. */
	selfRoam(path: string, bssid: string): void {
		const d = this.device(path);
		if (appliedBssid(d.applied) !== null)
			throw new Error("a locked radio does not roam by itself");
		d.apBssid = bssid;
	}

	/** Link loss: the supplicant's own clear, published `link-lost`; the marker stays. */
	linkLost(path: string): void {
		const d = this.device(path);
		d.apBssid = null;
		d.completed = false;
		const lock = appliedBssid(d.applied);
		if (lock === null) return;
		const base = d.versionId;
		d.applied = withBssid(d.applied, null);
		d.versionId = this.nextVersion();
		this.publish(d, {
			generation: d.versionId,
			baseVersionId: base,
			versionId: d.versionId,
			activeConnection: d.activeConnection,
			kind: "link-lost",
			target: "",
			outcome: "cleared",
			lock: "",
			bssid: "",
		});
	}

	rejoin(path: string, bssid: string): void {
		const d = this.device(path);
		d.apBssid = bssid;
		d.completed = true;
	}

	/** A user Connect or autoconnect: a new activation from the stored profile. */
	reactivate(path: string): void {
		const d = this.device(path);
		d.activeConnection = this.newActiveConnection();
		d.applied = storedProfile();
		d.versionId = this.nextVersion();
		d.open = null;
		d.busy = false;
	}

	/**
	 * A daemon restart: a new unique name, ids from 0 again, no lock, marker
	 * or results. Device paths are kept, the worst case for a caller
	 * that would trust a path alone.
	 */
	restart(): void {
		this.owner = `:1.${++this.ownerCounter * 10}`;
		this.newProcess();
		this.versionCounter = 0n;
		for (const d of this.devices.values()) {
			d.activeConnection = this.newActiveConnection();
			d.applied = storedProfile();
			d.versionId = this.nextVersion();
			d.results = [];
			d.busy = false;
			d.open = null;
		}
	}

	/**
	 * The bus itself restarts and hands NetworkManager's new process the same
	 * unique name; the caller's connection drops and comes back.
	 */
	busRestart(): void {
		const name = this.owner;
		this.restart();
		this.owner = name;
		this.transport.bounce();
	}

	private newProcess(): void {
		this.pid += 1;
		this.processStarts.set(this.pid, String(4711 + this.pid));
	}

	/** The open move's supplicant work ends; the lock follows where it ended. */
	finishMove(
		path: string,
		outcome: "moved" | "not-moved" | "failed" | "aborted" | "ap-on-phy",
		reason?: string,
	): void {
		const d = this.device(path);
		const op = d.open;
		if (!op) throw new Error("no open operation");
		let lock: string | null;
		switch (outcome) {
			case "moved":
				d.apBssid = op.target;
				lock = op.target;
				break;
			case "not-moved":
				lock = op.origin;
				break;
			case "ap-on-phy":
				lock = null;
				break;
			default:
				lock = d.completed ? d.apBssid : null;
		}
		if (!sameMac(appliedBssid(d.applied), lock)) {
			d.applied = withBssid(d.applied, lock);
			d.versionId = this.nextVersion();
		}
		d.open = null;
		this.publish(d, {
			generation: op.generation,
			baseVersionId: op.base,
			versionId: d.versionId,
			activeConnection: d.activeConnection,
			kind: "move",
			target: op.target,
			outcome,
			...(reason === undefined ? {} : { reason }),
			lock: lock ?? "",
			bssid: d.apBssid ?? "",
		});
		d.busy = false;
	}

	/** Another writer's reapply, handled at once (support's pin, a dead backend). */
	externalReapply(
		path: string,
		settings: Settings,
		versionId: bigint,
		flags: number,
	): { ok: true } | { ok: false; error: Error } {
		try {
			this.reapply(this.device(path), settings, versionId, flags, false);
			return { ok: true };
		} catch (e) {
			return { ok: false, error: e as Error };
		}
	}

	private publish(d: ModelDevice, e: ResultEntryModel): void {
		d.results.push(e);
		if (d.results.length > 16) d.results.shift();
	}

	// ── the caller's connection ─────────────────────────────────────────────────

	enqueue(entry: Inbound): void {
		this.calls.push(entry.call);
		this.inbox.push(entry);
		if (!this.paused) this.pump();
	}

	/** Handle every waiting message in order. */
	pump(): void {
		while (this.inbox.length > 0) {
			const next = this.inbox.shift() as Inbound;
			this.handleOne(next);
		}
	}

	/** Handle the first `n` waiting messages in order. */
	deliver(n = 1): void {
		for (let i = 0; i < n && this.inbox.length > 0; i++)
			this.handleOne(this.inbox.shift() as Inbound);
	}

	private handleOne(m: Inbound): void {
		let reply: MethodReply | undefined;
		let error: unknown;
		try {
			reply = this.handle(m.call);
		} catch (e) {
			error = e;
		}
		const lose = this.loseReplyOf.has(m.call.member);
		if (lose) this.loseReplyOf.delete(m.call.member);
		if (lose)
			m.reject(
				dbusError(
					"org.freedesktop.DBus.Error.NoReply",
					"Did not receive a reply",
				),
			);
		else if (error !== undefined) m.reject(error);
		else m.resolve(reply as MethodReply);
		this.afterEach?.(m.call);
	}

	private handle(call: MethodCall): MethodReply {
		if (call.destination === "org.freedesktop.DBus") {
			if (call.member === "GetConnectionUnixProcessID") {
				if (this.owner === null || call.args?.[0] !== this.owner)
					throw dbusError(
						"org.freedesktop.DBus.Error.NameHasNoOwner",
						"no such name",
					);
				return { signature: "u", body: [this.pid] };
			}
			if (call.member === "GetNameOwner" && call.args?.[0] === NM) {
				if (this.owner === null)
					throw dbusError(
						"org.freedesktop.DBus.Error.NameHasNoOwner",
						"no owner",
					);
				return { signature: "s", body: [this.owner] };
			}
			throw dbusError("org.freedesktop.DBus.Error.UnknownMethod", call.member);
		}
		if (this.owner === null || call.destination !== this.owner)
			throw dbusError(
				"org.freedesktop.DBus.Error.ServiceUnknown",
				`The name ${call.destination} was not provided by any .service files`,
			);
		if (call.path === NM_PATH && call.interface === NM) {
			if (call.member === "GetDevices")
				return { signature: "ao", body: [[...this.devices.keys()]] };
		}
		if (call.interface === PROPS) return this.properties(call);
		const d = this.devices.get(call.path);
		if (d && call.interface === DEVICE) {
			if (call.member === "GetAppliedConnection") {
				if (call.signature !== "u" || call.args?.[0] !== 0)
					this.violations.push("GetAppliedConnection flags");
				if (d.state !== 100)
					throw dbusError(`${DEVICE}.NotActive`, "not active");
				return {
					signature: "a{sa{sv}}t",
					body: [cloneSettings(d.applied) as DbusValue, d.versionId],
				};
			}
			if (call.member === "Reapply") {
				if (call.signature !== "a{sa{sv}}tu")
					throw dbusError("org.freedesktop.DBus.Error.InvalidArgs", "sig");
				const [settings, versionId, flags] = call.args as [
					Settings,
					bigint,
					number,
				];
				this.reapply(d, settings, versionId, flags, true);
				return { signature: "", body: [] };
			}
		}
		if (d && call.interface === WIRELESS && call.member === "RequestScan") {
			const opts = (call.args?.[0] ?? []) as [string, DbusVariant][];
			const ssids = opts.find(([k]) => k === "ssids")?.[1];
			if (ssids?.signature !== "aay")
				this.violations.push("RequestScan without ssids");
			d.scans.push((ssids?.value ?? []) as Uint8Array[]);
			return { signature: "", body: [] };
		}
		this.violations.push(`unknown member ${call.interface}.${call.member}`);
		throw dbusError(
			"org.freedesktop.DBus.Error.UnknownMethod",
			`${call.interface}.${call.member}`,
		);
	}

	private properties(call: MethodCall): MethodReply {
		const [iface, name] = (call.args ?? []) as [string, string?];
		const all = this.propsOf(call.path, iface);
		if (all === null)
			throw dbusError(
				"org.freedesktop.DBus.Error.UnknownInterface",
				`No such interface '${iface}'`,
			);
		if (call.member === "GetAll")
			return { signature: "a{sv}", body: [Object.entries(all)] };
		if (call.member === "Get") {
			const v = all[name as string];
			if (!v)
				throw dbusError(
					"org.freedesktop.DBus.Error.UnknownProperty",
					`${name}`,
				);
			return { signature: "v", body: [v] };
		}
		this.violations.push(`properties member ${call.member}`);
		throw dbusError("org.freedesktop.DBus.Error.UnknownMethod", call.member);
	}

	private propsOf(
		path: string,
		iface: string,
	): Record<string, DbusVariant> | null {
		const d = this.devices.get(path);
		if (d && iface === DEVICE)
			return {
				Interface: variant("s", d.iface),
				State: variant("u", d.state),
				ActiveConnection: variant("o", d.activeConnection),
				DeviceType: variant("u", 2),
			};
		if (d && iface === WIRELESS) {
			const ap = d.aps.find((a) => sameMac(a.bssid, d.apBssid));
			return {
				PermHwAddress: variant("s", d.permMac.toUpperCase()),
				ActiveAccessPoint: variant("o", ap ? ap.path : "/"),
				AccessPoints: variant(
					"ao",
					d.aps.map((a) => a.path),
				),
			};
		}
		if (d && iface === LOCK) {
			if (this.version === null) return null;
			return {
				Version: variant("u", this.version),
				Busy: variant("b", d.busy),
				Results: variant(
					"aa{sv}",
					d.results.map((e) => {
						const out: [string, DbusVariant][] = [
							["generation", variant("t", e.generation)],
							["base-version-id", variant("t", e.baseVersionId)],
							["version-id", variant("t", e.versionId)],
							["active-connection", variant("o", e.activeConnection)],
							["kind", variant("s", e.kind)],
							["target", variant("s", e.target)],
							["outcome", variant("s", e.outcome)],
							["lock", variant("s", e.lock)],
							["bssid", variant("s", e.bssid)],
						];
						if (e.reason) out.push(["reason", variant("s", e.reason)]);
						return out;
					}),
				),
			};
		}
		for (const dev of this.devices.values()) {
			const ap = dev.aps.find((a) => a.path === path);
			if (ap && iface === AP)
				return {
					HwAddress: variant("s", ap.bssid),
					Ssid: variant("ay", ap.ssid),
					Strength: variant("y", ap.strength),
					Frequency: variant("u", ap.frequency),
					LastSeen: variant("i", ap.lastSeen),
					Flags: variant("u", 1),
					WpaFlags: variant("u", 0),
					RsnFlags: variant("u", 0x188),
				};
		}
		return null;
	}

	/** Receipt, admission and the patch's checks; every refusal before any change. */
	private reapply(
		d: ModelDevice,
		settings: Settings,
		versionId: bigint,
		flags: number,
		fromCaller: boolean,
	): void {
		const refuse = (reason: string): never => {
			throw dbusError(
				`${DEVICE}.IncompatibleConnection`,
				`bssid-reapply: ${reason}: refused`,
			);
		};
		if (fromCaller) {
			if (versionId === 0n) this.violations.push("version id 0");
			if (settings.length === 0) this.violations.push("empty connection");
			if ((flags & FLAG_PRESERVE_EXTERNAL_IP) === 0)
				this.violations.push("no PRESERVE_EXTERNAL_IP");
		}
		const known = FLAG_PRESERVE_EXTERNAL_IP | FLAG_EXPECT_BSSID;
		const flagged = (flags & FLAG_EXPECT_BSSID) !== 0;
		if (this.version === null && flagged)
			throw dbusError(`${DEVICE}.Failed`, "Invalid flags");
		if ((flags & ~known) !== 0)
			throw dbusError(`${DEVICE}.Failed`, "Invalid flags");
		const data = appliedUserData(settings);
		const expect = data.get(EXPECT);
		const notAfterText = data.get(NOT_AFTER);
		if (flagged && expect === undefined)
			throw dbusError(`${NM}.Settings.InvalidArgument`, "flag without key");
		if (!flagged && (expect !== undefined || notAfterText !== undefined))
			throw dbusError(`${NM}.Settings.InvalidArgument`, "key without flag");
		if (
			expect !== undefined &&
			!/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(expect)
		)
			throw dbusError(`${NM}.Settings.InvalidArgument`, "bad expect-bssid");
		if (notAfterText !== undefined && !/^\d+$/.test(notAfterText))
			throw dbusError(`${NM}.Settings.InvalidArgument`, "bad not-after");
		const wanted = appliedBssid(settings);
		const current = appliedBssid(d.applied);
		const changes =
			!sameMac(wanted, current) && !(wanted === null && current === null);
		if (flagged && !changes)
			throw dbusError(`${NM}.Settings.InvalidArgument`, "flag without change");
		if (fromCaller && !changes) this.violations.push("no-change reapply");
		if (changes) {
			if (this.version === null)
				throw dbusError(
					`${DEVICE}.IncompatibleConnection`,
					"Can't reapply changes to '802-11-wireless.bssid'",
				);
			if (d.busy || d.open) refuse("busy");
			if (this.version === 0) refuse("supplicant-unsupported");
			if (d.state !== 100) refuse("not-activated");
			if (wanted !== null) {
				if (!d.aps.some((a) => sameMac(a.bssid, wanted)))
					refuse("target-unknown");
				if (d.apOnPhy) refuse("ap-on-phy");
			}
			const expectAt = expect ?? (wanted !== null ? d.apBssid : null);
			if (expectAt != null && !sameMac(expectAt, d.apBssid))
				refuse("expect-mismatch");
			if (wanted === null && flagged && !d.completed) refuse("expect-mismatch");
			if (notAfterText !== undefined && this.now > Number(notAfterText))
				refuse("expired");
		}
		if (versionId !== 0n && versionId !== d.versionId)
			throw dbusError(`${DEVICE}.VersionIdMismatch`, "version id mismatch");
		// Accepted: commit, with the patch's two keys stripped.
		const base = d.versionId;
		d.applied = withoutLockKeys(settings);
		d.versionId = this.nextVersion();
		if (!changes) return;
		const origin = d.apBssid ?? "";
		const kind =
			wanted === null ? "clear" : sameMac(wanted, d.apBssid) ? "lock" : "move";
		if (kind === "move") {
			d.busy = true;
			d.open = {
				base,
				generation: d.versionId,
				target: wanted as string,
				origin,
			};
			return;
		}
		this.publish(d, {
			generation: d.versionId,
			baseVersionId: base,
			versionId: d.versionId,
			activeConnection: d.activeConnection,
			kind,
			target: wanted ?? "",
			outcome: kind === "lock" ? "locked" : "cleared",
			lock: wanted ?? "",
			bssid: d.apBssid ?? "",
		});
	}
}

/** The caller's one connection to the bus, ordered, as the model sees it. */
export class FakeTransport implements DbusTransport {
	private readonly handlers = new Map<
		TransportEvent,
		Set<(p?: unknown) => void>
	>();
	connected = true;
	constructor(private readonly model: NmBssidLockModel) {}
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
		throw new Error("the caller subscribes to nothing");
	}
	on(event: TransportEvent, handler: (p?: unknown) => void): void {
		const set = this.handlers.get(event) ?? new Set();
		set.add(handler);
		this.handlers.set(event, set);
	}
	off(event: TransportEvent, handler: (p?: unknown) => void): void {
		this.handlers.get(event)?.delete(handler);
	}
	subscriptionCount(): number {
		return 0;
	}
	/** Drop the connection: waiting calls are lost, then it comes back. */
	bounce(): void {
		const waiting = this.model.inbox.splice(0);
		for (const m of waiting) m.reject(new Error("bus connection ended"));
		for (const h of this.handlers.get("disconnected") ?? []) h();
		for (const h of this.handlers.get("reconnected") ?? []) h();
	}
	listenerCount(event: TransportEvent): number {
		return this.handlers.get(event)?.size ?? 0;
	}
}

export { bssidBytes, bssidText, cloneSettings, getProp, withBssid };
