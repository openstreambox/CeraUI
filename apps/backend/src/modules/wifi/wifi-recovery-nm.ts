import {
	createDbusTransport,
	type DbusTransport,
	type DbusValue,
	isVariant,
	type MethodCall,
	type SignalEvent,
} from "@ceralive/modem-control/transport";
import { logger } from "../../helpers/logger.ts";
import { getms } from "../../helpers/time.ts";
import { readNetdevWitness } from "../network/netdev-lifetime.ts";
import { SAFE_IFNAME_RE } from "../network/safe-ifname.ts";
import { isDeviceLocked } from "../network/state/device-lock.ts";
import { runIw } from "./regdomain.ts";
import { wifiAdapterLockKeyForDeviceId } from "./wifi-adapter-lock.ts";
import { getPersistedWifiAdapterMode } from "./wifi-adapter-mode-intent.ts";
import {
	getWifiInterfaceByIfname,
	wifiScanInFlightForDevice,
} from "./wifi-connections.ts";
import { canHotspot, isApMode, isHotspotActive } from "./wifi-hotspot-types.ts";
import { wifiInterfaceReaders } from "./wifi-interface-creation.ts";
import { isWifiModeTargetPending } from "./wifi-interfaces.ts";
import { wifiRadioIdentity } from "./wifi-radio-identity.ts";
import { wifiRecoveryBootMs } from "./wifi-recovery-budget.ts";
import {
	NM_WIFI_ACTIVATED,
	NM_WIFI_DISCONNECTED,
	type RecoveryRadio,
	type RecoveryScanPort,
	type RecoverySnapshot,
} from "./wifi-recovery-scan.ts";

const NM = "org.freedesktop.NetworkManager";
const ROOT = "/org/freedesktop/NetworkManager";
const DEVICE = `${NM}.Device`;
const WIRELESS = `${DEVICE}.Wireless`;
const SETTINGS = `${NM}.Settings.Connection`;
const DBUS = "org.freedesktop.DBus";
const PROPERTIES = `${DBUS}.Properties`;
const SUPPLICANT = "fi.w1.wpa_supplicant1";
const NM_DEVICE_WIFI = 2;
const NM_DEVICE_WIFI_P2P = 30;
const NM_MODE_INFRA = 2;
const NM_REASON_USER_REQUESTED = 39;
const NM_REASON_CONNECTION_REMOVED = 38;
// Device.Wireless reports loss of the AP as SUPPLICANT_TIMEOUT or SSID_NOT_FOUND.
const LINK_LOSS_REASONS = new Set([8, 11, 53]);
const RECENT_SCAN_MS = 5_000;
const NM_DEVICE_PATH = /^\/org\/freedesktop\/NetworkManager\/Devices\/\d+$/;
const NM_SETTINGS_PATH = /^\/org\/freedesktop\/NetworkManager\/Settings\/\d+$/;
const NM_AP_PATH = /^\/org\/freedesktop\/NetworkManager\/AccessPoint\/\d+$/;
const NM_OWNER = /^:[0-9]+\.[0-9]+$/;
const REFUSAL_MESSAGE =
	/^(?:org\.freedesktop\.NetworkManager\.[\w.]+|org\.freedesktop\.DBus\.Error\.AccessDenied):/;
const LINK_PATHS = [
	"ActiveConnection",
	"ActiveAccessPoint",
	"Ip4Config",
	"Ip6Config",
];
// NetworkManager rewrites these while a profile is in use. They are not edits.
const VOLATILE_SETTINGS = new Set([
	"connection.timestamp",
	"802-11-wireless.seen-bssids",
]);

function pairs(value: DbusValue | undefined): Map<string, DbusValue> {
	const result = new Map<string, DbusValue>();
	if (!Array.isArray(value)) return result;
	for (const pair of value) {
		if (
			Array.isArray(pair) &&
			typeof pair[0] === "string" &&
			pair[1] !== undefined
		) {
			const entry = pair[1];
			result.set(pair[0], isVariant(entry) ? entry.value : entry);
		}
	}
	return result;
}

function paths(value: DbusValue | undefined, pattern: RegExp): string[] {
	if (
		!Array.isArray(value) ||
		!value.every((path) => typeof path === "string" && pattern.test(path))
	) {
		throw new Error("Unreadable NetworkManager object list");
	}
	return value as string[];
}

function canonical(value: DbusValue): unknown {
	if (typeof value === "bigint") return `${value}n`;
	if (value instanceof Uint8Array) return [...value];
	if (Array.isArray(value)) return value.map(canonical);
	if (isVariant(value)) return [value.signature, canonical(value.value)];
	return value;
}

/** A profile's saved settings by "setting.property", without volatile ones. */
function profileContent(
	value: DbusValue | undefined,
): ReadonlyMap<string, string> {
	const content = new Map<string, string>();
	for (const [setting, properties] of pairs(value)) {
		for (const [property, entry] of pairs(properties)) {
			const key = `${setting}.${property}`;
			if (!VOLATILE_SETTINGS.has(key))
				content.set(key, JSON.stringify(canonical(entry)));
		}
	}
	return content;
}

function changedSettings(
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): string[] {
	return [...new Set([...before.keys(), ...after.keys()])]
		.filter((key) => before.get(key) !== after.get(key))
		.sort();
}

function livePath(value: DbusValue | undefined): value is string {
	return typeof value === "string" && value.startsWith("/") && value !== "/";
}

function usableInfrastructure(link: ReadonlyMap<string, DbusValue>): boolean {
	return (
		link.get("State") === NM_WIFI_ACTIVATED &&
		link.get("Mode") === NM_MODE_INFRA &&
		livePath(link.get("ActiveConnection")) &&
		livePath(link.get("ActiveAccessPoint")) &&
		(livePath(link.get("Ip4Config")) || livePath(link.get("Ip6Config")))
	);
}

/** An activation of a saved profile on one radio, and the profile's content then. */
interface ProfileProof {
	readonly active: string;
	readonly profile: string;
	readonly content: ReadonlyMap<string, string>;
	invalidated: boolean;
	/** NetworkManager reported an update that has not been compared yet. */
	updated: boolean;
}

interface KernelRadio {
	readonly incarnation: string;
	readonly ifindex: number;
}

function kernelRadio(ifname: string): KernelRadio | undefined {
	const witness = readNetdevWitness(ifname);
	return witness.node !== undefined && witness.ifindex !== undefined
		? {
				incarnation: `${witness.ifindex}/${witness.node}`,
				ifindex: witness.ifindex,
			}
		: undefined;
}

function phyHasNoSibling(ifname: string): boolean {
	const net = "/sys/class/net";
	const phyPath = (name: string) => `${net}/${name}/phy80211`;
	try {
		const phy = wifiInterfaceReaders.realpath(phyPath(ifname));
		for (const name of wifiInterfaceReaders.readdir(net)) {
			if (name === ifname) continue;
			try {
				if (wifiInterfaceReaders.realpath(phyPath(name)) === phy) return false;
			} catch (error) {
				if (
					!(
						error instanceof Error &&
						"code" in error &&
						error.code === "ENOENT"
					)
				)
					return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

function reserved(ifname: string): boolean {
	const row = getWifiInterfaceByIfname(ifname);
	if (!row || isWifiModeTargetPending(row)) return true;
	const identity = wifiRadioIdentity.state.rows.get(ifname);
	const owner = wifiAdapterLockKeyForDeviceId(row.id);
	if (
		!owner ||
		identity?.classification !== "verified" ||
		identity.row !== row ||
		isDeviceLocked(owner) ||
		wifiScanInFlightForDevice(row.id)
	)
		return true;
	const mode = getPersistedWifiAdapterMode(owner);
	return (
		mode === "hotspot" ||
		mode === "hybrid" ||
		isApMode(row) ||
		isHotspotActive(row) ||
		(canHotspot(row) && row.hotspot.transition !== undefined)
	);
}

/** Require a managed netdev on this phy. An idle NM P2P device may coexist. */
function isolatedStation(
	dump: string,
	radio: string,
	index: number,
	p2pIdle: boolean,
): boolean {
	const phys = dump.split(/^phy#\d+\s*$/m);
	const own = phys.find((phy) =>
		phy.split("\n").some((line) => line.trim() === `Interface ${radio}`),
	);
	if (!own) return false;
	const legs = own
		.split(/^\s*(?:Interface \S+|Unnamed\/non-netdev interface)\s*$/m)
		.slice(1);
	const managed = legs.filter((leg) => /^\s*type managed\s*$/m.test(leg));
	return (
		managed.length === 1 &&
		new RegExp(`^\\s*ifindex ${index}\\s*$`, "m").test(managed[0] ?? "") &&
		(legs.length === 1 ||
			(legs.length === 2 &&
				p2pIdle &&
				legs.some((leg) => /^\s*type P2P-device\s*$/im.test(leg))))
	);
}

export interface RecoveryNmDeps {
	readonly open: () => DbusTransport;
	readonly now: () => number;
	readonly bootMs: () => number;
	readonly kernelRadio: (ifname: string) => KernelRadio | undefined;
	readonly reserved: (ifname: string) => boolean;
	readonly iwDev: () => Promise<string>;
	readonly phyHasNoSibling?: (ifname: string) => boolean;
}

export function createWifiRecoveryNm(busAddress: string, wake: () => void) {
	return new WifiRecoveryNm(
		{
			open: () =>
				createDbusTransport({ busAddress, reconnect: { enabled: false } }),
			now: getms,
			bootMs: wifiRecoveryBootMs,
			kernelRadio,
			reserved,
			iwDev: () => runIw(["dev"]),
		},
		wake,
	);
}

/** Reads the device and profile paths from a single NM bus owner. */
export class WifiRecoveryNm implements RecoveryScanPort {
	private bus: DbusTransport | undefined;
	private owner: string | undefined;
	private revision = 0;
	private intent = 0;
	private activations = 0;
	private stopped = false;
	private readonly losses = new Map<string, number>();
	private readonly linkProperties = new Map<string, Map<string, DbusValue>>();
	private readonly usableActivations = new Set<string>();
	private readonly wifiPaths = new Set<string>();
	/** Profiles signalled while a read is in progress, cleared when it ends. */
	private readonly profileEdits = new Set<string>();
	private readsInFlight = 0;
	private readonly profilesByRadio = new Map<string, ProfileProof>();
	private p2pIdle: ReadonlySet<string> = new Set();

	constructor(
		private readonly deps: RecoveryNmDeps,
		private readonly wake: () => void = () => undefined,
	) {}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.close();
	}

	private async close() {
		const bus = this.bus;
		this.bus = undefined;
		this.owner = undefined;
		this.losses.clear();
		this.linkProperties.clear();
		this.usableActivations.clear();
		this.wifiPaths.clear();
		this.profileEdits.clear();
		this.profilesByRadio.clear();
		this.intent++;
		bus?.off("disconnected", this.wake);
		await bus?.disconnect();
	}

	private async connect(): Promise<void> {
		if (this.bus?.isConnected()) return;
		if (this.stopped) throw new Error("Wi-Fi recovery observer stopped");
		await this.close();
		if (this.stopped) throw new Error("Wi-Fi recovery observer stopped");
		const bus = this.deps.open();
		this.bus = bus;
		try {
			await bus.connect();
			bus.on("disconnected", this.wake);
			await Promise.all([
				bus.subscribeSignal(
					{ interface: DBUS, member: "NameOwnerChanged", sender: DBUS },
					(event) => {
						if (event.body[0] === NM) {
							this.revision++;
							this.wake();
						}
					},
				),
				bus.subscribeSignal(
					{ interface: DEVICE, member: "StateChanged" },
					this.stateChanged,
				),
				bus.subscribeSignal(
					{ interface: SETTINGS, member: "Updated" },
					this.settingsUpdated,
				),
				bus.subscribeSignal(
					{ interface: SETTINGS, member: "Removed" },
					this.settingsRemoved,
				),
				bus.subscribeSignal(
					{ interface: PROPERTIES, member: "PropertiesChanged" },
					this.propertiesChanged,
				),
			]);
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	private readonly stateChanged = (event: SignalEvent) => {
		if (event.sender !== this.owner || !this.wifiPaths.has(event.path)) return;
		const [state, before, reason] = event.body;
		this.revision++;
		const link = this.linkProperties.get(event.path);
		if (state !== undefined) link?.set("State", state);
		if (link && state === NM_WIFI_ACTIVATED)
			this.rememberUsableActivation(event.path, link);
		if (
			reason === NM_REASON_USER_REQUESTED ||
			reason === NM_REASON_CONNECTION_REMOVED
		)
			this.intent++;
		if (before === NM_WIFI_ACTIVATED && state !== NM_WIFI_ACTIVATED) {
			const wasUsable = this.usableActivations.delete(event.path);
			for (const key of LINK_PATHS) link?.delete(key);
			if (
				wasUsable &&
				typeof reason === "number" &&
				LINK_LOSS_REASONS.has(reason)
			)
				this.losses.set(event.path, this.deps.now());
		}
		this.wake();
	};

	private settingsEvent(event: SignalEvent): boolean {
		if (event.sender !== this.owner || !NM_SETTINGS_PATH.test(event.path))
			return false;
		this.revision++;
		if (this.readsInFlight) this.profileEdits.add(event.path);
		return true;
	}

	// NetworkManager also emits Updated when it only loads a profile's secrets
	// (a settings read that asks for them, a need-auth step) and nothing was
	// edited. Mark the proof and compare the profile's content on the next read.
	private readonly settingsUpdated = (event: SignalEvent) => {
		if (!this.settingsEvent(event)) return;
		let affected = false;
		for (const proof of this.profilesByRadio.values()) {
			if (proof.profile === event.path && !proof.invalidated) {
				proof.updated = true;
				affected = true;
			}
		}
		if (affected) this.wake();
	};

	private readonly settingsRemoved = (event: SignalEvent) => {
		if (!this.settingsEvent(event)) return;
		let affected = false;
		for (const proof of this.profilesByRadio.values()) {
			if (proof.profile === event.path) {
				proof.invalidated = true;
				affected = true;
			}
		}
		if (affected) {
			this.intent++;
			this.wake();
		}
	};

	private retire(proof: ProfileProof, changed: readonly string[]) {
		if (proof.invalidated) return;
		proof.invalidated = true;
		this.intent++;
		logger.info(
			`Wi-Fi recovery profile proof retired (${changed.join(", ") || "profile unreadable"})`,
		);
	}

	private async readContent(owner: string, profile: string) {
		return profileContent(
			await this.call({
				destination: owner,
				path: profile,
				interface: SETTINGS,
				member: "GetSettings",
			}),
		);
	}

	/** Compares each profile reported as updated with its content when proven. */
	private async verifyUpdates(owner: string): Promise<void> {
		for (const proof of [...this.profilesByRadio.values()]) {
			if (!proof.updated || proof.invalidated) continue;
			proof.updated = false;
			const content = await this.readContent(owner, proof.profile).catch(
				() => undefined,
			);
			if (!content) this.retire(proof, []);
			else {
				const changed = changedSettings(proof.content, content);
				if (changed.length) this.retire(proof, changed);
			}
		}
	}

	private readonly propertiesChanged = (event: SignalEvent) => {
		if (event.sender !== this.owner) return;
		const changed = pairs(event.body[1]);
		const invalidated = event.body[2];
		const link = this.linkProperties.get(event.path);
		if (link && (event.body[0] === DEVICE || event.body[0] === WIRELESS)) {
			for (const key of ["Mode", ...LINK_PATHS]) {
				const value = changed.get(key);
				if (value !== undefined) link.set(key, value);
				if (Array.isArray(invalidated) && invalidated.includes(key))
					link.delete(key);
			}
			this.rememberUsableActivation(event.path, link);
		}
		if (
			event.path === ROOT &&
			["WirelessEnabled", "WirelessHardwareEnabled", "NetworkingEnabled"].some(
				(key) => changed.has(key),
			)
		) {
			this.intent++;
			this.revision++;
			this.wake();
		}
		if (event.path === ROOT && changed.has("Devices")) {
			this.revision++;
			this.wake();
		}
		if (
			this.wifiPaths.has(event.path) &&
			[
				"Managed",
				"Autoconnect",
				"ActiveConnection",
				"Ip4Config",
				"Ip6Config",
				"ActiveAccessPoint",
				"Mode",
				"LastScan",
			].some(
				(key) =>
					changed.has(key) ||
					(Array.isArray(invalidated) && invalidated.includes(key)),
			)
		) {
			this.revision++;
			if (
				changed.get("Autoconnect") === false ||
				changed.get("Managed") === false
			)
				this.intent++;
			this.wake();
		}
	};

	private rememberUsableActivation(
		path: string,
		link: ReadonlyMap<string, DbusValue>,
	) {
		if (this.usableActivations.has(path) || !usableInfrastructure(link)) return;
		this.usableActivations.add(path);
		this.losses.delete(path);
		this.activations++;
	}

	private async call(call: MethodCall): Promise<DbusValue | undefined> {
		if (!this.bus?.isConnected())
			throw new Error("Wi-Fi recovery bus unavailable");
		return (await this.bus.callMethod({ timeoutMs: 1_000, ...call })).body[0];
	}

	private async properties(destination: string, path: string, iface: string) {
		return pairs(
			await this.call({
				destination,
				path,
				interface: PROPERTIES,
				member: "GetAll",
				signature: "s",
				args: [iface],
			}),
		);
	}

	async read(): Promise<RecoverySnapshot> {
		// A profile signal from here on may be an edit that a first proof read
		// below already sees. Signals outside reads are not kept.
		this.readsInFlight++;
		try {
			return await this.readState();
		} finally {
			if (--this.readsInFlight === 0) this.profileEdits.clear();
		}
	}

	private async readState(): Promise<RecoverySnapshot> {
		await this.connect();
		const owner = await this.call({
			destination: DBUS,
			path: "/org/freedesktop/DBus",
			interface: DBUS,
			member: "GetNameOwner",
			signature: "s",
			args: [NM],
		});
		if (typeof owner !== "string" || !NM_OWNER.test(owner))
			throw new Error("No NetworkManager owner");
		if (owner !== this.owner) {
			this.losses.clear();
			this.linkProperties.clear();
			this.usableActivations.clear();
			this.wifiPaths.clear();
			this.profileEdits.clear();
			this.profilesByRadio.clear();
			this.owner = owner;
		}
		// Settle reported updates first, so a changed profile retires its proof
		// and moves intent before this read takes its numbers.
		await this.verifyUpdates(owner);
		const observedAt = this.deps.now();
		const { revision, intent, activations } = this;
		const manager = await this.properties(owner, ROOT, NM);
		const enabled =
			manager.get("NetworkingEnabled") === true &&
			manager.get("WirelessEnabled") === true &&
			manager.get("WirelessHardwareEnabled") === true;
		const devices = await Promise.all(
			paths(manager.get("Devices"), NM_DEVICE_PATH).map(async (path) => ({
				path,
				props: await this.properties(owner, path, DEVICE),
			})),
		);
		const wifi = devices.filter(
			({ props }) => props.get("DeviceType") === NM_DEVICE_WIFI,
		);
		const p2p = devices.filter(
			({ props }) => props.get("DeviceType") === NM_DEVICE_WIFI_P2P,
		);
		this.wifiPaths.clear();
		for (const { path } of [...wifi, ...p2p]) this.wifiPaths.add(path);
		for (const path of this.losses.keys()) {
			if (!this.wifiPaths.has(path)) this.losses.delete(path);
		}
		const radios = await Promise.all(
			wifi.map(({ path, props }) =>
				this.readRadio(owner, path, props, revision),
			),
		);
		for (const path of this.linkProperties.keys()) {
			if (!this.wifiPaths.has(path)) {
				this.linkProperties.delete(path);
				this.usableActivations.delete(path);
			}
		}
		for (const path of this.profilesByRadio.keys()) {
			if (!this.wifiPaths.has(path)) this.profilesByRadio.delete(path);
		}
		const p2pIdle = new Set<string>();
		for (const { props } of p2p) {
			const ifname = props.get("Interface");
			if (
				typeof ifname === "string" &&
				props.get("State") === NM_WIFI_DISCONNECTED &&
				props.get("ActiveConnection") === "/"
			)
				p2pIdle.add(ifname);
		}
		this.p2pIdle = p2pIdle;
		return {
			owner,
			observedAt,
			enabled,
			intent,
			revision,
			activations,
			radios,
		};
	}

	private async readRadio(
		owner: string,
		path: string,
		props: Map<string, DbusValue>,
		revision: number,
	): Promise<RecoveryRadio> {
		const ifname = props.get("Interface");
		if (typeof ifname !== "string" || !SAFE_IFNAME_RE.test(ifname))
			throw new Error("Unreadable Wi-Fi interface");
		const kernel = this.deps.kernelRadio(ifname);
		if (!kernel) throw new Error("Unreadable Wi-Fi lifetime");
		const wireless = await this.properties(owner, path, WIRELESS);
		const state = props.get("State");
		const scan = wireless.get("LastScan");
		const lastScan =
			typeof scan === "bigint" || typeof scan === "number" ? Number(scan) : NaN;
		if (
			typeof state !== "number" ||
			state < 10 ||
			state > 120 ||
			state % 10 !== 0 ||
			!Number.isSafeInteger(lastScan) ||
			lastScan < -1
		)
			throw new Error("Unreadable Wi-Fi state");
		const active = props.get("ActiveConnection");
		const link = new Map<string, DbusValue>([["State", state]]);
		for (const key of ["Mode", ...LINK_PATHS]) {
			const value = props.get(key) ?? wireless.get(key);
			if (value !== undefined) link.set(key, value);
		}
		const usable = usableInfrastructure(link);
		if (revision === this.revision) {
			this.linkProperties.set(path, link);
			if (state !== NM_WIFI_ACTIVATED) this.usableActivations.delete(path);
			this.rememberUsableActivation(path, link);
		}
		const connection =
			usable && livePath(active)
				? (await this.properties(owner, active, `${NM}.Connection.Active`)).get(
						"Connection",
					)
				: undefined;
		let profile: string | undefined;
		if (
			livePath(active) &&
			typeof connection === "string" &&
			NM_SETTINGS_PATH.test(connection)
		) {
			const previous = this.profilesByRadio.get(path);
			if (previous?.active !== active) {
				const content = await this.readContent(owner, connection).catch(
					() => undefined,
				);
				// A signal that arrives before the content is read may be an edit
				// this read cannot compare with anything. Retire that activation.
				const invalidated = !content || this.profileEdits.has(connection);
				this.profilesByRadio.set(path, {
					active,
					profile: connection,
					content: content ?? new Map(),
					invalidated,
					updated: false,
				});
				if (!invalidated) profile = connection;
			} else if (!previous.invalidated && previous.profile === connection) {
				profile = connection;
			}
		}
		return {
			path,
			ifname,
			incarnation: kernel.incarnation,
			state,
			usable,
			lastScan,
			lossAt: this.losses.get(path),
			profile,
			autoconnect:
				props.get("Managed") === true && props.get("Autoconnect") === true,
			idleStation:
				state === NM_WIFI_DISCONNECTED &&
				active === "/" &&
				wireless.get("Mode") === NM_MODE_INFRA &&
				wireless.get("ActiveAccessPoint") === "/",
		};
	}

	async eligibleProfiles(
		snapshot: RecoverySnapshot,
		profiles: ReadonlyMap<string, string>,
	): Promise<ReadonlySet<string>> {
		const eligible = await Promise.all(
			snapshot.radios.map(async (radio) => {
				const path = profiles.get(radio.path);
				if (!path) return undefined;
				try {
					const raw = await this.call({
						destination: snapshot.owner,
						path,
						interface: SETTINGS,
						member: "GetSettings",
					});
					const settings = pairs(raw);
					const connection = pairs(settings.get("connection"));
					const mode = pairs(settings.get("802-11-wireless")).get("mode");
					const autoconnect = connection.get("autoconnect");
					const interfaceName = connection.get("interface-name");
					const props = await this.properties(snapshot.owner, path, SETTINGS);
					const proof = this.profilesByRadio.get(radio.path);
					if (proof?.profile === path) {
						const changed = changedSettings(proof.content, profileContent(raw));
						if (changed.length) this.retire(proof, changed);
					}
					return proof?.profile === path &&
						!proof.invalidated &&
						props.get("Unsaved") === false &&
						connection.get("type") === "802-11-wireless" &&
						(mode === "infrastructure" || mode === undefined) &&
						(interfaceName === undefined ||
							interfaceName === "" ||
							interfaceName === radio.ifname) &&
						(autoconnect === true || autoconnect === undefined)
						? radio.path
						: undefined;
				} catch {
					return undefined;
				}
			}),
		);
		return new Set(eligible.filter((path) => path !== undefined));
	}

	async phyIdle(
		_snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<boolean> {
		const kernel = this.deps.kernelRadio(radio.ifname);
		return (
			kernel?.incarnation === radio.incarnation &&
			!this.deps.reserved(radio.ifname) &&
			isolatedStation(
				await this.deps.iwDev(),
				radio.ifname,
				kernel.ifindex,
				this.p2pIdle.has(`p2p-dev-${radio.ifname}`),
			)
		);
	}

	private async supplicantIdle(radio: RecoveryRadio): Promise<boolean> {
		const path = await this.call({
			destination: SUPPLICANT,
			path: "/fi/w1/wpa_supplicant1",
			interface: SUPPLICANT,
			member: "GetInterface",
			signature: "s",
			args: [radio.ifname],
		});
		if (!livePath(path)) return false;
		const scanning = await this.call({
			destination: SUPPLICANT,
			path,
			interface: PROPERTIES,
			member: "Get",
			signature: "ss",
			args: [`${SUPPLICANT}.Interface`, "Scanning"],
		});
		return (
			scanning !== undefined && isVariant(scanning) && scanning.value === false
		);
	}

	async scanIdle(
		_snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<boolean> {
		const age = this.deps.bootMs() - radio.lastScan;
		return (
			(radio.lastScan === -1 || age >= RECENT_SCAN_MS) &&
			(await this.supplicantIdle(radio))
		);
	}

	async observeCompletion(
		_snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<boolean> {
		return this.supplicantIdle(radio);
	}

	async observeAccessPoints(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<void> {
		const result = await this.call({
			destination: snapshot.owner,
			path: radio.path,
			interface: WIRELESS,
			member: "GetAllAccessPoints",
		});
		const aps = paths(result, NM_AP_PATH);
		// Bound the diagnostic independently of the scan policy on crowded bands.
		if (aps.length > 32) return;
		const seen = await Promise.all(
			aps.map(async (path) =>
				(await this.properties(snapshot.owner, path, `${NM}.AccessPoint`)).get(
					"LastSeen",
				),
			),
		);
		const newest = Math.max(
			-1,
			...seen.filter((value) => typeof value === "number"),
		);
		logger.info(
			`Wi-Fi recovery scan observed newest AP LastSeen on ${radio.ifname} at ${newest}`,
		);
	}

	current(snapshot: RecoverySnapshot, radio: RecoveryRadio): boolean {
		return (
			!this.stopped &&
			this.bus?.isConnected() === true &&
			snapshot.owner === this.owner &&
			snapshot.revision === this.revision &&
			snapshot.intent === this.intent &&
			this.deps.kernelRadio(radio.ifname)?.incarnation === radio.incarnation &&
			!this.deps.reserved(radio.ifname) &&
			// A named kernel-only AP can appear after the asynchronous iw dump.
			(this.deps.phyHasNoSibling ?? phyHasNoSibling)(radio.ifname)
		);
	}

	async request(
		snapshot: RecoverySnapshot,
		radio: RecoveryRadio,
	): Promise<"accepted" | "refused" | "unknown"> {
		try {
			await this.call({
				destination: snapshot.owner,
				path: radio.path,
				interface: WIRELESS,
				member: "RequestScan",
				signature: "a{sv}",
				args: [[]],
			});
			return "accepted";
		} catch (error) {
			// Transport deadlines and disconnects leave delivery unknown. Keep
			// the slot outstanding until this radio shows a completed scan.
			return error instanceof Error &&
				(REFUSAL_MESSAGE.test(`${error.name}:`) ||
					REFUSAL_MESSAGE.test(error.message))
				? "refused"
				: "unknown";
		}
	}
}
