/*
 * The FM350-GL's attach APN, written by a save when the modem cannot register.
 *
 * The FM350-GL attaches to LTE and 5G with context 0. ModemManager has no
 * other profile to use for a dial and writes the dial's APN into that context,
 * and the module keeps it across power cycles. Once the modem has lost its
 * registration it attaches only with an APN the network accepts, so after a
 * dial with a mistyped APN it stays unregistered: measured on a ROCK 5B+, the
 * module searched for as long as it was watched and no dial was possible. A
 * corrected save did not help, because ModemManager writes the attach profile
 * only once the modem has registered, and a save does not dial a modem that
 * is not registered.
 *
 * The save therefore writes the attach APN itself, in the one order the
 * module takes it: the modem disabled, then at low power (verified by
 * ModemManager, `AT+CFUN=4` read back), then the initial EPS bearer settings,
 * then enabled again. This is the order of the recovery by hand, and the
 * patched ModemManager refuses the low power step when it cannot verify it, so
 * a failed step is reported and never taken for a written profile.
 *
 * It runs on every save that leaves an FM350 enabled and not registered, or
 * disabled, whatever ModemManager reports as the attach APN: that report is
 * what ModemManager last read or wrote, and a dial since then can have put
 * another APN into context 0. The write is forced for the same reason, so
 * ModemManager sends it even when it believes the modem holds it already. The
 * APN is the one the save left in the profile. A registered modem attached
 * with what it has, and its next dial puts the saved APN in place as before.
 * There is no limit of one attempt: a second mistake is corrected by a second
 * save, and a save of the same APN is the retry.
 *
 * Whatever step fails, the modem is enabled again, and what ModemManager
 * reports afterwards decides whether it is back: a disable that ran out of
 * time can still finish after it. A modem left disabled is reported, and the
 * next save starts from there.
 */

/** What a save reads of the modem to decide on the rewrite. */
export interface AttachApnRead {
	/** `modem.generic.model`. */
	readonly model: string;
	/** `modem.generic.state`. */
	readonly state: string;
	/** The initial EPS bearer's ip type as ModemManager reports it. */
	readonly family?: string | undefined;
}

export type AttachApnFamily = "ipv4" | "ipv6" | "ipv4v6";

/**
 * Where a repair stopped: `read` when the modem or the profile could not be
 * read, `apn` when the profile has no APN `mmcli` takes, `time` when the save
 * had no time left for the whole rewrite, else the step that failed.
 */
export type AttachApnStep =
	| "read"
	| "apn"
	| "time"
	| "disable"
	| "low"
	| "eps"
	| "enable";

export type AttachApnResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly step: AttachApnStep };

export interface AttachApnDeps {
	/** `undefined`: the modem could not be read. */
	readonly read: (device: number) => Promise<AttachApnRead | undefined>;
	/**
	 * The APN the profile holds after the save: `""` when NetworkManager picks
	 * it itself at the dial, `undefined` when the profile could not be read.
	 */
	readonly profileApn: (connection: string) => Promise<string | undefined>;
	readonly disable: (device: number) => Promise<boolean>;
	/** True only when ModemManager verified the low power state. */
	readonly powerLow: (device: number) => Promise<boolean>;
	/** Forced: sent even when ModemManager believes the modem holds it. */
	readonly setInitialEps: (
		device: number,
		apn: string,
		family: AttachApnFamily,
	) => Promise<boolean>;
	readonly enable: (device: number) => Promise<boolean>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export const FM350_MODEL = "FM350-GL";

/** What `mmcli` takes inside `apn=…,ip-type=…` without quoting. */
const APN_PATTERN = /^[a-zA-Z0-9._-]{1,100}$/;

/**
 * The states a save repairs: enabled and not registered (`enabled` is idle,
 * `searching` is trying), or disabled, as an earlier repair can leave it.
 */
const REPAIRED = new Set(["enabled", "searching", "disabled"]);
const ATTACHED = new Set(["registered", "connecting", "connected"]);
/** Enabled again after the rewrite, registered or not. */
const ENABLED = new Set(["enabled", "searching", ...ATTACHED]);
const FAMILIES = new Set<string>(["ipv4", "ipv6", "ipv4v6"]);

/**
 * The bound of each step, in ms. The ModemManager and profile reads are cut
 * off at theirs; each `mmcli` step is killed at its own.
 */
export const ATTACH_STEP_MS = {
	read: 3000,
	profile: 5000,
	disable: 15_000,
	low: 15_000,
	eps: 20_000,
	enable: 30_000,
	/** Between the two enables: a disable that ran out of time may still be finishing. */
	enablePause: 5000,
} as const;

/** The rewrite at its slowest, from the disable to the read after the enable. */
export const ATTACH_REWRITE_MAX_MS =
	ATTACH_STEP_MS.disable +
	ATTACH_STEP_MS.low +
	ATTACH_STEP_MS.eps +
	2 * ATTACH_STEP_MS.enable +
	ATTACH_STEP_MS.enablePause +
	ATTACH_STEP_MS.read;

/**
 * How long after the start of a save its attach part has to end, the wait for
 * the registration included. A save whose own writes took so long that the
 * whole rewrite no longer fits reports that and leaves the modem alone, so the
 * dialog's call budget covers every save.
 */
export const ATTACH_DEADLINE_MS = 180_000;

/**
 * How long a save waits for the registration after the rewrite. The module
 * registers within a few seconds once the network accepts the APN; a modem
 * still searching after this is reported as not connected, and NetworkManager
 * dials it when it registers.
 */
export const ATTACH_REGISTER_WAIT_MS = 20_000;
const REGISTER_READ_EVERY_MS = 1000;

async function attempt(step: () => Promise<boolean>): Promise<boolean> {
	try {
		return await step();
	} catch {
		return false;
	}
}

/**
 * The repair a save runs after its profile write. `undefined` when there is
 * nothing to repair: another model, a registered modem, or a state such as
 * `locked` that no attach APN changes. A modem that cannot be read counts as
 * one to repair when its row names the FM350-GL, so that is reported, never
 * passed over.
 */
export async function repairAttachApn(
	device: number,
	connection: string,
	opts: { readonly rowIsFm350: boolean; readonly deadlineAt: number },
	deps: AttachApnDeps,
): Promise<AttachApnResult | undefined> {
	const read = await deps.read(device).catch(() => undefined);
	if (read === undefined)
		return opts.rowIsFm350 ? { ok: false, step: "read" } : undefined;
	if (read.model.trim() !== FM350_MODEL) return undefined;
	if (!REPAIRED.has(read.state)) return undefined;
	const apn = await deps.profileApn(connection).catch(() => undefined);
	if (apn === undefined) return { ok: false, step: "read" };
	if (!APN_PATTERN.test(apn)) return { ok: false, step: "apn" };
	if (deps.now() + ATTACH_REWRITE_MAX_MS > opts.deadlineAt)
		return { ok: false, step: "time" };
	const family =
		read.family !== undefined && FAMILIES.has(read.family)
			? (read.family as AttachApnFamily)
			: "ipv4";
	const result = await rewriteAttachApn(device, apn, family, deps);
	if (result.ok) {
		const waitMs = Math.min(
			ATTACH_REGISTER_WAIT_MS,
			opts.deadlineAt - deps.now() - ATTACH_STEP_MS.read,
		);
		if (waitMs > 0) await waitForRegistration(device, waitMs, deps);
	}
	return result;
}

/**
 * Disable, low power, attach APN, enable. The enable runs after every step,
 * a failed disable included, and once more after a pause when it fails. What
 * ModemManager reports afterwards decides whether the modem is back: when it
 * is not, or that read fails, the result is the enable (a command that
 * returned is no proof), else the first step that failed.
 */
export async function rewriteAttachApn(
	device: number,
	apn: string,
	family: AttachApnFamily,
	deps: AttachApnDeps,
): Promise<AttachApnResult> {
	let failed: AttachApnStep | undefined;
	if (!(await attempt(() => deps.disable(device)))) failed = "disable";
	else if (!(await attempt(() => deps.powerLow(device)))) failed = "low";
	else if (!(await attempt(() => deps.setInitialEps(device, apn, family))))
		failed = "eps";
	let enabled = await attempt(() => deps.enable(device));
	if (!enabled) {
		await deps.sleep(ATTACH_STEP_MS.enablePause);
		enabled = await attempt(() => deps.enable(device));
	}
	const after = await deps.read(device).catch(() => undefined);
	const back = after !== undefined && ENABLED.has(after.state);
	if (!back) return { ok: false, step: "enable" };
	return failed === undefined ? { ok: true } : { ok: false, step: failed };
}

/**
 * Whether the modem is registered (or connected) within `waitMs`. No read
 * starts once the wait is over, so it ends at most one read past it.
 */
export async function waitForRegistration(
	device: number,
	waitMs: number,
	deps: AttachApnDeps,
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
