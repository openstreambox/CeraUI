/*
 * The FM350-GL's attach APN, written by a save when the modem cannot register.
 *
 * The FM350-GL attaches to LTE and 5G with context 0. ModemManager has no
 * other profile to use for a dial and writes the dial's APN into that context,
 * and the module keeps it across power cycles. Once the modem has lost its
 * registration it attaches only with an APN the network accepts, so after a
 * dial with a mistyped APN it stays unregistered: measured on a ROCK 5B+,
 * the module searched for as long as it was watched and no dial was possible. A corrected save did not help, because ModemManager writes the
 * attach profile only once the modem has registered, and a save does not dial
 * a modem that is not registered.
 *
 * The save therefore writes the attach APN itself, in the one order the
 * module takes it: the modem disabled, then at low power (verified by
 * ModemManager, `AT+CFUN=4` read back), then the initial EPS bearer settings,
 * then enabled again. This is the order of the recovery by hand, and the
 * patched ModemManager refuses the low power step when it cannot verify it, so
 * a failed step is reported and never taken for a written profile.
 *
 * It runs only on a modem that is enabled and not registered, and only when
 * its attach APN is not the one being saved. A registered modem attached with
 * what it has, and its next dial puts the saved APN in place as before. There
 * is no limit of one attempt: a second mistake is corrected by a second save.
 */

/** What a save reads of the modem to decide on the rewrite. */
export interface AttachApnRead {
	/** `modem.generic.model`. */
	readonly model: string;
	/** `modem.generic.state`. */
	readonly state: string;
	/** The initial EPS bearer's APN as ModemManager reports it. */
	readonly apn?: string | undefined;
	/** The initial EPS bearer's ip type as ModemManager reports it. */
	readonly family?: string | undefined;
}

export type AttachApnFamily = "ipv4" | "ipv6" | "ipv4v6";

export type AttachApnStep = "disable" | "low" | "eps" | "enable";

export type AttachApnDecision =
	| {
			readonly run: true;
			readonly apn: string;
			readonly family: AttachApnFamily;
	  }
	| {
			readonly run: false;
			readonly why:
				| "unreadable"
				| "model"
				| "apn"
				| "attached"
				| "state"
				| "same-apn";
	  };

export type AttachApnResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly step: AttachApnStep };

export interface AttachApnDeps {
	/** `undefined`: the modem could not be read. */
	readonly read: (device: number) => Promise<AttachApnRead | undefined>;
	readonly disable: (device: number) => Promise<boolean>;
	/** True only when ModemManager verified the low power state. */
	readonly powerLow: (device: number) => Promise<boolean>;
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

/** Enabled and not registered: `enabled` is idle, `searching` is trying. */
const UNREGISTERED = new Set(["enabled", "searching"]);
const ATTACHED = new Set(["registered", "connecting", "connected"]);
const FAMILIES = new Set<string>(["ipv4", "ipv6", "ipv4v6"]);

/**
 * How long a save waits for the registration after the rewrite. The module
 * registers within a few seconds once the network accepts the APN; a modem
 * still searching after this is reported as not connected, and NetworkManager
 * dials it when it registers.
 */
export const ATTACH_REGISTER_WAIT_MS = 20_000;
const REGISTER_READ_EVERY_MS = 1000;

export function decideAttachApn(
	read: AttachApnRead | undefined,
	apn: string,
): AttachApnDecision {
	if (read === undefined) return { run: false, why: "unreadable" };
	if (read.model.trim() !== FM350_MODEL) return { run: false, why: "model" };
	if (!APN_PATTERN.test(apn)) return { run: false, why: "apn" };
	if (ATTACHED.has(read.state)) return { run: false, why: "attached" };
	if (!UNREGISTERED.has(read.state)) return { run: false, why: "state" };
	// APNs are case-insensitive (3GPP TS 23.003); modems echo what was stored.
	if (read.apn !== undefined && read.apn.toLowerCase() === apn.toLowerCase())
		return { run: false, why: "same-apn" };
	const family =
		read.family !== undefined && FAMILIES.has(read.family)
			? (read.family as AttachApnFamily)
			: "ipv4";
	return { run: true, apn, family };
}

async function attempt(step: () => Promise<boolean>): Promise<boolean> {
	try {
		return await step();
	} catch {
		return false;
	}
}

/**
 * Disable, low power, attach APN, enable. A modem that was disabled is always
 * enabled again, also after a step that failed; an enable that fails is tried
 * once more. The result names the first step that failed, or the enable when
 * the modem could not be brought back.
 */
export async function rewriteAttachApn(
	device: number,
	apn: string,
	family: AttachApnFamily,
	deps: AttachApnDeps,
): Promise<AttachApnResult> {
	if (!(await attempt(() => deps.disable(device))))
		return { ok: false, step: "disable" };
	let failed: AttachApnStep | undefined;
	if (!(await attempt(() => deps.powerLow(device)))) failed = "low";
	else if (!(await attempt(() => deps.setInitialEps(device, apn, family))))
		failed = "eps";
	const enabled =
		(await attempt(() => deps.enable(device))) ||
		(await attempt(() => deps.enable(device)));
	if (!enabled) return { ok: false, step: "enable" };
	return failed === undefined ? { ok: true } : { ok: false, step: failed };
}

/** Whether the modem is registered (or connected) within `waitMs`. */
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
	}
}
