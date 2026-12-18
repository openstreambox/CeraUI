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
 * A save on an FM350 therefore writes the saved APN into context 0 itself,
 * through ModemManager's profile manager, before it dials. The patched
 * ModemManager plugin checks the attach state right after that write and,
 * when the module is detached, cycles the radio under its operation lock, so
 * the module attaches again with the new APN; the write returns once that is
 * done. A save then waits for the registration and dials once. The write is
 * accepted while the modem is enabled, searching or registered.
 *
 * NetworkManager dials a profile that is free to autoconnect the moment it is
 * written, and that dial starts a registration whose network search holds the
 * modem's AT port for up to two minutes, so the profile write would queue
 * behind it. The save holds NetworkManager's autoconnect on the modem's device
 * from before the profile write until after its own dial. That hold is a
 * runtime setting of the device, so a restart of NetworkManager or of the
 * board drops it.
 *
 * When the write cannot be made (no answer in time: the AT port is silent or
 * held) or the modem is still not registered afterwards, the module is
 * restarted, where a restart is qualified for its USB device
 * (`usb-modem-restart.ts`). A modem that is not registered is never dialled
 * from here.
 */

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
}

export type AttachApnFamily = "ipv4" | "ipv6" | "ipv4v6";

/**
 * Where a repair stopped: `read` when the modem or the profile could not be
 * read, `apn` when the profile has no APN the write takes, `time` when the
 * save had no time left for the write, `set` when the write failed or got no
 * answer in time, `register` when the modem was not registered afterwards.
 */
export type AttachApnStep = "read" | "apn" | "time" | "set" | "register";

export type AttachApnResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly step: AttachApnStep };

/** The steps a restart is the fallback for: the write or the attach did not happen. */
export const RESTART_STEPS: ReadonlySet<AttachApnStep> = new Set([
	"set",
	"register",
]);

export interface AttachApnDeps {
	/** `undefined`: the modem could not be read. */
	readonly read: (device: number) => Promise<AttachApnRead | undefined>;
	/**
	 * The APN the profile holds after the save: `""` when NetworkManager picks
	 * it itself at the dial, `undefined` when the profile could not be read.
	 */
	readonly profileApn: (connection: string) => Promise<string | undefined>;
	/**
	 * Hold NetworkManager's autoconnect on this device. True only when this
	 * call turned it off: a device whose autoconnect was off already is left
	 * as it is, and so is one this could not read or set.
	 */
	readonly holdAutoconnect: (port: string) => Promise<boolean>;
	readonly releaseAutoconnect: (port: string) => Promise<void>;
	/** Profile 0 through ModemManager's profile manager, bounded by `timeoutMs`. */
	readonly setAttachProfile: (
		device: number,
		apn: string,
		family: AttachApnFamily,
		timeoutMs: number,
	) => Promise<boolean>;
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
	/** Each of the two `nmcli device` calls of the hold. */
	hold: 3000,
	/**
	 * The profile write: the store itself, the plugin's attach check (3 s) and
	 * its radio cycle (at most 27 s), with room for a command queued ahead.
	 */
	set: 45_000,
	/** Less than this left, the write is not started. */
	setMin: 10_000,
} as const;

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
			/** Set when this save holds the device's autoconnect. */
			readonly heldPort?: string | undefined;
	  }
	/** An FM350 by its row that could not be read: reported, nothing written. */
	| { readonly kind: "unread" };

/**
 * Read the modem before the profile write, and hold NetworkManager's
 * autoconnect on it when it is an FM350 ModemManager can take the write on.
 * `undefined` when there is nothing to do: another model, or a state such as
 * `disabled` or `locked` that no attach APN changes.
 */
export async function prepareAttachApn(
	device: number,
	rowIsFm350: boolean,
	deps: AttachApnDeps,
): Promise<AttachPlan | undefined> {
	const read = await deps.read(device).catch(() => undefined);
	if (read === undefined) return rowIsFm350 ? { kind: "unread" } : undefined;
	if (read.model.trim() !== FM350_MODEL) return undefined;
	if (!WRITABLE.has(read.state) && !ACTIVE.has(read.state)) return undefined;
	const family =
		read.family !== undefined && FAMILIES.has(read.family)
			? (read.family as AttachApnFamily)
			: "ipv4";
	const port = read.primaryPort?.trim();
	const held =
		port !== undefined && PORT_PATTERN.test(port)
			? await deps.holdAutoconnect(port).catch(() => false)
			: false;
	return {
		kind: "plan",
		device,
		state: read.state,
		family,
		...(held ? { heldPort: port } : {}),
	};
}

/** Give back the hold `prepareAttachApn` took, if it took one. */
export async function releaseAttachHold(
	plan: AttachPlan | undefined,
	deps: AttachApnDeps,
): Promise<void> {
	if (plan?.kind !== "plan" || plan.heldPort === undefined) return;
	await deps.releaseAutoconnect(plan.heldPort).catch(() => undefined);
}

/**
 * The write a save runs after its profile write. `undefined` when there is
 * nothing to repair: the modem was up or on its way up and this save did not
 * take it down, or NetworkManager picks the APN of a registered modem.
 */
export async function repairAttachApn(
	plan: AttachPlan,
	connection: string,
	opts: { readonly takenDown: boolean; readonly deadlineAt: number },
	deps: AttachApnDeps,
): Promise<AttachApnResult | undefined> {
	if (plan.kind === "unread") return { ok: false, step: "read" };
	if (ACTIVE.has(plan.state) && !opts.takenDown) return undefined;
	const apn = await deps.profileApn(connection).catch(() => undefined);
	if (apn === undefined) return { ok: false, step: "read" };
	if (!APN_PATTERN.test(apn)) {
		// No APN to write. A modem that was registered dials as before.
		return plan.state === "enabled" || plan.state === "searching"
			? { ok: false, step: "apn" }
			: undefined;
	}
	const left = opts.deadlineAt - deps.now();
	if (left < ATTACH_STEP_MS.setMin) return { ok: false, step: "time" };
	const written = await deps
		.setAttachProfile(
			plan.device,
			apn,
			plan.family,
			Math.min(ATTACH_STEP_MS.set, left),
		)
		.catch(() => false);
	if (!written) return { ok: false, step: "set" };
	const waitMs = Math.min(
		ATTACH_REGISTER_WAIT_MS,
		opts.deadlineAt - deps.now(),
	);
	const registered =
		waitMs > 0 && (await waitForRegistration(plan.device, waitMs, deps));
	return registered ? { ok: true } : { ok: false, step: "register" };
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
