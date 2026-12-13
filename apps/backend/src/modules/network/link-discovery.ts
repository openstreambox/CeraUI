/*
  STILL LOOKING, WHILE THE DEVICE STARTS.

  An empty Wi-Fi or modem list means two different things. Late, it means there
  is no radio or modem. Early, it means the kernel, the drivers or the modem
  service have not got that far yet, and "none found" is a wrong answer that
  corrects itself seconds later. `wifi_looking` and `modems_looking` tell the
  two apart, so the empty list can say "looking" for as long as that is true.

  WHEN IT IS TRUE. A kind is being looked for while nothing of it has been
  listed yet and one of two clocks still runs: the kernel's uptime is under the
  kind's bound, or this process is younger than RESTART_LOOKING_MS. The second
  clock covers a backend restart on a device that has been up for hours, where
  the lists are also empty for a moment.

  WHEN IT ENDS. With the first radio or the first modem row, at once and for
  good: a radio or modem that is unplugged later leaves a list that is empty
  because it is empty. Otherwise when both clocks have run out. Nothing extends
  it.

  HOW IT IS PUBLISHED. As an explicit boolean on every status snapshot, and as
  one more status frame when it turns false, so a client that was told "looking"
  is always told when that ended. That frame follows the frame that lists the
  first radio or row to every client; a snapshot built for one client in
  between sends none. The frontend status merge keeps a field a frame leaves
  out, which is why a true-only flag would never be lowered.
*/

import { broadcastMsgLocal } from "../../rpc/compat.ts";

import { linkDiscoveryClock } from "./link-discovery-clock.ts";

/** Kernel uptime, in seconds, up to which an empty Wi-Fi list is not final. */
export const WIFI_LOOKING_UPTIME_S = 45;
/** Kernel uptime, in seconds, up to which an empty modem list is not final. */
export const MODEMS_LOOKING_UPTIME_S = 75;
/** After a backend start on a device that is long up, the lists settle within this. */
export const RESTART_LOOKING_MS = 15_000;

export type LinkKind = "wifi" | "modems";

export type LinkLookingStatus = {
	wifi_looking: boolean;
	modems_looking: boolean;
};

type Timer = ReturnType<typeof setTimeout>;

export type LinkDiscoveryPorts = {
	/** Seconds since the kernel started. */
	kernelUptimeS(): number;
	/** Milliseconds since this process started. */
	processAgeMs(): number;
	setTimer(run: () => void, ms: number): Timer;
	clearTimer(timer: Timer): void;
	publish(status: Partial<LinkLookingStatus>): void;
};

const livePorts: LinkDiscoveryPorts = {
	kernelUptimeS: () => linkDiscoveryClock.kernelUptimeS(),
	processAgeMs: () => linkDiscoveryClock.processAgeMs(),
	setTimer: (run, ms) => {
		const timer = setTimeout(run, ms);
		// The last frame of a boot window must never keep a stopping process up.
		timer.unref();
		return timer;
	},
	clearTimer: (timer) => clearTimeout(timer),
	publish: (status) => {
		broadcastMsgLocal("status", status);
	},
};

const KINDS = ["wifi", "modems"] as const satisfies readonly LinkKind[];

const UPTIME_BOUND_S: Record<LinkKind, number> = {
	wifi: WIFI_LOOKING_UPTIME_S,
	modems: MODEMS_LOOKING_UPTIME_S,
};

const FIELD = {
	wifi: "wifi_looking",
	modems: "modems_looking",
} as const satisfies Record<LinkKind, keyof LinkLookingStatus>;

type KindState = {
	/** The first radio or row was listed; looking is over for this process. */
	seen: boolean;
	/** Some client was told "looking" and has not been told that it ended. */
	toldLooking: boolean;
	timer: Timer | undefined;
};

function freshState(): Record<LinkKind, KindState> {
	return {
		wifi: { seen: false, toldLooking: false, timer: undefined },
		modems: { seen: false, toldLooking: false, timer: undefined },
	};
}

let ports = livePorts;
let state = freshState();

/** Milliseconds until an empty list of this kind is final; 0 once it is. */
function remainingMs(kind: LinkKind): number {
	const byUptime = (UPTIME_BOUND_S[kind] - ports.kernelUptimeS()) * 1000;
	const byRestart = RESTART_LOOKING_MS - ports.processAgeMs();
	return Math.max(0, byUptime, byRestart);
}

function isLooking(kind: LinkKind): boolean {
	return !state[kind].seen && remainingMs(kind) > 0;
}

function disarm(kind: LinkKind): void {
	const { timer } = state[kind];
	if (timer === undefined) return;
	ports.clearTimer(timer);
	state[kind].timer = undefined;
}

/** Tells every client that looking ended, if any of them was told it ran. */
function publishEnded(kind: LinkKind): void {
	disarm(kind);
	if (!state[kind].toldLooking) return;
	state[kind].toldLooking = false;
	ports.publish({ [FIELD[kind]]: false });
}

function armEnd(kind: LinkKind): void {
	if (state[kind].timer !== undefined) return;
	state[kind].timer = ports.setTimer(() => {
		state[kind].timer = undefined;
		// A timer can fire a little early against the clocks it was set from.
		if (isLooking(kind)) armEnd(kind);
		else publishEnded(kind);
	}, remainingMs(kind));
}

/**
 * Records the radios or modem rows a frame has just listed to every client,
 * keyed as on the wire. The first one ends looking for that kind, and the
 * clients that were told "looking" are told now, after that frame.
 */
export function noteLinksListed(kind: LinkKind, listed: object): void {
	if (Object.keys(listed).length === 0) return;
	state[kind].seen = true;
	publishEnded(kind);
}

/**
 * The two flags for a status snapshot that lists these radios and modem rows.
 * A snapshot that answers "looking" owes its client the frame that ends it, so
 * that answer arms the timer for it.
 */
export function linkLookingStatus(
	listed: Record<LinkKind, object>,
): LinkLookingStatus {
	const status: LinkLookingStatus = {
		wifi_looking: false,
		modems_looking: false,
	};
	for (const kind of KINDS) {
		// A snapshot goes to one client. It ends looking without a frame: the
		// other clients are told by the frame that lists the row to all of
		// them, never ahead of it.
		if (Object.keys(listed[kind]).length > 0) state[kind].seen = true;
		if (!isLooking(kind)) continue;
		status[FIELD[kind]] = true;
		state[kind].toldLooking = true;
		armEnd(kind);
	}
	return status;
}

/** Tests only: fresh state on the given clocks, timers and publisher. */
export function resetLinkDiscoveryForTest(
	testPorts: Partial<LinkDiscoveryPorts> = {},
): void {
	for (const kind of KINDS) disarm(kind);
	state = freshState();
	ports = { ...livePorts, ...testPorts };
}

/** Tests only: both lists count as final, as on a device that is long up. */
export function settleLinkDiscoveryForTest(): void {
	resetLinkDiscoveryForTest({
		kernelUptimeS: () => Number.POSITIVE_INFINITY,
		processAgeMs: () => Number.POSITIVE_INFINITY,
	});
}
