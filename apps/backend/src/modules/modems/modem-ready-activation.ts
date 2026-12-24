import { logger } from "../../helpers/logger.ts";
import { getNetworkInterfaces } from "../network/network-interfaces.ts";
import { nmConnect, nmConnGetFields } from "../network/network-manager.ts";
import {
	clearRecoveryLog,
	noteRecoveryLeaseRefusal,
} from "./automatic-recovery-log.ts";
import { automaticActivationReady } from "./cellular-preparation.ts";
import {
	readModemNmDeviceProp,
	resolveModemNmDeviceForConnection,
} from "./modem-nm-device.ts";
import {
	isUsbModem,
	type ModemId,
	readModemRegistrationState,
	readReadyModemSim,
	resolveLateModemConfig,
	settleModemSimSwap,
} from "./modem-registration.ts";
import {
	getModem,
	getModemIds,
	modemRegistrationToken,
	setModem,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import {
	backgroundModemRefusal,
	withBackgroundModemLease,
	withJournaledModemMutation,
} from "./mutation-lease.ts";
import { captureModemState } from "./mutation-rollback.ts";

interface ActivationIntent {
	state: "pending" | "consumed";
	/**
	 * Park and re-arm (gsm-sim-swap.ts) finished for this registration. Kept
	 * apart from `state`: the first activation can be consumed while the settle
	 * still waits for a lease, a SIM read or a store.
	 */
	swapSettled: boolean;
	/** Settle attempts that did not finish, for spacing the next one. */
	swapAttempts: number;
	/** Earliest next settle attempt (`deps.now()` time base). */
	swapRetryAt: number;
	/** The device was seen up on another SIM's profile (logged once). */
	takeoverNoticed: boolean;
	simReadable: boolean;
	lateConfigPending: boolean;
	lateConfigRunning: boolean;
	/** When this registration appeared (`deps.now()` time base). */
	armedAt: number;
	/**
	 * With the device at rest, ModemManager reads the modem disabled, or still
	 * connected, since then, poll after poll.
	 */
	stuck?: { readonly state: "disabled" | "connected"; readonly since: number };
	/** Registered with the device at rest since then, waiting to be dialled. */
	restingSince?: number;
}

export interface ModemReadyActivationDeps {
	readonly now: () => number;
	readonly stableKey: typeof modemStableKeyForId;
	readonly readRegistration: typeof readModemRegistrationState;
	readonly resolveDevice: typeof resolveModemNmDeviceForConnection;
	readonly readDevice: typeof readModemNmDeviceProp;
	readonly readAutoconnect: (uuid: string) => Promise<string | undefined>;
	readonly readProfileSimId: (uuid: string) => Promise<string | undefined>;
	/** NetworkManager has had this profile up before, also before a reboot. */
	readonly everConnected: (uuid: string) => Promise<boolean>;
	readonly automaticReady: typeof automaticActivationReady;
	readonly connect: typeof nmConnect;
	/** The takeover's lease: it replaces an active bearer, so it is journaled. */
	readonly journaled: typeof withJournaledModemMutation;
	/** The modem's descriptor state, the takeover's journaled pre-state. */
	readonly captureState: typeof captureModemState;
	readonly sleep: (ms: number) => Promise<void>;
	readonly settleSwap: typeof settleModemSimSwap;
	/**
	 * The lease of a dial that takes nothing down: same-modem exclusion that
	 * never refuses a Stream Start.
	 */
	readonly backgroundMutate: typeof withBackgroundModemLease;
	readonly readSim: typeof readReadyModemSim;
	readonly isUsb: typeof isUsbModem;
	readonly resolveConfig: typeof resolveLateModemConfig;
}

const defaultDeps: ModemReadyActivationDeps = {
	now: () => performance.now(),
	stableKey: modemStableKeyForId,
	readRegistration: readModemRegistrationState,
	resolveDevice: resolveModemNmDeviceForConnection,
	readDevice: readModemNmDeviceProp,
	readAutoconnect: async (uuid) =>
		(await nmConnGetFields(uuid, ["connection.autoconnect"] as const))?.[0],
	readProfileSimId: async (uuid) =>
		(await nmConnGetFields(uuid, ["gsm.sim-id"] as const))?.[0],
	// NetworkManager stamps a profile when it comes up, and writes 0 for one
	// that was tried and never did.
	everConnected: async (uuid) =>
		Number(
			(await nmConnGetFields(uuid, ["connection.timestamp"] as const))?.[0],
		) > 0,
	automaticReady: automaticActivationReady,
	connect: nmConnect,
	journaled: withJournaledModemMutation,
	captureState: captureModemState,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	settleSwap: settleModemSimSwap,
	backgroundMutate: withBackgroundModemLease,
	readSim: readReadyModemSim,
	isUsb: isUsbModem,
	resolveConfig: resolveLateModemConfig,
};

let deps = defaultDeps;
const intents = new Map<ModemId, ActivationIntent>();
interface DialStamp {
	/** When the dial started (`deps.now()` time base). */
	readonly at: number;
	/** The profile dialled, where the caller names it. */
	readonly uuid: string | undefined;
	/** NetworkManager reported this dial's activation as successful. */
	connected: boolean;
	/** Registrations in a row that appeared within COOLDOWN_MS of a dial. */
	readonly quickReturns: number;
}
// Physical identities outlive MM indices and authoritative remove/re-add edges.
const lastDispatch = new Map<string, DialStamp>();
/*
  WAIT BEFORE THE FIRST ACTIVATION OF A NEW REGISTRATION.

  The first activation waits COOLDOWN_MS after the start of the last dial on
  the same physical modem, so a modem that drops off USB because of a dial is
  not dialled again on every re-enumeration.

  When that last dial connected, the modem was usable after it, so a module
  that restarted afterwards (a firmware reset, an attach refusal it recovered
  from) waits RETURN_DELAYS_MS instead: 30 s, then 60, 120, 240 and 300 s for
  each further registration that appears within COOLDOWN_MS of the previous
  dial. A modem that drops seconds after every connected dial (for example a
  brownout once it transmits) is back at 300 s after four quick returns, and
  stays there while it keeps returning that fast. A registration that appears
  COOLDOWN_MS or more after the last dial starts the ladder again.

  A failed dial, a dial whose outcome is unknown (nmcli timed out, a
  dead-bearer reconnect) and a takeover keep COOLDOWN_MS. A dial of another
  profile says nothing about this one: a SIM put in after one that did not work
  waits RETURN_DELAYS_MS too.
*/
const COOLDOWN_MS = 300_000;
const RETURN_DELAYS_MS = [
	30_000,
	60_000,
	120_000,
	240_000,
	COOLDOWN_MS,
] as const;

/** Stamp a dial; a first activation passes its registration's arm time. */
function stampDial(
	key: string,
	uuid: string | undefined,
	armedAt?: number,
): DialStamp {
	const previous = lastDispatch.get(key);
	const quickReturns =
		previous === undefined
			? 0
			: armedAt === undefined
				? previous.quickReturns
				: armedAt - previous.at < COOLDOWN_MS
					? previous.quickReturns + 1
					: 0;
	const stamp = { at: deps.now(), uuid, connected: false, quickReturns };
	lastDispatch.set(key, stamp);
	return stamp;
}

function activationCooldown(
	key: string,
	uuid: string,
	takeover: boolean,
): number {
	const previous = lastDispatch.get(key);
	const failed =
		previous?.connected !== true &&
		(previous?.uuid === undefined || previous.uuid === uuid);
	if (takeover || previous === undefined || failed) return COOLDOWN_MS;
	return (
		RETURN_DELAYS_MS[
			Math.min(previous.quickReturns, RETURN_DELAYS_MS.length - 1)
		] ?? COOLDOWN_MS
	);
}

/*
  REDIAL A PREPARED AUTOMATIC PROFILE AFTER IT DROPS.

  Automatic carrier profiles are demoted to `connection.autoconnect=no` by
  cellular preparation, so NetworkManager never brings them back by itself.
  The one-shot intent above dials them once per ModemManager object; without
  this, a bearer that drops later (cell loss, network detach, a settings save
  that reactivated it) stayed down until the modem re-enumerated or the
  backend restarted.

  A profile preparation owns qualifies: autoconnect is "no" AND the preparation
  grant still matches this SIM, modem and USB generation.

  So does one NetworkManager keeps up itself (autoconnect "yes": hand-entered
  APNs, and modems, firmware or carriers without a prepared profile) once it
  has left it at rest on a registered modem. It gives a profile two tries. A
  drop spends one, the try that follows without coverage the other; so do two
  quick refusals after power-on. It then rests 300 s and does not look again
  when the modem registers. A try that meets a modem still hanging up has no
  network to take an automatic APN from, and that ends its tries for good. An
  activation somebody asks for runs all the same and lengthens neither. Only a
  profile it has had up before is dialled: one that never worked is left to its
  schedule, and one that somebody took down (reason 39) stays down.

  - The device must read NetworkManager state 30 (disconnected) with the modem
    registered on two polls at least REDIAL_DWELL_MS apart, so a transient
    state between NetworkManager's own steps never triggers a dial.
  - Dials per physical modem are spaced 30, 60, 120, 240, then 300 s apart,
    counted from the last dial of any kind (the first-activation cooldown uses
    the same clock). The spacing resets once the link has stayed connected for
    REDIAL_STABLE_MS.
  - After REDIAL_TAIL_AFTER dials in a row that did not connect the spacing
    becomes REDIAL_TAIL_MS (30 min): a SIM whose plan has lapsed or whose APN
    is wrong is not dialled every five minutes forever. A dial that connected
    never counts towards it, however soon the link dropped again, also when it
    took longer than the 45 s nmcli waits for it.
  - A modem that comes back from no coverage starts over: the half hour ends,
    and where the link had been up before the gap, so does the spacing. A drive
    through tunnels is not a SIM that does not work.
  - The count belongs to the profile, not to the port: another SIM in the same
    modem starts its own. Any dial that connects ends the half hour, also a
    first activation or the one a settings save makes.
  - A profile CeraUI itself took down (a network scan, a dead-bearer reconnect
    whose `up` never went out, a save that ended without a dial of its own) is
    owed a dial (`oweModemDial`), whoever keeps it up otherwise: NetworkManager
    takes that `down` for the operator's wish and stops autoconnecting the
    profile until somebody activates it. It needs
    no dwell, only the spacing. One dial is enough where NetworkManager
    autoconnects the profile, also a failed one: it lifts that block. Without
    autoconnect the dials go on until the profile is up.
  - ModemManager may still report a stale bearer as `connected` after
    NetworkManager tore the device down; that counts like `registered`.
  - So does `disabled`, where a failed enable or module restart can leave a
    modem: without autoconnect nothing else enables it again, the dial does.
    The first activation dials a modem in either state too, after
    REDIAL_DWELL_MS in it: NetworkManager enables a new modem itself once, and
    a stale bearer can be on its way out.
  - Each dial runs under the modem's background lease
    (`withBackgroundModemLease`), rechecked after it is taken: it excludes
    other mutations of this modem but never refuses a Stream Start, and it
    does not begin while a stream is being launched.
  - A failed dial raises the modem's data-call warning once; repeated failures
    do not re-broadcast it.
*/
const REDIAL_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const;
const REDIAL_TAIL_AFTER = 5;
const REDIAL_TAIL_MS = 1_800_000;
const REDIAL_DWELL_MS = 20_000;
const REDIAL_STABLE_MS = 300_000;
/**
 * How long a registered modem's device may rest before the row says that its
 * data connection did not start. NetworkManager dials a profile it autoconnects
 * at once, and after a refusal it rests 300 s between tries; a profile
 * preparation still has to finish gets longer.
 */
const NOT_STARTED_MS = 60_000;
const NOT_STARTED_PREPARING_MS = 180_000;

interface RedialState {
	/** The profile these dials were for. */
	readonly uuid: string;
	/** Dials since the link last stayed connected for REDIAL_STABLE_MS. */
	dials: number;
	/** The dials among them, the latest in a row, that did not connect. */
	failures: number;
	/** The link was up since the modem last had no coverage. */
	wasUp?: boolean;
	disconnectedSince?: number;
	connectedSince?: number;
	/** Registered with the device at rest since then, whoever dials it. */
	restingSince?: number;
}
const redials = new Map<string, RedialState>();
interface OwedDial {
	readonly uuid: string;
	readonly wasUp: boolean;
	/** Off when the connection turns out to be down on request. */
	readonly unlessTakenDown?: true;
}
/** Profiles CeraUI took down and has not brought back, by stable key. */
const owedDials = new Map<string, OwedDial>();

export function setModemReadyActivationDepsForTest(
	overrides: Partial<ModemReadyActivationDeps> | null,
): void {
	deps = overrides === null ? defaultDeps : { ...defaultDeps, ...overrides };
	intents.clear();
	lastDispatch.clear();
	redials.clear();
	owedDials.clear();
}

/**
 * The shared per-modem clock for dials and reconnects (first activation,
 * redial, dead-bearer reconnect), in this module's monotonic time base.
 */
export function lastModemDialAt(key: string): number | undefined {
	return lastDispatch.get(key)?.at;
}
export function noteModemDial(key: string, uuid?: string): void {
	stampDial(key, uuid);
}
/**
 * CeraUI takes this profile down: the redial brings it back. Where nobody could
 * tell that it was up (`wasUp` false), only one that autoconnects is dialled:
 * any other may be down because the operator took it down. A dial still owed
 * from a time when it was known to be up stays known.
 */
export function oweModemDial(key: string, uuid: string, wasUp = true): void {
	const owed = owedDials.get(key);
	owedDials.set(key, {
		uuid,
		wasUp: wasUp || (owed?.uuid === uuid && owed.wasUp),
	});
}
/**
 * CeraUI changed what this profile connects with, so one that NetworkManager
 * gave up is worth another dial. One that was taken down on request stays down;
 * the redial asks for that, and asks again while it gets no answer. After
 * CeraUI's own take-down the answer is the same, but that dial is owed already.
 */
export function oweModemDialAfterChange(key: string, uuid: string): void {
	if (owedDials.get(key)?.uuid === uuid) return;
	owedDials.set(key, { uuid, wasUp: false, unlessTakenDown: true });
}
/**
 * The dial `seen` stands for has been made, or the profile is up again. One
 * that came to be owed after `seen` was looked up stays owed.
 */
function settleOwedDial(
	key: string,
	uuid: string,
	seen: OwedDial | undefined,
): void {
	if (seen?.uuid === uuid && owedDials.get(key) === seen) owedDials.delete(key);
}
/**
 * The modem's own profile was already up when CeraUI took it down, so there is
 * no first activation left to wait for: bringing it back is the redial's.
 */
export function endModemFirstActivation(id: ModemId): void {
	const intent = intents.get(id);
	if (intent?.state === "pending") consumeActivation(id, intent);
}
/** The dial last noted for this modem ended with its connection up. */
export function noteModemDialConnected(key: string): void {
	const stamp = lastDispatch.get(key);
	if (stamp) stamp.connected = true;
	const state = redials.get(key);
	if (state === undefined) return;
	state.failures = 0;
	state.wasUp = true;
}
export function modemDialClock(): number {
	return deps.now();
}

/** Called only after a genuinely new registry entry has been installed. */
export function armModemReadyActivation(id: ModemId): void {
	intents.set(id, {
		state: "pending",
		swapSettled: false,
		swapAttempts: 0,
		swapRetryAt: 0,
		takeoverNoticed: false,
		simReadable: false,
		lateConfigPending: false,
		lateConfigRunning: false,
		armedAt: deps.now(),
	});
}

export function forgetModemReadyActivation(id: ModemId): void {
	intents.delete(id);
}

function isPending(id: ModemId, intent: ActivationIntent): boolean {
	return intents.get(id) === intent && intent.state === "pending";
}

function consumeActivation(id: ModemId, intent: ActivationIntent): void {
	intent.state = "consumed";
	clearRecoveryLog("first_activation", id);
}

async function resolveMissingConfig(
	id: ModemId,
	intent: ActivationIntent,
): Promise<boolean> {
	const modem = getModem(id);
	if (
		!modem ||
		modem.config !== undefined ||
		modem.inhibit ||
		modem.is_scanning ||
		intent.lateConfigRunning
	)
		return false;

	// Claim before the first await: overlapping polls share this readable edge.
	intent.lateConfigRunning = true;
	try {
		const sim = await deps.readSim(id);
		if (!isPending(id, intent)) return false;
		if (sim === undefined) return false;
		if (sim === "unreadable") {
			intent.simReadable = false;
			return false;
		}
		if (!intent.simReadable) intent.lateConfigPending = true;
		intent.simReadable = true;
		if (!intent.lateConfigPending) return false;
		const key = deps.stableKey(id);
		if (!key) return false;
		const current = (): boolean =>
			isPending(id, intent) &&
			deps.stableKey(id) === key &&
			getModem(id)?.config === undefined &&
			getModem(id)?.inhibit !== true &&
			getModem(id)?.is_scanning !== true;
		const result = await deps.resolveConfig(id, key, sim, current);
		if (!isPending(id, intent)) return false;
		intent.lateConfigPending = result === "pending";
		return result === "resolved";
	} finally {
		intent.lateConfigRunning = false;
	}
}

/**
 * Never this activation's to dial. Where CeraUI took the profile down and the
 * modem registered anew since, waiting on would hold up the redial that owes it.
 */
async function leaveOwedDial(
	id: ModemId,
	intent: ActivationIntent,
	uuid: string,
): Promise<void> {
	const key = deps.stableKey(id);
	if (
		key !== undefined &&
		(await redialReason(id, key, uuid)) === "owed" &&
		isPending(id, intent) &&
		getModem(id)?.config?.conn === uuid
	)
		consumeActivation(id, intent);
}

/**
 * NM success is terminal even while MM still reports connected/searching.
 * Accept only a whole numeric state, optionally followed by nmcli's label.
 */
async function readReadiness(
	id: ModemId,
	intent: ActivationIntent,
	uuid: string,
): Promise<"connected" | "ready" | "takeover" | undefined> {
	const device = await deps.resolveDevice(uuid);
	if (device === undefined) {
		delete intent.restingSince;
		delete intent.stuck;
		return undefined;
	}
	const key = deps.stableKey(id);
	const owed = key === undefined ? undefined : owedDials.get(key);
	const fields = await deps.readDevice(device, "GENERAL.STATE");
	const raw = singleDeviceValue(fields);
	const code = raw?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
	if (!isPending(id, intent) || getModem(id)?.config?.conn !== uuid)
		return undefined;
	if (code !== "30") {
		delete intent.restingSince;
		delete intent.stuck;
	}
	let takeover = false;
	if (code === "100") {
		const active = await activeProfile(device);
		const carrier = await carriesAnotherSim(id, active, uuid);
		if (
			carrier === undefined ||
			!isPending(id, intent) ||
			getModem(id)?.config?.conn !== uuid
		)
			return undefined;
		takeover = carrier;
		if (takeover && !intent.takeoverNoticed) {
			// Once per registration: the takeover can wait out the dial cooldown
			// or a busy lease over many polls.
			intent.takeoverNoticed = true;
			logger.warn(
				"modem is up on a profile for another SIM; a switch to its own is pending",
				{ module: "modems", id },
			);
		}
		if (!takeover) {
			consumeActivation(id, intent);
			// It is up. A disconnect from here on is somebody's wish. Another
			// profile of the same SIM does not bring this one back.
			if (key !== undefined && active === uuid.toLowerCase())
				settleOwedDial(key, uuid, owed);
			return "connected";
		}
	} else if (code !== "30") return undefined;
	const registration = await deps.readRegistration(id);
	// NetworkManager enables a new modem once. One that stays disabled after
	// that never registers; the dial enables it again. And ModemManager can hold
	// on to a bearer NetworkManager has let go of, and then never says registered.
	if (takeover || (registration !== "disabled" && registration !== "connected"))
		delete intent.stuck;
	else if (intent.stuck?.state !== registration)
		intent.stuck = { state: registration, since: deps.now() };
	if (registration !== "registered" || takeover) delete intent.restingSince;
	else intent.restingSince ??= deps.now();
	const staysStuck =
		intent.stuck !== undefined &&
		deps.now() - intent.stuck.since >= REDIAL_DWELL_MS;
	// The bearer another SIM's profile holds makes ModemManager say connected.
	if (
		registration !== "registered" &&
		!staysStuck &&
		!(takeover && registration === "connected")
	) {
		// The bearer CeraUI took down itself needs no wait.
		if (registration === "connected") await leaveOwedDial(id, intent, uuid);
		return undefined;
	}
	if (
		(await deps.readAutoconnect(uuid))?.trim() !== "yes" &&
		!(await deps.automaticReady(uuid))
	) {
		if (!takeover) await leaveOwedDial(id, intent, uuid);
		return undefined;
	}
	const modem = getModem(id);
	return isPending(id, intent) &&
		modem?.config?.conn === uuid &&
		!modem.inhibit &&
		!modem.is_scanning
		? takeover
			? "takeover"
			: "ready"
		: undefined;
}

/** The UUID of the profile the device is up on, "" for none, or undefined. */
async function activeProfile(device: string): Promise<string | undefined> {
	return singleDeviceValue(
		await deps.readDevice(device, "GENERAL.CON-UUID"),
	)?.toLowerCase();
}

/**
 * Is the device up on a profile bound to a SIM other than the modem's own?
 *
 * NetworkManager can bring up another SIM's profile while the modem has not
 * reported its SIM yet (gsm-sim-swap.ts). Only positive evidence counts: the
 * active profile is not ours, names a SIM id, and that id differs from the
 * modem's ICCID. A profile without a SIM id, the same SIM or an unknown modem
 * ICCID leaves the connection alone, as before. A read that failed answers
 * undefined: the intent stays pending and the next poll reads again, because
 * consuming it would leave another SIM's bearer up for the registration.
 */
async function carriesAnotherSim(
	id: ModemId,
	active: string | undefined,
	uuid: string,
): Promise<boolean | undefined> {
	if (active === undefined) return undefined;
	if (active === "" || active === uuid.toLowerCase()) return false;
	const iccid = getModem(id)?.iccid?.trim();
	if (!iccid) return false;
	const activeSim = (await deps.readProfileSimId(active))?.trim();
	if (activeSim === undefined) return undefined;
	return activeSim !== "" && activeSim !== iccid;
}

function redialDelay({ dials, failures }: RedialState): number {
	if (failures >= REDIAL_TAIL_AFTER) return REDIAL_TAIL_MS;
	return (
		REDIAL_DELAYS_MS[Math.min(dials, REDIAL_DELAYS_MS.length - 1)] ?? 300_000
	);
}

/** `disabled`: a failed enable left it there, and the dial enables it again. */
const dialableForRedial = (state: string | undefined): boolean =>
	state === "registered" || state === "connected" || state === "disabled";
/** Read, enabled and on no network. An unreadable modem says nothing. */
const outOfCoverage = (state: string | undefined): boolean =>
	state === "searching" || state === "enabled";

/**
 * The one value a device property read returned. The reader drops nmcli's
 * single trailing newline; anything other than exactly one entry (a blank
 * record, two values) stays ambiguous.
 */
export function singleDeviceValue(
	fields: readonly string[] | undefined,
): string | undefined {
	return fields?.length === 1 ? fields[0]?.trim() : undefined;
}

/** NetworkManager's device state reason: a disconnect someone asked for. */
export const NM_REASON_USER_REQUESTED = "39";

/** NetworkManager's code for the state of the profile's device, or its reason. */
async function readDeviceCode(
	uuid: string,
	property: "GENERAL.STATE" | "GENERAL.REASON",
): Promise<string | undefined> {
	const device = await deps.resolveDevice(uuid);
	if (device === undefined) return undefined;
	const raw = singleDeviceValue(await deps.readDevice(device, property));
	return raw?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
}

const readDeviceState = (uuid: string): Promise<string | undefined> =>
	readDeviceCode(uuid, "GENERAL.STATE");

/** Read only for a connected device: is it this profile that it is up on? */
async function profileIsUp(uuid: string): Promise<boolean> {
	const device = await deps.resolveDevice(uuid);
	return (
		device !== undefined && (await activeProfile(device)) === uuid.toLowerCase()
	);
}

/** Device state reason 39, or undefined while it cannot be read. */
async function takenDownOnRequest(uuid: string): Promise<boolean | undefined> {
	const device = await deps.resolveDevice(uuid);
	if (device === undefined) return undefined;
	const fields = await deps.readDevice(device, "GENERAL.REASON");
	const code = singleDeviceValue(fields)?.match(/^(\d+)(?: |$)/)?.[1];
	return code === undefined ? undefined : code === "39";
}

function redialEligible(id: ModemId, uuid: string, key: string): boolean {
	const modem = getModem(id);
	const intent = intents.get(id);
	return (
		(intent === undefined || intent.state === "consumed") &&
		deps.stableKey(id) === key &&
		modem?.config?.conn === uuid &&
		!modem.inhibit &&
		!modem.is_scanning
	);
}

/** NetworkManager keeps this profile up, had it up, and let it go itself. */
async function leftAtRest(uuid: string): Promise<boolean> {
	const reason = await readDeviceCode(uuid, "GENERAL.REASON");
	return (
		reason !== undefined &&
		reason !== NM_REASON_USER_REQUESTED &&
		(await deps.everConnected(uuid))
	);
}

/**
 * Why the redial may dial this profile: preparation owns it, CeraUI took it
 * down itself, or NetworkManager has left it at rest. An automatic profile with
 * autoconnect off and no live grant is left to preparation in every case.
 */
async function redialReason(
	id: ModemId,
	key: string,
	uuid: string,
): Promise<"prepared" | "owed" | "owed-once" | "left at rest" | undefined> {
	const autoconnect = (await deps.readAutoconnect(uuid))?.trim();
	if (autoconnect === "no" && (await deps.automaticReady(uuid)))
		return "prepared";
	const owed = owedDials.get(key);
	if (owed?.uuid !== uuid)
		return autoconnect === "yes" && (await leftAtRest(uuid))
			? "left at rest"
			: undefined;
	if (autoconnect === "yes") {
		if (!owed.unlessTakenDown) return "owed-once";
		const takenDown = await takenDownOnRequest(uuid);
		if (takenDown === true) settleOwedDial(key, uuid, owed);
		return takenDown === false ? "owed-once" : undefined;
	}
	return autoconnect === "no" &&
		owed.wasUp &&
		getModem(id)?.config?.autoconfig === false
		? "owed"
		: undefined;
}

/**
 * Nobody here dials this profile, and its modem rests while registered: say so
 * on the row. A hand-entered profile with autoconnect off is meant to rest.
 */
async function noteNotStarted(
	id: ModemId,
	uuid: string,
	restingMs: number,
	configured: ModemId[],
): Promise<void> {
	if (restingMs < NOT_STARTED_MS) return;
	if (getModem(id)?.data_connection_failed === true) return;
	const autoconnect = (await deps.readAutoconnect(uuid))?.trim();
	const modem = getModem(id);
	if (modem?.config?.conn !== uuid) return;
	// ModemManager may already read it connecting or connected.
	if (modem.status?.connection !== "registered") return;
	const due =
		autoconnect === "yes" ||
		(autoconnect === "no" &&
			modem.config.autoconfig === true &&
			restingMs >= NOT_STARTED_PREPARING_MS);
	if (!due) return;
	setModem(id, { ...modem, data_connection_failed: true });
	configured.push(id);
}

/** A profile the redial answers for has dropped: dial it again, spaced out. */
async function redialAutomaticProfile(
	id: ModemId,
	configured: ModemId[],
): Promise<void> {
	const uuid = getModem(id)?.config?.conn;
	const key = deps.stableKey(id);
	if (!uuid) {
		clearRecoveryLog("ready_redial", id);
		return;
	}
	if (!key || !redialEligible(id, uuid, key)) return;
	const registration = modemRegistrationToken(id);
	const currentSample = () =>
		registration !== undefined &&
		modemRegistrationToken(id) === registration &&
		redialEligible(id, uuid, key);
	const known = redials.get(key);
	const state: RedialState =
		known?.uuid === uuid ? known : { uuid, dials: 0, failures: 0 };
	redials.set(key, state);
	const owed = owedDials.get(key);
	const code = await readDeviceState(uuid);
	const now = deps.now();
	if (code === "100") {
		// Only the profile itself settles its dial, not another one that is up.
		const back =
			(owed?.uuid === uuid || state.failures > 0) && (await profileIsUp(uuid));
		// A scan may have taken the profile down since: this reading is old then.
		if (!currentSample() || owedDials.get(key) !== owed) return;
		clearRecoveryLog("ready_redial", id);
		delete state.disconnectedSince;
		delete state.restingSince;
		if (back) {
			settleOwedDial(key, uuid, owed);
			// nmcli gave up on this dial after 45 s, NetworkManager did not.
			noteModemDialConnected(key);
		}
		state.wasUp = true;
		state.connectedSince ??= now;
		if (now - state.connectedSince >= REDIAL_STABLE_MS) {
			state.dials = 0;
			state.failures = 0;
		}
		return;
	}
	delete state.connectedSince;
	if (code !== "30") {
		// Activating, deactivating, unavailable or unreadable: not a drop to act on.
		delete state.disconnectedSince;
		delete state.restingSince;
		return;
	}
	const network = await deps.readRegistration(id);
	if (!dialableForRedial(network)) {
		delete state.disconnectedSince;
		delete state.restingSince;
		if (outOfCoverage(network)) {
			if (state.wasUp) state.dials = 0;
			state.failures = 0;
			state.wasUp = false;
		}
		return;
	}
	state.restingSince ??= now;
	const reason = await redialReason(id, key, uuid);
	if (reason === undefined || reason === "left at rest")
		await noteNotStarted(id, uuid, now - state.restingSince, configured);
	if (reason === undefined) return;
	if (reason === "prepared" || reason === "left at rest") {
		if (state.disconnectedSince === undefined) {
			state.disconnectedSince = now;
			return;
		}
		if (now - state.disconnectedSince < REDIAL_DWELL_MS) return;
	}
	const spaced = (): boolean => {
		const previous = lastDispatch.get(key)?.at;
		return (
			previous === undefined || deps.now() - previous >= redialDelay(state)
		);
	};
	if (!spaced()) return;
	const outcome = await deps.backgroundMutate(key, async () => {
		if (currentSample()) clearRecoveryLog("ready_redial", id);
		if (!redialEligible(id, uuid, key) || !spaced()) return;
		if (!dialableForRedial(await deps.readRegistration(id))) return;
		const still = await redialReason(id, key, uuid);
		if (still === undefined) return;
		// Last: NetworkManager may have brought a profile up during those reads.
		if ((await readDeviceState(uuid)) !== "30") return;
		if (!redialEligible(id, uuid, key) || !spaced()) return;
		// This lease lets a Stream Start in: none may be launching by now.
		if (backgroundModemRefusal(key) !== undefined) return;
		if (still === "owed-once") owedDials.delete(key);
		stampDial(key, uuid);
		state.dials += 1;
		state.failures += 1;
		delete state.disconnectedSince;
		const result = await deps.connect(uuid, 45);
		if (result === true) {
			noteModemDialConnected(key);
			// It is back. A disconnect from here on is somebody's wish.
			owedDials.delete(key);
		}
		const currentModem = getModem(id);
		if (
			result === false &&
			deps.stableKey(id) === key &&
			currentModem?.config?.conn === uuid &&
			currentModem.data_connection_failed !== true
		) {
			setModem(id, { ...currentModem, data_connection_failed: true });
			configured.push(id);
		}
		logger.info("automatic profile redial", {
			id,
			stableKey: key,
			reason:
				still === "prepared"
					? "prepared"
					: still === "left at rest"
						? "left at rest"
						: "owed",
			result,
			attempt: state.dials,
			nextSpacingS: redialDelay(state) / 1000,
		});
	});
	if (!outcome.ok && currentSample())
		noteRecoveryLeaseRefusal("ready_redial", id, outcome.refusal);
}

/**
 * NetworkManager device states that end an activation: unmanaged,
 * unavailable, disconnected, activated, failed. Anything else, including
 * 0 (unknown) and an unreadable state, is not settled.
 */
const SETTLED_STATES: ReadonlySet<string> = new Set([
	"10",
	"20",
	"30",
	"100",
	"120",
]);
const TAKEOVER_SETTLE_MS = 180_000;
const TAKEOVER_SETTLE_STEP_MS = 2_000;

/**
 * After a takeover dial that did not report success: wait, still under the
 * lease, until NetworkManager reports a state that ends the activation.
 * `nmcli -w` exiting does not cancel the daemon's activation, so a timeout can
 * leave it running; NetworkManager's own modem connect and IP timeouts end it
 * well within TAKEOVER_SETTLE_MS. Nothing is taken down: `nmcli conn down`
 * would block the profile's autoconnect. Answers "settled", "stale" (the
 * registration ended; the next one decides again) or "unsettled".
 */
async function settleTakeover(
	device: string,
	deadline: number,
	registered: () => boolean,
): Promise<"settled" | "stale" | "unsettled"> {
	// One state read per step on the device the dial was bound to. The deadline
	// is checked after each read and no sleep runs past it, so the wait ends at
	// most one state read after the later of the deadline and the dial's end
	// (the first read always runs, even when the dial ended past the deadline).
	for (;;) {
		if (!registered()) return "stale";
		const code = singleDeviceValue(
			await deps.readDevice(device, "GENERAL.STATE"),
		)?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
		if (!registered()) return "stale";
		if (code !== undefined && SETTLED_STATES.has(code)) return "settled";
		const left = deadline - deps.now();
		if (left <= 0) return "unsettled";
		await deps.sleep(Math.min(TAKEOVER_SETTLE_STEP_MS, left));
	}
}

/**
 * Replace another SIM's profile on this modem with its own, once per
 * registration. Unlike the plain first activation this replaces an ACTIVE
 * bearer, so it takes the journaled lease (refused while a stream is admitted
 * or forwarded, and while another mutation of this modem runs) and repeats
 * every readiness read under it. The lease is held until NetworkManager has
 * settled (settleTakeover), so a Stream Start is never admitted while the
 * bearer is still changing; an activation that does not end within
 * TAKEOVER_SETTLE_MS, counted from the device resolve before the dial,
 * journals `failed` and stays visible until acknowledged. The dial is bound
 * to that device (`ifname`), so the wait reads the device NetworkManager
 * activates. A command already running when the deadline passes is not cut
 * short, and the wait always makes one state read after a dial that did not
 * report success: the takeover ends at most one state read after the later of
 * the deadline and the dial's end. With a slow pre-dial resolve and dial this
 * can pass 180 s, for example 170 s of resolve, a 30 s dial and a 30 s read
 * end at 230 s.
 *
 * The journaled pre-state is the modem's descriptor capture with no `format`,
 * so replay on any build, including one without this change, takes the
 * generic path: the descriptor is unchanged, so it reports restored. There is
 * no restoring the previous profile: once the SIM is known NetworkManager
 * refuses to activate a profile whose SIM id differs. A failed dial is a
 * failed first activation: NetworkManager's own autoconnect (armed profile)
 * or the automatic redial below (prepared profile) brings the link back.
 * After a backend crash mid-switch that same replay clears the entry on
 * descriptor equality, so a Stream Start can be admitted while NetworkManager
 * is still bringing the new bearer up (accepted limit, see the mutation safety
 * contract). A modem positively off USB cannot be journaled: the intent is
 * consumed as before this change and the connection left alone. A USB modem
 * whose descriptor cannot be captured yet stays pending for a later poll.
 */
async function takeOver(
	id: ModemId,
	intent: ActivationIntent,
	uuid: string,
	key: string,
	cooledDown: () => boolean,
	configured: ModemId[],
): Promise<void> {
	let preState: Awaited<ReturnType<typeof deps.captureState>>;
	try {
		preState = await deps.captureState(key);
	} catch {
		return; // The bus could not be read: try again on a later poll.
	}
	if (preState === undefined) {
		// Only a modem positively off USB is given up on; otherwise try again.
		if ((await deps.isUsb(id)) !== false) return;
		if (isPending(id, intent)) consumeActivation(id, intent);
		logger.warn("modem takeover skipped: the modem is not on USB", {
			module: "modems",
			id,
		});
		return;
	}
	await deps.journaled(key, "modem-config", preState, async (mutation) => {
		const current = (): boolean =>
			isPending(id, intent) &&
			deps.stableKey(id) === key &&
			getModem(id)?.config?.conn === uuid &&
			cooledDown();
		if (!current()) return { confirmed: true, value: undefined };
		if ((await readReadiness(id, intent, uuid)) !== "takeover" || !current())
			return { confirmed: true, value: undefined };
		// The settle deadline covers the resolve and the dial too.
		const deadline = deps.now() + TAKEOVER_SETTLE_MS;
		const device = await deps.resolveDevice(uuid);
		if (device === undefined || !current())
			return { confirmed: true, value: undefined };
		await mutation.markExecuting();
		if (!current()) return { confirmed: true, value: undefined };
		// No await between consumption and dispatch; failure never rearms it.
		consumeActivation(id, intent);
		settleOwedDial(key, uuid, owedDials.get(key));
		stampDial(key, uuid, intent.armedAt);
		const result = await deps
			.connect(uuid, 45, undefined, undefined, device)
			.catch(() => false);
		if (result === true) noteModemDialConnected(key);
		const settled =
			result === true
				? "settled"
				: await settleTakeover(
						device,
						deadline,
						() => intents.get(id) === intent && deps.stableKey(id) === key,
					);
		const currentModem = getModem(id);
		if (
			result === false &&
			intents.get(id) === intent &&
			deps.stableKey(id) === key &&
			currentModem?.config?.conn === uuid
		) {
			setModem(id, { ...currentModem, data_connection_failed: true });
			configured.push(id);
		}
		logger.info("modem takeover from another SIM's profile", {
			id,
			stableKey: key,
			result,
			settled,
		});
		return settled !== "unsettled"
			? { confirmed: true, value: undefined }
			: {
					confirmed: false,
					value: undefined,
					detail: "the takeover activation did not settle",
				};
	});
}

const SWAP_RETRY_MS = [30_000, 60_000, 120_000, 240_000, 300_000] as const;

/**
 * Park and re-arm once per registration (gsm-sim-swap.ts), independently of
 * the first activation: a refused or incomplete settle is tried again on a
 * later poll, spaced out, even after the intent was consumed.
 */
async function settleSwapOnce(
	id: ModemId,
	intent: ActivationIntent,
): Promise<void> {
	if (intent.swapSettled || deps.now() < intent.swapRetryAt) return;
	if (!getModem(id)?.config?.conn) return;
	const key = deps.stableKey(id);
	if (!key) return;
	const settled = await deps.settleSwap(
		id,
		key,
		() => intents.get(id) === intent && deps.stableKey(id) === key,
	);
	if (intents.get(id) !== intent) return;
	if (settled === "done") {
		intent.swapSettled = true;
		return;
	}
	intent.swapRetryAt =
		deps.now() +
		(SWAP_RETRY_MS[Math.min(intent.swapAttempts, SWAP_RETRY_MS.length - 1)] ??
			300_000);
	intent.swapAttempts += 1;
}

/** The retained status poll calls this only AFTER releasing its reconcile lock. */
export async function runModemReadyActivations(
	skip: readonly number[] = [],
): Promise<readonly ModemId[]> {
	const configured: ModemId[] = [];
	for (const id of getModemIds()) {
		if (skip.includes(id)) continue;
		const modem = getModem(id);
		if (
			modem?.data_connection_failed === true &&
			(modem.status?.connection === "connected" ||
				Boolean(getNetworkInterfaces()[modem.ifname]?.ip))
		) {
			setModem(id, { ...modem, data_connection_failed: false });
			configured.push(id);
		}
		const intent = intents.get(id);
		if (intent !== undefined) {
			try {
				await settleSwapOnce(id, intent);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				logger.warn("gsm profile settle did not complete", {
					id,
					error: error.message,
				});
			}
		}
		if (intent === undefined || !isPending(id, intent)) {
			try {
				await redialAutomaticProfile(id, configured);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				logger.warn("automatic profile redial did not complete", {
					id,
					error: error.message,
				});
			}
			continue;
		}
		try {
			if (await resolveMissingConfig(id, intent)) {
				configured.push(id);
				// A late-resolved profile settles on this poll, before readiness.
				await settleSwapOnce(id, intent);
			}
			const uuid = getModem(id)?.config?.conn;
			if (!uuid) {
				if (isPending(id, intent)) clearRecoveryLog("first_activation", id);
				continue;
			}
			const key = deps.stableKey(id);
			if (!key) continue;
			const readiness = await readReadiness(id, intent, uuid);
			if (readiness === undefined && intent.restingSince !== undefined)
				await noteNotStarted(
					id,
					uuid,
					deps.now() - intent.restingSince,
					configured,
				);
			if (readiness !== "ready" && readiness !== "takeover") continue;
			const takeover = readiness === "takeover";
			const cooledDown = (): boolean => {
				const previous = lastDispatch.get(key)?.at;
				return (
					previous === undefined ||
					deps.now() - previous >= activationCooldown(key, uuid, takeover)
				);
			};
			if (!cooledDown()) continue;
			if (takeover) {
				await takeOver(id, intent, uuid, key, cooledDown, configured);
				continue;
			}
			const outcome = await deps.backgroundMutate(key, async () => {
				const current = (): boolean =>
					isPending(id, intent) &&
					deps.stableKey(id) === key &&
					getModem(id)?.config?.conn === uuid &&
					cooledDown();
				if (!current()) return;
				clearRecoveryLog("first_activation", id);
				if ((await readReadiness(id, intent, uuid)) !== "ready" || !current())
					return;
				// Last: a profile may have come up during those reads.
				if ((await readDeviceState(uuid)) !== "30") {
					delete intent.restingSince;
					delete intent.stuck;
					return;
				}
				if (!current()) return;
				// This lease lets a Stream Start in: none may be launching by now.
				if (backgroundModemRefusal(key) !== undefined) return;
				// No await between consumption and dispatch; failure never rearms it.
				consumeActivation(id, intent);
				// This is the dial CeraUI owed the profile, if it took it down.
				settleOwedDial(key, uuid, owedDials.get(key));
				stampDial(key, uuid, intent.armedAt);
				const result = await deps.connect(uuid, 45);
				if (result === true) noteModemDialConnected(key);
				const currentModem = getModem(id);
				if (
					result === false &&
					intents.get(id) === intent &&
					deps.stableKey(id) === key &&
					currentModem?.config?.conn === uuid
				) {
					setModem(id, { ...currentModem, data_connection_failed: true });
					configured.push(id);
				}
				logger.info("modem ready activation", { id, stableKey: key, result });
			});
			if (
				!outcome.ok &&
				isPending(id, intent) &&
				deps.stableKey(id) === key &&
				getModem(id)?.config?.conn === uuid
			)
				noteRecoveryLeaseRefusal("first_activation", id, outcome.refusal);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			logger.warn("modem readiness poll did not complete", {
				id,
				error: error.message,
			});
		}
	}
	return configured;
}
