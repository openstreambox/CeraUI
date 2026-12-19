/*
 * The FM350-GL's attach APN, written by a save.
 *
 * The FM350-GL attaches to LTE and 5G with context 0. ModemManager has no
 * other profile to use for a dial and writes the dial's APN into that context,
 * and the module keeps it across power cycles. After a dial with a mistyped
 * APN and a detach, the module attaches only with an APN the network accepts,
 * so it stays off the network: measured on a ROCK 5B+, it searched for as long
 * as it was watched, and ModemManager can keep showing it registered.
 *
 * A save on an FM350 that changes the APN, or finds the modem off the
 * network, therefore writes the saved APN into context 0 itself, through
 * ModemManager's profile manager, before it dials. The patched ModemManager
 * plugin reads the attach state under its operation lock right after that
 * write and, when the module answers that it is detached, cycles the radio
 * once, so the module attaches again with the new APN. The write succeeds
 * only when the module confirmed the attach; otherwise its error says whether
 * the module gave no answer, stayed detached, or was not checked. A save then
 * waits for ModemManager's state to show the registration and dials once.
 * The write is accepted while the modem is enabled, searching or registered.
 *
 * NetworkManager dials a profile that is free to autoconnect the moment it is
 * written, and that dial starts a registration whose network search holds the
 * modem's AT port for up to two minutes, so the profile write would queue
 * behind it. The save holds NetworkManager's autoconnect on the modem's device
 * from before the profile write until after its own dial. That hold is a
 * runtime setting of the device, so a restart of NetworkManager or of the
 * board drops it.
 *
 * Only a write that got no answer (the AT port is silent or held) or that
 * left the module detached after the radio cycle restarts the module, where a
 * restart is qualified for its USB device (`usb-modem-restart.ts`), and only
 * while ModemManager answers and shows the modem enabled, searching or
 * registered: after the write and again right before the restart. A write
 * ModemManager refused (wrong state, a bearer on the profile, not checked,
 * a radio cycle already pending) restarts nothing. A modem that is not
 * registered is never dialled from here.
 *
 * Two writes succeed without the check: one whose profile already holds the
 * same values (ModemManager skips the store), and one the plugin lets through
 * while a bearer is on its way up. A save then sees the registration as
 * ModemManager shows it. The first leaves context 0 with the saved APN, so a
 * dial on a registration ModemManager still shows from before is harmless:
 * the network's refusal of that dial cycles the radio in the plugin.
 *
 * Three cases keep the old behaviour, a profile write without the hold:
 * NetworkManager's autoconnect could not be read (the hold would not know
 * what to give back), the hold could not be read back as taken, and a save
 * whose lock wait left too little time for the attach part. The write then
 * may queue behind NetworkManager's dial and end silent, and the restart
 * covers that.
 *
 * The write addresses the modem by ModemManager's index, and ModemManager
 * numbers its modems again when it restarts. So the last read before the write
 * must also prove that the index still names the modem the save was admitted
 * for. With two FM350-GL in the box the model alone would pass, and the write
 * would put one modem's APN into the other. A read that names another modem,
 * or does not say which one it is, writes, restarts and dials nothing.
 */

import type { ModemIdentityRead } from "./modem-registration.ts";

/** What a save reads of the modem before its profile write. */
export interface AttachApnRead {
	/** `modem.generic.model`. */
	readonly model: string;
	/** `modem.generic.state`. */
	readonly state: string;
	/** The initial EPS bearer's ip type as ModemManager reports it. */
	readonly family?: string | undefined;
	/** `modem.generic.primary-port`, NetworkManager's name for the device. */
	readonly primaryPort?: string | undefined;
	/** Which modem answered. Absent, the read proves no modem. */
	readonly identity?: ModemIdentityRead | undefined;
}

export type AttachApnFamily = "ipv4" | "ipv6" | "ipv4v6";

/**
 * How a profile write ended: `ok` when the module confirmed its attach,
 * `silent` when nothing answered in time, `detached` when the module was
 * still detached after the radio cycle, `refused` for any other failure.
 */
export type AttachSetResult = "ok" | "silent" | "detached" | "refused";

/**
 * Where a repair stopped: `read` when the modem or the profile could not be
 * read, `apn` when the profile has no APN the write takes, `time` when the
 * save had no time left for the write, `identity` when the index could not be
 * confirmed to still name the save's modem, `busy` when ModemManager showed the
 * modem connecting, connected or in a state that takes no write, and the
 * failed write's own `silent`, `detached` or `refused`.
 */
export type AttachApnStep =
	| "read"
	| "apn"
	| "time"
	| "identity"
	| "busy"
	| Exclude<AttachSetResult, "ok">;

export type AttachApnResult =
	/**
	 * Written, with the attach confirmed. `registered` is false when
	 * ModemManager did not show the registration within the save's wait.
	 */
	| { readonly ok: true; readonly registered: boolean }
	| { readonly ok: false; readonly step: AttachApnStep };

/** The steps a restart is the fallback for: the module gave no answer or stayed detached. */
export const RESTART_STEPS: ReadonlySet<AttachApnStep> = new Set([
	"silent",
	"detached",
]);

/**
 * NetworkManager's autoconnect on the modem's device: `held` when this save
 * turned it off and read it back off, `unconfirmed` when it asked for that
 * and could not confirm it (given back all the same), `none` when nothing
 * was taken: it was off already, or could not be read.
 */
export type AutoconnectHold = "held" | "unconfirmed" | "none";

export interface AttachApnDeps {
	/** `undefined`: the modem could not be read. */
	readonly read: (device: number) => Promise<AttachApnRead | undefined>;
	/**
	 * The APN the profile holds after the save: `""` when NetworkManager picks
	 * it itself at the dial, `undefined` when the profile could not be read.
	 */
	readonly profileApn: (connection: string) => Promise<string | undefined>;
	/**
	 * Hold NetworkManager's autoconnect on this device. A device whose
	 * autoconnect was off already is left as it is.
	 */
	readonly holdAutoconnect: (port: string) => Promise<AutoconnectHold>;
	/** Turn it back on; false when it could not be read back on. */
	readonly releaseAutoconnect: (port: string) => Promise<boolean>;
	/** Profile 0 through ModemManager's profile manager, bounded by `timeoutMs`. */
	readonly setAttachProfile: (
		device: number,
		apn: string,
		family: AttachApnFamily,
		timeoutMs: number,
	) => Promise<AttachSetResult>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export const FM350_MODEL = "FM350-GL";

/** What `mmcli` takes inside `apn=…,ip-type=…` without quoting. */
const APN_PATTERN = /^[a-zA-Z0-9._-]{1,100}$/;
/** A tty or cdc-wdm name, as NetworkManager names a modem device. */
const PORT_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;

/** ModemManager takes a profile write from `enabled` on. */
const WRITABLE = new Set(["enabled", "searching", "registered"]);
/** Up or on its way up: a save that left it so has nothing to repair. */
const ACTIVE = new Set(["connecting", "connected"]);
const ATTACHED = new Set(["registered", "connecting", "connected"]);
const FAMILIES = new Set<string>(["ipv4", "ipv6", "ipv4v6"]);

/** The bound of each step, in ms. */
export const ATTACH_STEP_MS = {
	read: 3000,
	profile: 5000,
	/** Each of the three `nmcli device` calls of the hold: read, set, read back. */
	hold: 3000,
	/**
	 * The profile write: the store itself and the plugin's check, which holds
	 * the operation lock for at most 35 s (attach read, radio cycle, attach
	 * polls), with room for a command queued ahead. Always given in full.
	 */
	set: 45_000,
	/** The least wait for the registration a write is started with. */
	registerMin: 5000,
} as const;

/** Less than this left at the write, it is not started. */
const SET_MIN_MS = ATTACH_STEP_MS.set + ATTACH_STEP_MS.registerMin;

/**
 * Less than this left before the first read, the save does no attach part at
 * all: the reads and the hold, the profile and state reads, and the write
 * with its least wait, each at its bound.
 */
export const ATTACH_PREPARE_MIN_MS =
	ATTACH_STEP_MS.read +
	3 * ATTACH_STEP_MS.hold +
	ATTACH_STEP_MS.profile +
	ATTACH_STEP_MS.read +
	SET_MIN_MS;

/**
 * How long after the start of a save its attach part has to end, the wait for
 * the registration included, so the dialog's call budget covers every save.
 */
export const ATTACH_DEADLINE_MS = 75_000;

/**
 * How long a save waits for the registration after the write. The module
 * registers within a few seconds once the network accepts the APN.
 */
export const ATTACH_REGISTER_WAIT_MS = 20_000;
const REGISTER_READ_EVERY_MS = 1000;

/** What a save found before its profile write, and the hold it took. */
export type AttachPlan =
	| {
			readonly kind: "plan";
			readonly device: number;
			readonly state: string;
			readonly family: AttachApnFamily;
			/** Set when this save asked for the device's autoconnect to be off. */
			readonly heldPort?: string | undefined;
	  }
	/** An FM350 by its row that could not be read: reported, nothing written. */
	| { readonly kind: "unread" }
	/** Too little of the save's time left to start: reported, nothing read or written. */
	| { readonly kind: "late" };

/**
 * Read the modem before the profile write, and hold NetworkManager's
 * autoconnect on it when it is an FM350 ModemManager can take the write on.
 * `undefined` when there is nothing to do: another model, or a state such as
 * `disabled` or `locked` that no attach APN changes.
 */
export async function prepareAttachApn(
	device: number,
	rowIsFm350: boolean,
	deadlineAt: number,
	deps: AttachApnDeps,
): Promise<AttachPlan | undefined> {
	if (deadlineAt - deps.now() < ATTACH_PREPARE_MIN_MS) {
		// Read nothing: a modem whose row names another model is left alone.
		return rowIsFm350 ? { kind: "late" } : undefined;
	}
	const read = await deps.read(device).catch(() => undefined);
	if (read === undefined) return rowIsFm350 ? { kind: "unread" } : undefined;
	if (read.model.trim() !== FM350_MODEL) return undefined;
	if (!WRITABLE.has(read.state) && !ACTIVE.has(read.state)) return undefined;
	const family =
		read.family !== undefined && FAMILIES.has(read.family)
			? (read.family as AttachApnFamily)
			: "ipv4";
	const port = read.primaryPort?.trim();
	const hold: AutoconnectHold =
		port !== undefined && PORT_PATTERN.test(port)
			? await deps
					.holdAutoconnect(port)
					.catch((): AutoconnectHold => "unconfirmed")
			: "none";
	return {
		kind: "plan",
		device,
		state: read.state,
		family,
		...(hold !== "none" ? { heldPort: port } : {}),
	};
}

/**
 * Give back the hold `prepareAttachApn` took, if it took one. False when it
 * took one and autoconnect could not be read back on.
 */
export async function releaseAttachHold(
	plan: AttachPlan | undefined,
	deps: AttachApnDeps,
): Promise<boolean> {
	if (plan?.kind !== "plan" || plan.heldPort === undefined) return true;
	return deps.releaseAutoconnect(plan.heldPort).catch(() => false);
}

/**
 * The write a save runs after its profile write. `undefined` when there is
 * nothing to repair: the modem was up or on its way up and this save did not
 * take it down, the save changed no APN and the modem is registered, or
 * NetworkManager picks the APN of a registered modem.
 */
export async function repairAttachApn(
	plan: AttachPlan,
	connection: string,
	opts: {
		readonly takenDown: boolean;
		/** The save changed the APN the profile dials with, or who picks it. */
		readonly apnChanged: boolean;
		readonly deadlineAt: number;
		/** Whether a read proves the index still names the save's own modem. */
		readonly confirmsModem: (identity: ModemIdentityRead) => boolean;
	},
	deps: AttachApnDeps,
): Promise<AttachApnResult | undefined> {
	if (plan.kind === "unread") return { ok: false, step: "read" };
	if (plan.kind === "late") return { ok: false, step: "time" };
	if (ACTIVE.has(plan.state) && !opts.takenDown) return undefined;
	if (!opts.apnChanged && plan.state === "registered" && !opts.takenDown)
		return undefined;
	const apn = await deps.profileApn(connection).catch(() => undefined);
	if (apn === undefined) return { ok: false, step: "read" };
	// Read again right before the write: the save took time since the first
	// read, a take-down may have done nothing, and NetworkManager may have
	// started a dial of its own. ModemManager may have restarted as well, and
	// the index may name another modem now: this same read has to prove it does
	// not, before anything in it is used.
	const now = await deps.read(plan.device).catch(() => undefined);
	if (now === undefined) return { ok: false, step: "read" };
	if (!opts.confirmsModem(now.identity ?? {}))
		return { ok: false, step: "identity" };
	if (!WRITABLE.has(now.state)) return { ok: false, step: "busy" };
	const offNetwork = now.state !== "registered";
	if (!opts.apnChanged && !offNetwork) return undefined;
	if (!APN_PATTERN.test(apn)) {
		// No APN to write. A modem that is registered dials as before.
		return offNetwork ? { ok: false, step: "apn" } : undefined;
	}
	if (opts.deadlineAt - deps.now() < SET_MIN_MS)
		return { ok: false, step: "time" };
	const written = await deps
		.setAttachProfile(plan.device, apn, plan.family, ATTACH_STEP_MS.set)
		.catch((): AttachSetResult => "refused");
	if (written !== "ok") {
		if (written === "refused") return { ok: false, step: written };
		// A restart follows only for a modem ModemManager shows idle: not one
		// with a bearer on its way up or up, and not one it cannot be read on.
		const after = await deps.read(plan.device).catch(() => undefined);
		if (after === undefined) return { ok: false, step: "read" };
		if (!WRITABLE.has(after.state)) return { ok: false, step: "busy" };
		return { ok: false, step: written };
	}
	// The module confirmed its attach. The wait lets ModemManager's state
	// catch up; a modem it does not show registered is not dialled, and not
	// restarted either.
	const waitMs = Math.max(
		ATTACH_STEP_MS.registerMin,
		opts.deadlineAt - deps.now(),
	);
	const registered = await waitForRegistration(
		plan.device,
		Math.min(ATTACH_REGISTER_WAIT_MS, waitMs),
		deps,
	);
	return { ok: true, registered };
}
/**
 * Asked right before an attach restart's sysfs write: the save's own dial is
 * held, but a connect from elsewhere can start while the restart resolves its
 * USB device. True only when ModemManager answers and shows the modem with no
 * bearer on its way up or up.
 */
export async function attachRestartStillIdle(
	device: number,
	deps: Pick<AttachApnDeps, "read">,
): Promise<boolean> {
	const read = await deps.read(device).catch(() => undefined);
	return read !== undefined && WRITABLE.has(read.state);
}

/**
 * Whether the modem is registered (or connected) within `waitMs`. No read
 * starts once the wait is over, so it ends at most one read past it.
 */
export async function waitForRegistration(
	device: number,
	waitMs: number,
	deps: Pick<AttachApnDeps, "read" | "sleep" | "now">,
): Promise<boolean> {
	const deadlineAt = deps.now() + waitMs;
	for (;;) {
		const read = await deps.read(device).catch(() => undefined);
		if (read !== undefined && ATTACHED.has(read.state)) return true;
		const left = deadlineAt - deps.now();
		if (left <= 0) return false;
		await deps.sleep(Math.min(REGISTER_READ_EVERY_MS, left));
		if (deps.now() >= deadlineAt) return false;
	}
}
