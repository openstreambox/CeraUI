/*
  RECONNECT A MODEM WHOSE BEARER IS UP BUT CARRIES NOTHING.

  A cellular bearer can stay "connected" in ModemManager and NetworkManager
  while no packet gets through: a stale gateway after a cell change, a carrier
  that stopped routing the session, an MTU or NAT state the network dropped.
  Uplink health notices (device-bound probes to the connectivity-check address
  fail and the link reads `down`), but nothing acted on it: the link stayed
  dead until someone replugged the modem. A NetworkManager down/up of the same
  profile is the one action taken here.

  The probe is HTTP to one address, so its failure is weaker evidence than the
  link's own stream traffic. A reconnect is due only when all of these hold:

  - somebody keeps the profile up, and its path is known to work.
    Cellular preparation owns it (autoconnect `no` and a live preparation
    grant), or NetworkManager autoconnects it and it is either an automatic
    profile or one that has worked with the settings it has now since the
    backend started (`settingsSeen`): it passed a probe while no stream ran,
    or it carried data of the stream that is running. A box that streams from
    boot on never probes such a link by itself, so that second proof is the
    only one it can give; it counts for that stream alone, and after it for
    one attempt on the same activation if it went silent under the stream
    or was lost with it and no other link is up. A carrier page is an
    answer and cannot establish silence. NetworkManager
    redials a bearer the network drops, but one that stays connected and
    empty looks fine to it, so such a modem was lost until somebody stepped
    in. A hand-entered APN that has shown neither may lead into a network
    that answers no probe, and is left alone. If the reconnect's `up` fails or
    never goes out, the redial in `modem-ready-activation.ts` or
    NetworkManager brings the profile back;
  - the modem's health record is `down`, its latest evidence is a failed
    probe, and at least DEAD_BEARER_MIN_FAILURES probes in a row have failed
    since the last success. While the image's CLAT service translates for an
    IPv6-only modem, that record is its `clat<N>` TUN's: an IPv4 stream goes
    out there, and a dead bearer keeps the translator's lease up for minutes,
    so skipping such a modem left it dead for that whole time. Both the TUN
    and the native IPv6 address ride the same bearer, so a translated modem
    whose native IPv6 still reads `up` with fresh evidence is not
    reconnected, and one whose TUN has no record yet is left alone. Both
    records count only while fresh: a native record that stopped refreshing
    vetoes nothing, and a TUN record that stopped refreshing is no outage
    (the hold restarts once fresh evidence returns);
  - while a stream runs, the sender's own per-link evidence says this
    interface carries nothing (`linkCarryingState`: its byte counter stood
    still across fresh snapshots, CLAT translator traffic counted for its
    modem, or the sender holds no link on it at all). A link that moves stream
    data is not dead, whatever the probe says, and a row's mere presence
    proves nothing: the sender keeps a row for every uplink in its IP list.
    When the evidence is missing, stale or too short ("unknown"), nothing
    happens;
  - NetworkManager reports the device connected (state 100) and ModemManager
    the modem registered or connected, and the modem is not searching for a
    network. ModemManager keeps a session, and "connected", while the modem
    searches: in a tunnel a reconnect can only fail, and the session it takes
    down would have carried data again right after it;
  - this module has seen the outage continuously for 60 s while an
    independent uplink (another physical link, not a translator, tunnel or this
    modem) is up, or for 300 s when none is; time is monotonic, never wall
    clock;
  - reconnects of one modem are spaced 60, 120, 240, 480, then 900 s apart and
    no dial or reconnect of it ran in the last 60 s (one clock shared with the
    redial); the spacing resets after five minutes up;
  - the modem's background lease is free (never during replay, on a blocked
    identity, or while a stream is being launched), and everything is read
    again under it;
  - right before the `down`, with no await in between: the stream state and
    the count of started streams are still what the reads began with, and the
    lifecycle interlock is free. That background lease is journal-only and does
    not refuse a Stream Start, so a start could otherwise be admitted during
    the owner reads and launch onto a link that goes down a moment later. A
    skip caused by stream activity, or a stream started since the outage
    began, restarts the outage hold, at most DEAD_BEARER_MAX_HOLD_RESTARTS
    times per outage; a skip because another modem change holds the
    interlock does neither. Nor does a Start that failed: nothing went out on
    any link, and with the only link dead every try to bring the stream back
    would put off the reconnect it is waiting for.

  The ordinary poll samples stream traffic and the count of started streams
  again after the owner reads. Carrying traffic seen before the reads ends the
  old outage even if the stream has stopped by the decision. A hold restarted
  by a new stream counts from the later sample. Unknown stream traffic vetoes
  the poll and can restart the hold within the same cap.

  The interlock is held from just before the `down` until NetworkManager shows
  the device has let go of the connection, at most LINK_TEARDOWN_MAX_HOLD_MS,
  and the link is marked pending (`network/link-teardown-pending.ts`) so the
  bond leaves it out. A Start that arrives meanwhile waits. A teardown that has
  not settled by the bound is re-marked and gets no `up`. Every status poll
  (they can overlap, so it skips links still in flight) re-marks such a link
  while its device reads deactivating, keeps the mark when the device cannot be
  read, and lifts it once the device reads settled or when no profiled modem or
  NM device owns it any more. A startup scan marks a link NetworkManager still
  shows deactivating. The `up` follows
  only onto a free device (disconnected, no active connection), so a profile
  that activated after the `down` is left alone; it is an ordinary background
  dial and not held.

  A failed `up` raises the modem's data-call warning; the redial picks the
  profile up from NetworkManager state 30. No journal entry is written for
  the down/up: after a crash between the two, first activation and the redial
  both dial the owned profile again.

  DATA-PATH CHECK AFTER A CHANGE THIS BACKEND MADE. A network-type write
  (`data-path-check.ts`) or a module restart (`usb-modem-restart.ts`) can
  leave the bearer up and empty while ModemManager and NetworkManager both
  read connected: measured on an FM350-GL, 2 of 2 plain mode writes lost the
  data session within 9 s, and nothing brought it back for 7 minutes. For
  DATA_CHECK_BOUND_MS after such a change the modem is checked whatever owns
  its profile (the change was ours, so a manual profile is no reason to stay
  out), on the same evidence as above: the bearer state and the probes.
  The hold is DATA_CHECK_SETTLE_MS with or without another uplink, counted
  from when health read the path down and, after a step, from that step: the
  status poll runs every 30 s, so a hold of a whole minute would land on
  every third poll rather than every second. After a gap in coverage it counts
  from the first look with a network again. After a step only failures
  counted since that step make an outage (`stepFailures`): a modem that has
  only just registered again is not judged on what failed before. Two more
  states count as the same lost path, though no probe proves them, so each
  has to be seen for the whole hold: a registered modem whose profile stays
  inactive (NetworkManager state 30; a carrier start quirk refused the first
  call after a module restart), unless NetworkManager says someone took it
  down, and a session that reads up while its interface holds no address.
  The steps are bounded and logged:

  - one reconnect, as above;
  - if the path is still dead one hold after that reconnect, one ModemManager
    restart. It takes every modem's link down for a few seconds, so it is a
    disruptive action: it runs only when the disruptive-action gate allows
    (no stream, no unknown stream state, no update work), under a service
    reservation that refuses a Stream Start until systemd shows the restart
    done, with the teardown hold taken and every modem link marked pending
    as for a reconnect. The bound is read again, the hold taken and the
    links marked only in the synchronous step in which the reservation is
    granted, right before the command: a restart the gate refuses takes no
    link out of a running stream's bond. On that FM350 ModemManager could
    not take the session down (the modem no longer knew the context), kept
    it listed as connected and handed NetworkManager the same dead session
    again; only a ModemManager restart brought data back;
  - then the check ends: it passes when a probe has got through on a fresh
    `up` record at least DATA_CHECK_SETTLE_MS after its last step, and fails
    with a warning when the path is still dead after both steps.

  While a stream runs a check takes no step of its own, whatever the sender
  reports about the link: a profile the rules above cover is recovered by
  them, any other is left alone, and the check's hold starts again when the
  stream has ended. Nor does a check end while a stream runs. It does not
  pass: health takes the sender's row for its probe then, so an `up` record
  with counted successes is no proof that a probe got through, and for up to
  one round after the stream that record is still the one health holds. And
  it does not run out: a stream can outlast the bound, and the modem is as
  dead after it. Both the settle and the bound therefore count from the last
  poll that saw a stream running or just ended (`checkAfterStreamSample`),
  and the check goes on from the step it had reached. A step's failure count
  is sampled in the synchronous step that sends it, and a record gone stale
  is no outage for a check.

  No step is sent past the bound, also when the reads of a poll that began
  inside it ran over, and a check ends at its bound whether or not its modem
  is listed. A stable key names a port, so a check is tied to the modem it
  was first seen with; another modem on that port ends it.

  Independently of any check, a modem whose bearer reads connected while its
  probes have failed or its interface holds no address (and no stream
  traffic says otherwise) is marked `data_path_lost`, so its row says "No
  data" instead of "Connected". Once set, only data that flows takes it back
  (`dataPathStillLost`): a reconnect removes the interface's health record
  for some seconds, a new record starts out `up` before any probe ran, and
  ModemManager's state can be unreadable for a while; none of that is a sign
  of data. A modem listed again under a new id carries the state over
  (`carryDataPathLost`); until its stored state is there, the D-Bus view of
  a modem on that port reads the port's last answer (`dataPathLostOnPort`).

  A carrier that answers every probe with its own web page (a used-up or
  blocked SIM) marks it `carrier_page`: the row says "No data" with that
  reason. It is no outage, since a reconnect gets the same page again.
*/

import { createHash } from "node:crypto";
import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import {
	clatTranslationForTun,
	clatTunForParent,
	isClatTunName,
} from "../network/clat-translation.ts";
import {
	linkTeardownPendingIfnames,
	setLinkTeardownPending,
} from "../network/link-teardown-pending.ts";
import {
	nmConnect,
	nmConnGetFields,
	nmDisconnect,
} from "../network/network-manager.ts";
import {
	answersWithPage,
	type UplinkHealthRecord,
} from "../network/uplink-health/model.ts";
import {
	getUplinkHealthEngine,
	onUplinkHealthChange,
} from "../network/uplink-health/state.ts";
import {
	LINK_TEARDOWN_MAX_HOLD_MS,
	linkTeardownRefusal,
	startedStreamCount,
	tryAcquireLinkTeardown,
} from "../streaming/lifecycle-admission.ts";
import type { LinkCarryingState } from "../streaming/link-progress.ts";
import { linkCarryingState } from "../streaming/link-telemetry.ts";
import { getStreamLifecycleState } from "../streaming/stream-lifecycle-status.ts";
import { lostStream } from "../streaming/stream-reconnect-wiring.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import type { DisruptiveActionDecision } from "../system/disruptive-action-gate.ts";
import type { RecoveryTrafficVeto } from "./automatic-recovery-codes.ts";
import {
	clearRecoveryLog,
	noteRecoveryLeaseRefusal,
	noteRecoveryTrafficVeto,
} from "./automatic-recovery-log.ts";
import { automaticActivationReady } from "./cellular-preparation.ts";
import {
	type DataPathCheckCause,
	dataPathLostSeen,
	takeDataPathCheckRequests,
} from "./data-path-check.ts";
import { modemIdentityTagForId } from "./mode-choice-identity.ts";
import {
	findModemNmDeviceForConnection,
	readModemNmDeviceProp,
	resolveModemNmDeviceForConnection,
} from "./modem-nm-device.ts";
import {
	lastModemDialAt,
	modemDialClock,
	NM_REASON_USER_REQUESTED,
	noteModemDial,
	oweModemDial,
	singleDeviceValue,
} from "./modem-ready-activation.ts";
import {
	type ModemId,
	readModemNetworkRegistration,
	readModemRegistrationState,
} from "./modem-registration.ts";
import { broadcastModems } from "./modem-status.ts";
import {
	getModem,
	getModemIds,
	type Modem,
	modemRegistrationToken,
	setModem,
} from "./modems-state.ts";
import { modemStableKeyForId } from "./mutation-identity.ts";
import {
	backgroundModemRefusal,
	withBackgroundModemLease,
} from "./mutation-lease.ts";
import { lastModemRestartAt } from "./usb-modem-restart.ts";

export const DEAD_BEARER_HOLD_MS = 60_000;
export const DEAD_BEARER_ALONE_HOLD_MS = 300_000;
export const DEAD_BEARER_STABLE_MS = 300_000;
export const DEAD_BEARER_AFTER_DIAL_MS = 60_000;
export const DEAD_BEARER_MIN_FAILURES = 6;
export const DEAD_BEARER_SPACING_MS = [
	60_000, 120_000, 240_000, 480_000, 900_000,
] as const;
/** Stream activity restarts one outage's hold at most this many times. */
export const DEAD_BEARER_MAX_HOLD_RESTARTS = 3;
/** How often a teardown reads the device while it waits for it to settle. */
export const DEAD_BEARER_SETTLE_POLL_MS = 250;
/** How long a data-path check after a change of ours runs at most. */
export const DATA_CHECK_BOUND_MS = 10 * 60_000;
/**
 * How long a check lets the path settle before it judges it: a link reading
 * `up` this long after the last step passes, a path dead this long gets the
 * next step. Health needs three failed 5 s rounds to read `down`; the measured
 * loss after a mode write showed 20 s after it.
 */
export const DATA_CHECK_SETTLE_MS = 45_000;
/**
 * The ModemManager restart command's own budget, shorter than the link
 * teardown hold a Stream Start waits for. A restart that has not finished by
 * then keeps its disruptive-action reservation until systemd shows the job
 * settled, so a Start is refused rather than launched into it.
 */
export const MODEM_MANAGER_RESTART_TIMEOUT_MS = 5_000;
/**
 * How long a session that reads up while its interface holds no address has to
 * be seen before its row says "No data": NetworkManager can read activated a
 * moment before health has sampled the new address.
 */
export const NO_ADDRESS_CONFIRM_MS = 10_000;

/** One modem's data-path check after a change this backend made. */
export interface DataPathCheck {
	readonly cause: DataPathCheckCause;
	/** Monotonic time the check began. */
	readonly since: number;
	/** Monotonic time of the check's reconnect, once it ran. */
	readonly reconnectedAt?: number;
	/** Monotonic time of the check's ModemManager restart, once it ran. */
	readonly modemManagerRestartedAt?: number;
	/** A restart that had to wait was logged once already. */
	readonly skipLogged?: true;
	/**
	 * The link's failed-probe count when the last step was sent. Failures from
	 * before a step say nothing about the session after it.
	 */
	readonly stepFailures?: number;
	/** The modem the check was started for, once it was seen (a keyed tag). */
	readonly identity?: string;
	/**
	 * Monotonic time of the last look at which a stream ran, or had run since
	 * the look before. The time under a stream is no part of a check: its
	 * settle, its holds and its bound count from here.
	 */
	readonly streamAt?: number;
	/** At the last look a stream ran, or one had just come and gone. */
	readonly streamRan?: true;
	/** Streams started at the last look (`startedStreamCount`). */
	readonly streamCycle?: number;
}

/**
 * Pure: the check after a look at the stream. A stream that runs, one that
 * ran at the look before and one started in between (it may have come and
 * gone) all move `streamAt` to this look. The look after one that came and
 * went counts as well, as it does after one that was seen running.
 */
export function checkAfterStreamSample(
	check: DataPathCheck,
	sample: {
		readonly now: number;
		readonly streaming: boolean;
		readonly streamCycle: number;
	},
): DataPathCheck {
	const { streamRan: _ran, ...rest } = check;
	const started =
		check.streamCycle !== undefined && check.streamCycle !== sample.streamCycle;
	const seen = sample.streaming || check.streamRan === true || started;
	return {
		...rest,
		streamCycle: sample.streamCycle,
		...(seen ? { streamAt: sample.now } : {}),
		...(sample.streaming || started ? { streamRan: true as const } : {}),
	};
}

/**
 * Pure: a check past its bound takes no further step. The bound counts from
 * the check's start or from the last poll that saw a stream, whichever is
 * later, so it does not run out under a stream.
 */
export function checkExpired(check: DataPathCheck, now: number): boolean {
	return (
		now - Math.max(check.since, check.streamAt ?? check.since) >
		DATA_CHECK_BOUND_MS
	);
}

function lastCheckStep(check: DataPathCheck): number {
	return Math.max(
		check.since,
		check.reconnectedAt ?? check.since,
		check.modemManagerRestartedAt ?? check.since,
	);
}

/** When the check last stepped; undefined before its first step. */
function lastStepOf(check: DataPathCheck): number | undefined {
	if (
		check.reconnectedAt === undefined &&
		check.modemManagerRestartedAt === undefined
	)
		return undefined;
	return lastCheckStep(check);
}

export interface DeadBearerMemory {
	/** Reconnects since the link last read `up` for DEAD_BEARER_STABLE_MS. */
	readonly reconnects: number;
	readonly lastReconnect?: number;
	readonly upSince?: number;
	/** Monotonic time this module first saw the current outage. */
	readonly downSince?: number;
	/** `streamCycle` when `downSince` was set. */
	readonly cycle?: number;
	/** Times stream activity restarted this outage's hold. */
	readonly holdRestarts?: number;
	/** The modem was found without a network: the next hold starts afresh. */
	readonly searched?: true;
}

export interface DeadBearerInput {
	/** Monotonic milliseconds. */
	readonly now: number;
	readonly record: UplinkHealthRecord | undefined;
	/** An independent uplink reads `up` with fresh evidence. */
	readonly otherUplinkUp: boolean;
	/** The profile is preparation-owned (autoconnect no + live grant). */
	readonly owned: boolean;
	/**
	 * NetworkManager keeps the profile up (autoconnect yes), and it is known or
	 * expected to carry data.
	 */
	readonly recoverable?: boolean;
	/** Translated, and the modem's own native IPv6 reads `up`, not stale. */
	readonly nativeAnswers: boolean;
	/**
	 * `idle` when no stream runs; otherwise the sender's verdict on whether
	 * stream data goes out on this interface (`linkCarryingState`).
	 */
	readonly stream: "idle" | LinkCarryingState;
	/** The link carried traffic before the decision's fresh stream sample. */
	readonly carriedBeforeDecision?: boolean;
	/** NetworkManager device state code of the modem's profile. */
	readonly nmState: string | undefined;
	/** ModemManager `modem.generic.state`. */
	readonly mmState: string | undefined;
	/** ModemManager's 3GPP registration, read only while it says connected. */
	readonly registration?: string | undefined;
	/** Monotonic time of the last dial or reconnect of this modem. */
	readonly lastDial: number | undefined;
	/** Streams started so far (`startedStreamCount`). */
	readonly streamCycle: number;
	/** Monotonic time of the stream sample when newer than the path sample. */
	readonly streamSampleAt?: number;
	readonly memory: DeadBearerMemory;
	/** A data-path check after a change of ours is running. */
	readonly check?: DataPathCheck;
	/** The health record is not past its `staleAt`; absent means fresh. */
	readonly recordFresh?: boolean;
	/** How long health has read this record's state, when it reads down. */
	readonly downFor?: number;
	/**
	 * Something keeps this profile up: preparation owns it, or NetworkManager
	 * autoconnects it. A profile left down on purpose is not brought up.
	 */
	readonly keptUp?: boolean;
	/**
	 * NetworkManager's reason for the profile being down is a disconnect someone
	 * asked for. Undefined when it was not read or could not be.
	 */
	readonly downOnRequest?: boolean;
}

export interface DeadBearerDecision {
	readonly action: "none" | "wait" | "reconnect" | "restart_modem_manager";
	readonly reason: string;
	readonly memory: DeadBearerMemory;
	readonly trafficVeto?: RecoveryTrafficVeto;
	/** Set when a running data-path check has its answer. */
	readonly verdict?: "passed" | "failed";
}

export function deadBearerSpacing(reconnects: number): number {
	return (
		DEAD_BEARER_SPACING_MS[
			Math.min(Math.max(reconnects, 0), DEAD_BEARER_SPACING_MS.length - 1)
		] ?? 900_000
	);
}

function outageRecord(record: UplinkHealthRecord | undefined): boolean {
	return (
		record?.state === "down" &&
		record.reason === "probe_failed" &&
		record.probes.failures >= DEAD_BEARER_MIN_FAILURES
	);
}

/** Health reads the link down on failed probes, however many so far. */
function downOnProbes(record: UplinkHealthRecord | undefined): boolean {
	return record?.state === "down" && record.reason === "probe_failed";
}

/** Health reads the link down because its interface holds no address. */
function downWithoutAddress(record: UplinkHealthRecord | undefined): boolean {
	return record?.state === "down" && record.reason === "definitive_loss";
}

function modemRegistered(mmState: string | undefined): boolean {
	return mmState === "registered" || mmState === "connected";
}

/**
 * Pure: a probe got through on this path. A new interface's record starts out
 * `up` before any probe ran, and stays `up` through its first failed rounds,
 * so `up` alone is no evidence that data flows.
 */
export function pathAnswers(
	input: Pick<DeadBearerInput, "record" | "recordFresh">,
): boolean {
	return (
		input.record?.state === "up" &&
		input.recordFresh !== false &&
		input.record.probes.successes > 0
	);
}

/**
 * A failed-probe outage on failures counted since the check's last step: the
 * count restarts when the interface went away in between, and otherwise has to
 * grow by a full outage's worth.
 */
function outageSinceStep(
	record: UplinkHealthRecord | undefined,
	check: DataPathCheck | undefined,
): boolean {
	if (record === undefined || !outageRecord(record)) return false;
	const at = check?.stepFailures;
	if (at === undefined) return true;
	const { failures } = record.probes;
	return (failures < at ? failures : failures - at) >= DEAD_BEARER_MIN_FAILURES;
}

/**
 * Pure: the bearer reads connected (NetworkManager activated, ModemManager
 * registered or connected) while health reads the link down on fresh failed
 * probes, or because its interface holds no address, or while round after
 * round gets the carrier's own web page, and no stream traffic says otherwise.
 * The row then must not say "Connected". Saying so takes nothing down, so it
 * does not wait for the DEAD_BEARER_MIN_FAILURES a reconnect needs.
 */
export function dataPathLost(input: DeadBearerInput): boolean {
	return (
		input.recordFresh !== false &&
		(downOnProbes(input.record) ||
			downWithoutAddress(input.record) ||
			answersWithPage(input.record)) &&
		!input.nativeAnswers &&
		input.carriedBeforeDecision !== true &&
		(input.stream === "idle" || input.stream === "not_carrying") &&
		input.nmState === "100" &&
		modemRegistered(input.mmState)
	);
}

/**
 * Pure: a row that read "No data" at `seenAt` keeps saying so on a sample
 * that no longer proves it. Only data that flows takes it back: a probe that
 * got through, the native path, or stream traffic. A reconnect swaps the
 * interface and its health record with it, and ModemManager can go on reading
 * connected throughout: a missing, stale or untested record is no evidence
 * that data flows, and neither is a ModemManager state that could not be read
 * (the row shows "No data" only on a registered or connected modem anyway).
 * The state stands under a check, and while the session still reads up or
 * cannot be read. Once the session reads down it stands for the time health
 * needs to judge the path again.
 */
export function dataPathStillLost(
	input: DeadBearerInput,
	seenAt: number,
): boolean {
	if (pathAnswers(input)) return false;
	if (
		input.nativeAnswers ||
		input.stream === "carrying" ||
		input.carriedBeforeDecision === true
	)
		return false;
	if (input.check !== undefined) return true;
	if (input.nmState === undefined || input.nmState === "100") return true;
	return input.now - seenAt < DATA_CHECK_SETTLE_MS;
}

function without(
	memory: DeadBearerMemory,
	key: "downSince" | "upSince",
): DeadBearerMemory {
	if (key === "upSince") {
		const { upSince: _dropped, ...rest } = memory;
		return rest;
	}
	const { downSince: _since, cycle: _cycle, ...rest } = memory;
	return rest;
}

/**
 * Restart the outage hold because a stream came, went or was being admitted,
 * unless that already happened DEAD_BEARER_MAX_HOLD_RESTARTS times this
 * outage: a stream flapping at every eligible poll would otherwise keep a dead
 * link dead indefinitely. Past the cap, the protections at the teardown itself
 * (the stream re-check and the interlock) still apply.
 */
export function restartOutageHold(memory: DeadBearerMemory): DeadBearerMemory {
	const restarts = memory.holdRestarts ?? 0;
	if (restarts >= DEAD_BEARER_MAX_HOLD_RESTARTS) return memory;
	return { ...without(memory, "downSince"), holdRestarts: restarts + 1 };
}

/** Pure: what to do about one modem's path this poll. */
export function decideDeadBearer(input: DeadBearerInput): DeadBearerDecision {
	const { now, record } = input;
	// Noted here because a look in a short gap can end before it gets to the
	// registration below. It stands until a hold starts or data flows.
	const { searched: before, ...known } = input.memory;
	const searched =
		input.registration === "searching" ||
		(before === true && !pathAnswers(input));
	let memory: DeadBearerMemory = searched ? { ...known, searched } : known;
	if (record?.state === "up") {
		const { holdRestarts: _restarts, ...rest } = without(memory, "downSince");
		memory = rest;
		const upSince = memory.upSince ?? now;
		memory =
			now - upSince >= DEAD_BEARER_STABLE_MS
				? { ...memory, reconnects: 0, upSince }
				: { ...memory, upSince };
		// A record from before the change still reads `up` for a few rounds, so
		// the check passes only once the settle has gone by, and only on a
		// record a probe has earned. Under a stream the sender's row stands in
		// for the probe, and the record it leaves behind lasts a round into the
		// time after: no pass while a stream runs, and the settle starts again
		// at the last poll that saw one.
		const passed =
			input.check !== undefined &&
			input.stream === "idle" &&
			pathAnswers(input) &&
			now - Math.max(lastCheckStep(input.check), input.check.streamAt ?? 0) >=
				DATA_CHECK_SETTLE_MS;
		return {
			action: "none",
			reason: "link up",
			memory,
			...(passed ? { verdict: "passed" as const } : {}),
		};
	}
	memory = without(memory, "upSince");
	// While a stream runs a check takes no step of its own. Recovery is then
	// what it is without one: only for a profile that is owned or recoverable,
	// on a link the sender reports idle, after the longer holds.
	const check = input.stream === "idle" ? input.check : undefined;
	// No outage now: the next one starts with a fresh restart count.
	const none = (reason: string): DeadBearerDecision => {
		const { holdRestarts: _restarts, ...rest } = without(memory, "downSince");
		return { action: "none", reason, memory: rest };
	};
	if (
		input.carriedBeforeDecision === true &&
		(input.stream === "idle" || input.stream === "not_carrying")
	)
		return none("stream traffic carried before the owner reads");
	// A change of ours is checked whoever owns the profile.
	if (!input.owned && input.recoverable !== true && check === undefined) {
		// Its check waits out the stream, and the time under it is no evidence:
		// the hold starts again once the stream has ended.
		if (input.check !== undefined)
			return {
				action: "wait",
				reason: "a stream runs",
				memory: { ...memory, downSince: now, cycle: input.streamCycle },
			};
		return none(
			"nobody keeps the profile up, or it is not known to have worked",
		);
	}
	if (input.nativeAnswers) return none("native path answers");
	// After a change of ours, a registered modem whose profile never came back
	// up has no data path either. Only a profile something keeps up counts: one
	// the operator took down stays down, whatever its autoconnect setting says.
	const inactive =
		check !== undefined &&
		input.keptUp === true &&
		input.nmState === "30" &&
		input.downOnRequest === false &&
		modemRegistered(input.mmState);
	// Nor has a session that reads up while its interface holds no address.
	// Health calls that a loss without probing it.
	const noAddress =
		check !== undefined &&
		input.recordFresh !== false &&
		downWithoutAddress(record) &&
		input.nmState === "100";
	// No probe proves these two, so they have to be seen for the whole hold.
	const unprobed = inactive || noAddress;
	// A check counts only what health reads now: a record gone stale proves
	// nothing about the time since its last step.
	const probed =
		outageSinceStep(record, check) &&
		(check === undefined || input.recordFresh !== false);
	if (!probed && !unprobed) return none("no failed-probe outage");
	// Only positive evidence of no traffic lets a live link go; "unknown" is
	// not that evidence.
	if (input.stream === "carrying")
		return {
			...none("carrying stream traffic"),
			trafficVeto: "carrying_stream_traffic",
		};
	if (input.stream === "unknown") {
		const reason = "stream traffic on this link unknown";
		const trafficVeto = "stream_traffic_unknown";
		if (
			input.carriedBeforeDecision === true ||
			input.nmState !== "100" ||
			!modemRegistered(input.mmState)
		)
			return { ...none(reason), trafficVeto };
		// Unknown traffic vetoes teardown without proving the outage ended.
		// Restart only a hold that has begun and still has restarts left.
		return {
			action: "wait",
			reason,
			memory:
				memory.downSince === undefined ? memory : restartOutageHold(memory),
			trafficVeto,
		};
	}
	if (!inactive && input.nmState !== "100") return none("bearer not connected");
	if (!modemRegistered(input.mmState)) return none("modem not registered");
	// The hold counts from when the network is back.
	if (input.registration === "searching") return none("no coverage");
	// A stream started since the outage began (one that came and went between
	// two polls included) makes the time before it no evidence about the link.
	let heldAgain = false;
	if (memory.downSince !== undefined && memory.cycle !== input.streamCycle) {
		memory = restartOutageHold(memory);
		heldAgain = memory.downSince === undefined;
	}
	// Under a check a failed-probe outage's hold counts from when health read
	// the path down and, after a step, from that step (the failures counted
	// since began no earlier), not from the poll that happened to see it.
	const checkedFrom = heldAgain
		? (input.streamSampleAt ?? now)
		: check === undefined || unprobed
			? now
			: (lastStepOf(check) ?? now - (input.downFor ?? 0));
	// Nor from before the last look that saw a stream: the check took no step
	// under it, and its hold starts again once the stream is gone. Nor from
	// before the first look that found a network again.
	const { searched: gap, ...held } = memory;
	const downSince = Math.max(
		memory.downSince ?? checkedFrom,
		check?.streamAt ?? Number.NEGATIVE_INFINITY,
		gap ? now : Number.NEGATIVE_INFINITY,
	);
	memory = { ...held, downSince, cycle: input.streamCycle };
	const hold =
		check !== undefined
			? DATA_CHECK_SETTLE_MS
			: input.otherUplinkUp
				? DEAD_BEARER_HOLD_MS
				: DEAD_BEARER_ALONE_HOLD_MS;
	if (now - downSince < hold)
		return { action: "wait", reason: "outage shorter than the hold", memory };
	if (
		input.lastDial !== undefined &&
		now - input.lastDial <
			(check !== undefined ? DATA_CHECK_SETTLE_MS : DEAD_BEARER_AFTER_DIAL_MS)
	)
		return { action: "wait", reason: "dialled recently", memory };
	if (check !== undefined) return decideCheckStep(check, now, memory);
	if (
		memory.reconnects > 0 &&
		memory.lastReconnect !== undefined &&
		now - memory.lastReconnect < deadBearerSpacing(memory.reconnects - 1)
	)
		return {
			action: "wait",
			reason: "spacing after the last reconnect",
			memory,
		};
	return {
		action: "reconnect",
		reason: input.otherUplinkUp
			? "probes fail on this path while another uplink is up"
			: "probes fail on every path for longer than the alone hold",
		memory: { reconnects: memory.reconnects + 1, lastReconnect: now },
	};
}

/** The next step of a data-path check whose path is still dead after the hold. */
function decideCheckStep(
	check: DataPathCheck,
	now: number,
	memory: DeadBearerMemory,
): DeadBearerDecision {
	const after =
		check.cause === "network-type"
			? "a network type change"
			: "a module restart";
	// Each step starts a fresh hold from its own time: the outage must be
	// seen again after it.
	const stepped: DeadBearerMemory = {
		reconnects: memory.reconnects + 1,
		lastReconnect: now,
	};
	if (check.reconnectedAt === undefined)
		return {
			action: "reconnect",
			reason: `no data after ${after}`,
			memory: stepped,
		};
	if (check.modemManagerRestartedAt === undefined)
		return {
			action: "restart_modem_manager",
			reason: `no data after ${after} and a reconnect`,
			memory: { ...stepped, reconnects: memory.reconnects },
		};
	return {
		action: "none",
		reason: `no data after ${after}, a reconnect and a ModemManager restart`,
		memory,
		verdict: "failed",
	};
}

/**
 * The decision on a sample's evidence alone: unknown stream traffic is no
 * evidence either way, so it is read as no stream. `none` here means the
 * sample shows the outage over (or the modem no candidate), whatever the
 * stream does.
 */
function onLinkEvidence(input: DeadBearerInput): DeadBearerDecision {
	return decideDeadBearer(
		input.stream === "unknown" ? { ...input, stream: "idle" } : input,
	);
}

export interface DeadBearerDeps {
	/** Monotonic milliseconds, the same base as the shared dial clock. */
	readonly now: () => number;
	readonly ids: () => readonly ModemId[];
	readonly stableKey: typeof modemStableKeyForId;
	readonly health: (iface: string) => UplinkHealthRecord | undefined;
	readonly healthList: () => readonly UplinkHealthRecord[];
	/** The physical modem interface a CLAT TUN translates for, if any. */
	readonly clatParent: (iface: string) => string | undefined;
	/** The TUN of a usable CLAT translation for this modem interface. */
	readonly clatTun: (parent: string) => string | undefined;
	readonly streaming: () => boolean;
	/** The sender's per-link verdict; CLAT translator rows count for the modem. */
	readonly carrying: (iface: string) => LinkCarryingState;
	/** Wall clock, only to compare with health record timestamps. */
	readonly wallNow: () => number;
	readonly readAutoconnect: (uuid: string) => Promise<string | undefined>;
	readonly automaticReady: typeof automaticActivationReady;
	readonly nmState: (uuid: string) => Promise<string | undefined>;
	readonly mmState: typeof readModemRegistrationState;
	readonly registration: typeof readModemNetworkRegistration;
	readonly lastDial: (key: string) => number | undefined;
	readonly noteDial: (key: string, uuid?: string) => void;
	/** This module took the profile down and sent no `up`. */
	readonly oweDial: (key: string, uuid: string) => void;
	readonly disconnect: (uuid: string) => Promise<unknown>;
	readonly connect: (uuid: string, timeout: number) => Promise<boolean>;
	readonly mutate: typeof withBackgroundModemLease;
	/** The interlock across the `down`; undefined when a stream or transition holds it. */
	readonly holdTeardown: typeof tryAcquireLinkTeardown;
	/** Why the hold was refused: stream activity, or another modem change. */
	readonly teardownRefusal: typeof linkTeardownRefusal;
	readonly streamCycle: typeof startedStreamCount;
	readonly lifecycle: typeof getStreamLifecycleState;
	readonly streamLost: typeof lostStream;
	/** The NM device that carries a connection UUID; `null` absent, undefined unreadable. */
	readonly resolveDevice: (uuid: string) => Promise<string | null | undefined>;
	/** NM device state code and active connection; undefined when unreadable. */
	readonly deviceState: (device: string) => Promise<NmDeviceState | undefined>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly markPending: typeof setLinkTeardownPending;
	readonly pendingIfnames: typeof linkTeardownPendingIfnames;
	/** Data-path checks asked for since the last poll (`data-path-check.ts`). */
	readonly takeCheckRequests: typeof takeDataPathCheckRequests;
	/** When this modem's last module restart was attempted (any clock; compared for change only). */
	readonly lastModuleRestart: (stableKey: string) => number | undefined;
	/** The disruptive-action gate's answer for a ModemManager restart now. */
	readonly restartGate: () => Promise<DisruptiveActionDecision>;
	/**
	 * Restart ModemManager under a disruptive-action reservation. `begin` runs
	 * once the reservation is granted, in the same synchronous step, right
	 * before the command; when it answers false nothing is sent.
	 */
	readonly restartModemManager: (
		begin: () => boolean,
	) => Promise<ModemManagerRestartResult>;
	/** NetworkManager's reason code for the profile's device state; undefined when unreadable. */
	readonly nmStateReason: (uuid: string) => Promise<string | undefined>;
	/** A keyed tag of the modem's equipment identifier, when it is known. */
	readonly identity: (id: ModemId) => string | undefined;
	/**
	 * Names the activation that has this profile up on this interface, a new
	 * one for every dial; undefined while it is not up there, or unreadable.
	 */
	readonly activation: (
		uuid: string,
		iface: string,
	) => Promise<string | undefined>;
	/** Publish rows whose "No data" state changed. */
	readonly broadcast: (ids: readonly ModemId[]) => void;
}

export interface NmDeviceState {
	/** `GENERAL.STATE` code: 100 activated, 110 deactivating, 30 disconnected. */
	readonly state: string;
	/** `GENERAL.CON-UUID`, undefined when no connection is active on it. */
	readonly connection: string | undefined;
}

async function readDeviceState(
	device: string,
): Promise<NmDeviceState | undefined> {
	const state = singleDeviceValue(
		await readModemNmDeviceProp(device, "GENERAL.STATE"),
	)?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
	if (state === undefined) return undefined;
	const connection = await readModemNmDeviceProp(device, "GENERAL.CON-UUID");
	if (connection === undefined) return undefined;
	const uuid = connection[0]?.trim();
	return {
		state,
		connection:
			uuid === undefined || uuid === "" || uuid === "--" ? undefined : uuid,
	};
}

async function readNmState(uuid: string): Promise<string | undefined> {
	const device = await resolveModemNmDeviceForConnection(uuid);
	if (device === undefined) return undefined;
	const raw = singleDeviceValue(
		await readModemNmDeviceProp(device, "GENERAL.STATE"),
	);
	return raw?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
}

async function readNmStateReason(uuid: string): Promise<string | undefined> {
	const device = await resolveModemNmDeviceForConnection(uuid);
	if (device === undefined) return undefined;
	const raw = singleDeviceValue(
		await readModemNmDeviceProp(device, "GENERAL.REASON"),
	);
	return raw?.match(/^(\d+)(?: \([^()\r\n]+\))?$/)?.[1];
}

/** An activation keeps its D-Bus path for life, and no later one reuses it. */
async function readActivation(
	uuid: string,
	iface: string,
): Promise<string | undefined> {
	const fields = await nmConnGetFields(uuid, [
		"GENERAL.STATE",
		"GENERAL.IP-IFACE",
		"GENERAL.DBUS-PATH",
	] as const);
	const [state, on, path] = (fields ?? []).map((field) => field.trim());
	return state === "activated" && on === iface && path ? path : undefined;
}

const MODEM_MANAGER_UNIT = "ModemManager.service";

/** What a ModemManager restart came to; `refused` when the gate said no. */
export type ModemManagerRestartResult = "restarted" | "failed" | "refused";

// The gate's runtime adapter pulls in the update orchestrator, so it is loaded
// on use, as its other callers do.
async function readRestartGate(): Promise<DisruptiveActionDecision> {
	const { getDisruptiveActionDecision } = await import(
		"../system/disruptive-action-runtime.ts"
	);
	return getDisruptiveActionDecision();
}

/** The caller's last look said no: the reservation is handed back unused. */
class RestartNotBegun extends Error {}

/**
 * Restart ModemManager as a disruptive action: the reservation is taken on the
 * gate's answer in the same synchronous step, refuses a Stream Start and
 * update work while it is held, and is released only when the command
 * finished, or, after a timeout, once systemd shows the unit's job settled.
 *
 * `begin` is the caller's last look and runs in that same synchronous step,
 * after the reservation is granted and right before the command is sent. What
 * it does (marking links, taking the hold) therefore never happens for a
 * restart the gate refuses, and nothing awaits between it and the command.
 * When it answers false nothing is sent.
 */
export async function restartModemManagerUnderGate(
	begin: () => boolean,
	decision: () => DisruptiveActionDecision,
	restart: () => Promise<unknown> = () =>
		run("systemctl", ["restart", MODEM_MANAGER_UNIT], {
			timeout: MODEM_MANAGER_RESTART_TIMEOUT_MS,
		}),
): Promise<ModemManagerRestartResult> {
	const [{ withServiceReservation }, { DisruptiveActionRefusal }] =
		await Promise.all([
			import("../system/disruptive-service-reservation.ts"),
			import("../system/disruptive-action-reservation.ts"),
		]);
	try {
		await withServiceReservation(
			() => {
				if (!begin()) throw new RestartNotBegun();
				return restart();
			},
			{
				unit: MODEM_MANAGER_UNIT,
				decision,
				positiveFailure: (error) => error instanceof RestartNotBegun,
			},
		);
		return "restarted";
	} catch (error) {
		if (
			error instanceof DisruptiveActionRefusal ||
			error instanceof RestartNotBegun
		)
			return "refused";
		logger.warn("ModemManager restart failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return "failed";
	}
}

async function restartModemManagerService(
	begin: () => boolean,
): Promise<ModemManagerRestartResult> {
	const { getDisruptiveActionDecision } = await import(
		"../system/disruptive-action-runtime.ts"
	);
	return restartModemManagerUnderGate(begin, getDisruptiveActionDecision);
}

const defaultDeps: DeadBearerDeps = {
	now: modemDialClock,
	ids: getModemIds,
	stableKey: modemStableKeyForId,
	health: (iface) => getUplinkHealthEngine().get(iface),
	healthList: () => getUplinkHealthEngine().list(),
	clatParent: (iface) =>
		isClatTunName(iface) ? clatTranslationForTun(iface)?.parent : undefined,
	clatTun: clatTunForParent,
	streaming: getIsStreaming,
	carrying: linkCarryingState,
	wallNow: Date.now,
	readAutoconnect: async (uuid) =>
		(await nmConnGetFields(uuid, ["connection.autoconnect"] as const))?.[0],
	automaticReady: automaticActivationReady,
	nmState: readNmState,
	mmState: readModemRegistrationState,
	registration: readModemNetworkRegistration,
	lastDial: lastModemDialAt,
	noteDial: noteModemDial,
	oweDial: oweModemDial,
	disconnect: nmDisconnect,
	connect: nmConnect,
	mutate: withBackgroundModemLease,
	holdTeardown: tryAcquireLinkTeardown,
	teardownRefusal: linkTeardownRefusal,
	streamCycle: startedStreamCount,
	lifecycle: getStreamLifecycleState,
	streamLost: lostStream,
	resolveDevice: findModemNmDeviceForConnection,
	deviceState: readDeviceState,
	sleep: (ms) => Bun.sleep(ms),
	markPending: setLinkTeardownPending,
	pendingIfnames: linkTeardownPendingIfnames,
	takeCheckRequests: takeDataPathCheckRequests,
	lastModuleRestart: lastModemRestartAt,
	restartGate: readRestartGate,
	restartModemManager: restartModemManagerService,
	nmStateReason: readNmStateReason,
	identity: modemIdentityTagForId,
	activation: readActivation,
	broadcast: (ids) =>
		broadcastModems(Object.fromEntries(ids.map((id) => [id, true]))),
};

let deps = defaultDeps;
const memories = new Map<string, DeadBearerMemory>();
/** Running data-path checks, by stable key. */
const checks = new Map<string, DataPathCheck>();
/** The module restart each modem's last check was armed for. */
const restartsSeen = new Map<string, number>();
/** When each modem's path last read lost on the evidence, monotonic. */
const lostSeen = dataPathLostSeen;
/** The modem (a keyed tag) each of those was read on, where it is known. */
const lostIdentity = new Map<string, string>();
/** When a session without an address was first seen, monotonic. */
const noAddressSeen = new Map<string, number>();
/** What is known to have worked on a port, by stable key. */
interface SettingsSeen {
	/** The modem: its identity, or this registration where it has none. */
	readonly owner: string | symbol;
	/** A digest of the profile settings. */
	readonly settings: string;
	/** The last activation seen with these settings. */
	readonly activation?: string;
	/** The activation that was up before they were saved: it runs on the old. */
	readonly outdated?: string;
	/** First look at which an activation of these settings was up, monotonic. */
	readonly since?: number;
	/** A probe got through on them. */
	readonly answered: boolean;
	/** The last stream (by its count) whose data went out on them. */
	readonly carriedIn?: number;
	/** The activation that data went out over. */
	readonly carriedOn?: string;
	/** That activation has gone silent since, and not because of a Stop. */
	readonly silent?: boolean;
}
const settingsSeen = new Map<string, SettingsSeen>();
/** The same for a modem that cannot be named: it never replaces a named one. */
const unnamedSettingsSeen = new Map<string, SettingsSeen>();
/** The first look that saw no stream since the last one that did, monotonic. */
let idleSince: { readonly at: number; readonly cycle: number } | undefined;

/** The data-path check running for this modem, if any. */
export function runningDataPathCheck(
	stableKey: string,
): DataPathCheck | undefined {
	return checks.get(stableKey);
}

export function setDeadBearerDepsForTest(
	overrides: Partial<DeadBearerDeps> | null,
): void {
	deps = overrides === null ? defaultDeps : { ...defaultDeps, ...overrides };
	memories.clear();
	checks.clear();
	restartsSeen.clear();
	lostSeen.clear();
	lostIdentity.clear();
	noAddressSeen.clear();
	settingsSeen.clear();
	unnamedSettingsSeen.clear();
	idleSince = undefined;
	pendingSeeded = false;
	teardownsInFlight.clear();
	unsettledTeardowns.clear();
}

/** Another physical uplink is up: not a translator, tunnel or this modem. */
function independentUplinkUp(iface: string, wallNow: number): boolean {
	return deps
		.healthList()
		.some(
			(record) =>
				record.iface !== iface &&
				record.kind !== "other" &&
				!isClatTunName(record.iface) &&
				deps.clatParent(record.iface) === undefined &&
				record.state === "up" &&
				record.staleAt > wallNow,
		);
}

function streamState(iface: string): DeadBearerInput["stream"] {
	return deps.streaming() ? deps.carrying(iface) : "idle";
}

function pathObservation(iface: string, key: string) {
	const now = deps.now();
	const wallNow = deps.wallNow();
	const tun = deps.clatTun(iface);
	const native = deps.health(iface);
	// A translated modem is judged only on fresh evidence from its TUN: an
	// expired record says nothing about the bearer now.
	const tunRecord = tun === undefined ? undefined : deps.health(tun);
	const record =
		tun === undefined
			? native
			: tunRecord !== undefined && tunRecord.staleAt > wallNow
				? tunRecord
				: undefined;
	return {
		now,
		record,
		recordFresh: record === undefined || record.staleAt > wallNow,
		...(record?.state === "down"
			? { downFor: Math.max(0, wallNow - record.lastTransition) }
			: {}),
		otherUplinkUp: independentUplinkUp(iface, wallNow),
		nativeAnswers:
			tun !== undefined && native?.state === "up" && native.staleAt > wallNow,
		stream: streamState(iface),
		lastDial: deps.lastDial(key),
	};
}

/** Inputs read fresh; undefined when the modem is not a candidate at all. */
async function readInput(
	id: ModemId,
	key: string,
	memory: DeadBearerMemory,
	check: DataPathCheck | undefined,
	activation?: string,
): Promise<
	{ input: DeadBearerInput; uuid: string; iface: string } | undefined
> {
	const modem = getModem(id);
	const uuid = modem?.config?.conn;
	if (
		!modem ||
		!uuid ||
		!modem.ifname ||
		modem.inhibit ||
		modem.is_scanning ||
		deps.stableKey(id) !== key
	)
		return undefined;
	const iface = modem.ifname;
	const base = {
		...pathObservation(iface, key),
		streamCycle: deps.streamCycle(),
		memory,
		...(check !== undefined ? { check } : {}),
	};
	const { record } = base;
	// Only a path that health calls down, one that answers with the carrier's
	// page, one under a check, or one whose row reads "No data" needs the owner
	// reads. A missing address counts only on a modem listed as connected: a
	// modem that is simply offline has none.
	if (
		!downOnProbes(record) &&
		!answersWithPage(record) &&
		!(downWithoutAddress(record) && modem.status?.connection === "connected") &&
		check === undefined &&
		!lostSeen.has(key)
	)
		return {
			uuid,
			iface,
			input: { ...base, owned: true, nmState: undefined, mmState: undefined },
		};
	const autoconnect = (await deps.readAutoconnect(uuid))?.trim();
	const owned = autoconnect === "no" && (await deps.automaticReady(uuid));
	// Read for every dead path, owned or not: the row must not say connected.
	const nmState = await deps.nmState(uuid);
	const mmState = await deps.mmState(id);
	const registration =
		mmState === "connected" ? await deps.registration(id) : undefined;
	// Why a profile is down matters only where a check may bring it up.
	const reason =
		check !== undefined && nmState === "30"
			? await deps.nmStateReason(uuid)
			: undefined;
	return {
		uuid,
		iface,
		input: {
			...base,
			owned,
			recoverable:
				autoconnect === "yes" &&
				(modem.config?.autoconfig === true ||
					workedOnSettings(
						id,
						key,
						modem,
						base.stream,
						base.streamCycle,
						activation,
					)),
			keptUp: owned || autoconnect === "yes",
			...(reason !== undefined
				? { downOnRequest: reason === NM_REASON_USER_REQUESTED }
				: {}),
			nmState,
			mmState,
			registration,
		},
	};
}

/**
 * The stream as it is at this moment, for a check to be told. One that is
 * being started counts as running: the live flag comes only once the launch
 * has settled, which with its retries can take a minute, and the check waits
 * for that long. So does forwarding, which sends over the same links.
 */
function streamSample() {
	return {
		now: deps.now(),
		streaming: deps.streaming() || deps.teardownRefusal() === "stream",
		streamCycle: deps.streamCycle(),
	};
}

/**
 * Under a stream, and for up to one round after it, health holds the sender's
 * row for its probe: an `up` record then is no proof that one got through.
 */
function sampleStreamForAnswers(): void {
	const { now, streaming, streamCycle } = streamSample();
	// Counted from the first idle look: a stream seen by the last one may have
	// run until just before this one.
	if (streaming) idleSince = undefined;
	else if (idleSince?.cycle !== streamCycle)
		idleSince = { at: now, cycle: streamCycle };
}

/**
 * A digest of the profile with everything a Save can change about its bearer,
 * so that no login stays behind here once it was replaced.
 */
function profileSettings(modem: Modem | undefined): string | undefined {
	const config = modem?.config;
	return config
		? createHash("sha256")
				.update(
					JSON.stringify([
						config.conn,
						config.autoconfig,
						config.apn,
						config.username,
						config.password,
						config.roaming === true,
						config.network ?? "",
					]),
				)
				.digest("hex")
		: undefined;
}

/** Whose evidence it is: a stable key names a port, not the modem on it. */
function evidenceOwner(id: ModemId): string | symbol | undefined {
	return deps.identity(id) ?? modemRegistrationToken(id);
}

function evidenceOf(owner: string | symbol): Map<string, SettingsSeen> {
	return typeof owner === "symbol" ? unnamedSettingsSeen : settingsSeen;
}

/**
 * Did a probe get through on the settings the profile has now, or data of the
 * stream that is running? Having carried a stream says nothing about probes:
 * once that stream is over, a network that answers none would read as dead,
 * so a connection counts then only if it had gone silent before.
 */
function workedOnSettings(
	id: ModemId,
	key: string,
	modem: Modem,
	stream: DeadBearerInput["stream"],
	streamCycle: number,
	activation: string | undefined,
): boolean {
	const owner = evidenceOwner(id);
	const seen = owner === undefined ? owner : evidenceOf(owner).get(key);
	if (
		seen === undefined ||
		seen.owner !== owner ||
		seen.settings !== profileSettings(modem)
	)
		return false;
	return (
		seen.answered ||
		(seen.silent === true &&
			activation !== undefined &&
			seen.carriedOn === activation) ||
		(stream !== "idle" && seen.carriedIn === streamCycle)
	);
}

/**
 * Does a link without data say something about its own session? While the
 * stream is on, and once it was lost. A Stop silences every link, as does a
 * camera that went away, and a window that began with a Start lost no stream.
 */
function silenceTells(input: DeadBearerInput): boolean {
	return (
		deps.lifecycle() === "streaming" ||
		(deps.streamLost() && !input.otherUplinkUp)
	);
}

/** Spend the post-stream attempt even if the disconnect does not take. */
function spendSilence(id: ModemId, key: string): void {
	const owner = evidenceOwner(id);
	if (owner === undefined) return;
	const evidence = evidenceOf(owner);
	const seen = evidence.get(key);
	if (seen?.owner !== owner) return;
	const { silent: _, carriedOn: _activation, ...rest } = seen;
	evidence.set(key, rest);
}

/**
 * Remember the profile settings of a path that answers probes or carries the
 * stream. What the interface shows counts for them only while this profile is
 * the one that is up on it, on an activation made since they were saved: a Save
 * alone leaves the old bearer running. And only once that activation has been
 * there for a while, for the evidence may still speak of the one before it,
 * or of another profile that was up in between. What was proven stays proven.
 */
function noteWorked(
	id: ModemId,
	key: string,
	input: DeadBearerInput,
	activation: string | undefined,
): void {
	const owner = evidenceOwner(id);
	const settings = profileSettings(getModem(id));
	if (owner === undefined || settings === undefined) return;
	// A modem that has only just registered may not name itself yet: what is
	// known of the one before is kept until it does, and not used.
	const evidence = evidenceOf(owner);
	const seen = evidence.get(key);
	if (seen?.settings !== settings || seen.owner !== owner) {
		const outdated =
			seen?.owner === owner ? (seen.activation ?? seen.outdated) : undefined;
		evidence.set(key, {
			owner,
			settings,
			...(activation !== undefined ? { activation } : {}),
			...(outdated !== undefined ? { outdated } : {}),
			...(activation !== undefined && activation !== outdated
				? { since: input.now }
				: {}),
			answered: false,
		});
		return;
	}
	// Not up there, or still on the old settings: the wait starts at the first
	// look that finds it up.
	if (activation === undefined || activation === seen.outdated) {
		const { since: _, ...waiting } = seen;
		evidence.set(key, waiting);
		return;
	}
	const since =
		seen.activation === activation ? (seen.since ?? input.now) : input.now;
	const settled = input.now - since >= DATA_CHECK_SETTLE_MS;
	const carried = settled && input.stream === "carrying";
	const answered =
		settled &&
		input.stream === "idle" &&
		idleSince !== undefined &&
		input.streamCycle === idleSince.cycle &&
		input.now - idleSince.at >= DATA_CHECK_SETTLE_MS &&
		pathAnswers(input);
	const silent =
		input.stream !== "carrying" &&
		seen.carriedOn === activation &&
		(seen.silent === true ||
			(seen.carriedIn === input.streamCycle &&
				(downOnProbes(input.record) || downWithoutAddress(input.record)) &&
				dataPathLost(input) &&
				silenceTells(input)));
	evidence.set(key, {
		...seen,
		since,
		activation,
		...(carried ? { carriedIn: input.streamCycle, carriedOn: activation } : {}),
		silent,
		answered: seen.answered || answered,
	});
}

function armCheck(key: string, cause: DataPathCheckCause): void {
	// A check armed under a stream knows of it from the start, also when the
	// stream is gone by the next poll.
	const sample = streamSample();
	checks.set(key, checkAfterStreamSample({ cause, since: sample.now }, sample));
	logger.info("checking the modem data path", { stableKey: key, cause });
}

function endCheck(
	id: ModemId,
	key: string,
	check: DataPathCheck,
	verdict: "passed" | "failed",
	reason: string,
): void {
	checks.delete(key);
	const detail = {
		id,
		stableKey: key,
		cause: check.cause,
		reconnected: check.reconnectedAt !== undefined,
		modemManagerRestarted: check.modemManagerRestartedAt !== undefined,
	};
	if (verdict === "passed")
		logger.info("modem data path checked: data flows", detail);
	else logger.warn("modem still has no data", { ...detail, reason });
}

/** Keep the row's "No data" state in line with the evidence; true on a change. */
function noteDataPathLost(
	id: ModemId,
	key: string,
	input: DeadBearerInput,
): boolean {
	const modem = getModem(id);
	if (modem === undefined) return false;
	let lost: boolean | "carrier_page" = dataPathLost(input);
	// A missing address is taken as a loss only on its second sight.
	if (lost && downWithoutAddress(input.record) && !lostSeen.has(key)) {
		const first = noAddressSeen.get(key) ?? input.now;
		noAddressSeen.set(key, first);
		lost = input.now - first >= NO_ADDRESS_CONFIRM_MS;
	} else noAddressSeen.delete(key);
	if (lost) {
		if (answersWithPage(input.record)) lost = "carrier_page";
		lostSeen.set(key, input.now);
		const identity = deps.identity(id);
		if (identity === undefined) lostIdentity.delete(key);
		else lostIdentity.set(key, identity);
	} else {
		const seenAt = lostSeen.get(key);
		// While the loss stands, so does the reason the row gives for it.
		lost =
			seenAt !== undefined &&
			dataPathStillLost(input, seenAt) &&
			(modem.data_path_lost || true);
		if (!lost) lostSeen.delete(key);
	}
	if (lost === (modem.data_path_lost ?? false)) return false;
	// `false`, not absent, once it was set: a status-only frame has to carry
	// the cleared reason.
	setModem(id, { ...modem, data_path_lost: lost });
	if (lost)
		logger.warn("modem reads connected but carries no data", {
			id,
			iface: modem.ifname,
		});
	else if (pathAnswers(input))
		logger.info("modem data path answers again", { id, iface: modem.ifname });
	return true;
}

/**
 * A row whose modem has no profile or interface any more cannot be judged, so
 * it stops saying "No data"; true on a change. An inhibited or scanning modem
 * keeps its state until it can be read again.
 */
function dropDataPathLostWithoutProfile(id: ModemId, key: string): boolean {
	const modem = getModem(id);
	if (modem === undefined || (modem.config?.conn && modem.ifname)) return false;
	lostSeen.delete(key);
	noAddressSeen.delete(key);
	if (!modem.data_path_lost) return false;
	setModem(id, { ...modem, data_path_lost: false });
	return true;
}

/**
 * A modem listed again under a new id (after a ModemManager restart or a
 * module restart) starts without the row state. Give it the "No data" its path
 * last read, before the roster is published, so it cannot say "Connected"
 * until a probe got through. Synchronous; the next judgment takes it back.
 */
export function carryDataPathLost(): void {
	if (lostSeen.size === 0) return;
	for (const id of deps.ids()) {
		const modem = getModem(id);
		if (modem === undefined || modem.data_path_lost !== undefined) continue;
		const key = deps.stableKey(id);
		if (!key || !lostSeen.has(key)) continue;
		// A stable key names a port: another modem on it starts clean.
		const was = lostIdentity.get(key);
		const identity = deps.identity(id);
		if (was !== undefined && identity !== undefined && was !== identity) {
			lostSeen.delete(key);
			continue;
		}
		setModem(id, { ...modem, data_path_lost: true });
	}
}

/**
 * Re-judge every modem row's "No data" state now and publish what changed.
 * Reads only: the recovery steps stay with the status poll.
 */
export async function refreshDataPathLost(): Promise<void> {
	const changed: ModemId[] = [];
	for (const id of deps.ids()) {
		const key = deps.stableKey(id);
		if (!key) continue;
		try {
			const read = await readInput(
				id,
				key,
				memories.get(key) ?? { reconnects: 0 },
				checks.get(key),
			);
			if (
				read
					? noteDataPathLost(id, key, read.input)
					: dropDataPathLostWithoutProfile(id, key)
			)
				changed.push(id);
		} catch (error) {
			logger.warn("data session check did not complete", {
				id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (changed.length > 0) deps.broadcast(changed);
}

/**
 * The links health does not read up, each with what a row goes by, as one
 * comparable string. The reason of a down link is part of it: a link that lost
 * its interface over a ModemManager restart is down for another reason by the
 * time it answers again, and that return must be seen as well. A carrier's
 * page leaves its link degraded, so that state counts too.
 */
function notUpLinksSignature(records: readonly UplinkHealthRecord[]): string {
	return records
		.filter((record) => record.state !== "up")
		.map((record) =>
			[
				record.iface,
				record.state === "down" ? record.reason : record.state,
				answersWithPage(record),
			].join(":"),
		)
		.sort()
		.join(",");
}

/**
 * Re-judge the rows as soon as health reads a link down or up again, or as
 * answering with the carrier's page, rather than at the next status poll up to
 * 30 s later. Edge-triggered on {@link notUpLinksSignature}, one run at a time
 * with at most one queued. Returns the unsubscribe.
 */
export function watchDataPathHealth(
	subscribe: typeof onUplinkHealthChange = onUplinkHealthChange,
): () => void {
	let last = "";
	let running = false;
	let again = false;
	const refresh = async () => {
		if (running) {
			again = true;
			return;
		}
		running = true;
		try {
			do {
				again = false;
				await refreshDataPathLost();
			} while (again);
		} finally {
			running = false;
		}
	};
	return subscribe((records) => {
		const signature = notUpLinksSignature(records);
		if (signature === last) return;
		last = signature;
		void refresh();
	});
}

/**
 * The check's second step. Restarting ModemManager takes every modem's link
 * down for a few seconds, so it runs only when the disruptive-action gate
 * allows it (no stream, no unknown stream state, no update work) and nothing
 * else holds the link set; the check keeps waiting for a free moment within
 * its bound. While it runs, the link teardown hold makes a Stream Start wait,
 * the reservation refuses one if the restart outlasts that hold, and every
 * modem link is kept out of the bond until a later poll reads it settled.
 * The hold and the marks are taken only once the reservation is granted
 * (`begin` below), never for a restart that is then not sent.
 */
async function restartModemManagerFor(
	id: ModemId,
	key: string,
	first: { readonly uuid: string; readonly iface: string },
): Promise<void> {
	const waits = (reason: string) => {
		const check = checks.get(key);
		if (check === undefined || check.skipLogged === true) return;
		checks.set(key, { ...check, skipLogged: true });
		logger.info("ModemManager restart for a modem without data waits", {
			id,
			stableKey: key,
			reason,
		});
	};
	const gate = await deps.restartGate();
	if (!gate.allowed) {
		waits(gate.reason);
		return;
	}
	await deps.mutate(key, async () => {
		const fresh = await readInput(
			id,
			key,
			memories.get(key) ?? { reconnects: 0 },
			checks.get(key),
		);
		if (!fresh || fresh.uuid !== first.uuid || fresh.iface !== first.iface)
			return;
		const again = decideDeadBearer(fresh.input);
		if (again.action !== "restart_modem_manager") {
			memories.set(key, again.memory);
			return;
		}
		const step: {
			hold: ReturnType<DeadBearerDeps["holdTeardown"]>;
			links: string[];
			failures: number;
			begun: boolean;
			skipped?: "expired" | "busy" | "stream";
		} = { hold: undefined, links: [], failures: 0, begun: false };
		// The last look, in the synchronous step in which the reservation is
		// granted and right before the command goes out. The reads above
		// awaited, so the bound is read again here, and no link is marked for a
		// restart the gate refuses: a running stream never sees its links leave
		// the bond for a restart that does not happen.
		const begin = (): boolean => {
			const check = checks.get(key);
			if (check === undefined || checkExpired(check, deps.now())) {
				step.skipped = "expired";
				return false;
			}
			step.hold = deps.holdTeardown(LINK_TEARDOWN_MAX_HOLD_MS);
			if (step.hold === undefined) {
				step.skipped = "busy";
				return false;
			}
			// The hold is granted, so no Start is being admitted now. A stream
			// that started during the reads above and is over again left no
			// other trace than its count: the restart waits one more hold after
			// it, as after any stream.
			if (streamSeenBeforeStep(key)) {
				step.skipped = "stream";
				return false;
			}
			// Every modem's link goes down with ModemManager. A Start admitted
			// once the reservation is released must not bond a link that is on
			// its way out.
			step.links = deps
				.ids()
				.map((other) => getModem(other)?.ifname)
				.filter((ifname): ifname is string => Boolean(ifname));
			deps.markPending(
				step.links.filter((ifname) => !deps.pendingIfnames().includes(ifname)),
				true,
			);
			step.failures =
				pathObservation(fresh.iface, key).record?.probes.failures ?? 0;
			logger.warn(
				"modem data session still carries no traffic; restarting ModemManager",
				{ id, stableKey: key, iface: fresh.iface, reason: again.reason },
			);
			step.begun = true;
			return true;
		};
		let result: ModemManagerRestartResult = "refused";
		try {
			result = await deps.restartModemManager(begin);
		} finally {
			// Marked links stay out of the bond until a poll reads them settled,
			// however the command ended.
			for (const ifname of step.links) unsettledTeardowns.add(ifname);
			step.hold?.release();
		}
		if (!step.begun) {
			if (step.skipped === "busy")
				logger.info(
					"ModemManager restart skipped this poll: the link set is busy",
					{ id, stableKey: key },
				);
			else if (step.skipped === "stream")
				logger.info(
					"ModemManager restart skipped this poll: a stream ran meanwhile",
					{ id, stableKey: key },
				);
			// The gate closed between the two reads: not a step, tried again later.
			else if (step.skipped === undefined) waits("busy");
			return;
		}
		memories.set(key, again.memory);
		const armed = checks.get(key);
		if (armed !== undefined)
			checks.set(key, {
				...armed,
				modemManagerRestartedAt: deps.now(),
				stepFailures: step.failures,
			});
		deps.noteDial(key);
		logger.info("ModemManager restart finished", {
			id,
			stableKey: key,
			result,
		});
	});
}

type TeardownOutcome = "left" | "kept" | "unsettled";

/**
 * Has the device let go of this connection? `left`: NetworkManager shows it
 * disconnected, or carrying another connection. `kept`: the `down` finished
 * and it is still activated with this one. Undefined while it is deactivating
 * or unreadable.
 */
function teardownOutcome(
	state: NmDeviceState | undefined,
	uuid: string,
	atBound: boolean,
): TeardownOutcome | undefined {
	if (state === undefined || state.state === "110") return undefined;
	if (Number(state.state) < 40 || state.connection !== uuid) return "left";
	// Still activated with this connection. An `nmcli` that gave up (exit 3)
	// can leave NetworkManager about to deactivate, so only the bound decides
	// that the `down` did not take.
	return atBound && state.state === "100" ? "kept" : undefined;
}

/**
 * Issue the `down` and wait, while the interlock is held, until NetworkManager
 * shows the device has let go of the connection. `kept` when it still shows
 * this connection activated at LINK_TEARDOWN_MAX_HOLD_MS; `unsettled` when it
 * is deactivating or unreadable then (an `nmcli` that timed out, a stuck
 * device): the caller keeps the link out of the bond.
 */
async function takeDown(
	uuid: string,
	device: string,
): Promise<TeardownOutcome> {
	void deps.disconnect(uuid).catch(() => undefined);
	const started = deps.now();
	for (;;) {
		const atBound = deps.now() - started >= LINK_TEARDOWN_MAX_HOLD_MS;
		const outcome = teardownOutcome(
			await deps.deviceState(device),
			uuid,
			atBound,
		);
		if (outcome !== undefined) return outcome;
		if (atBound) return "unsettled";
		await deps.sleep(DEAD_BEARER_SETTLE_POLL_MS);
	}
}

/**
 * Lift the bond exclusion from links whose teardown has since settled, and on
 * the first call of the process mark any modem link NetworkManager still shows
 * deactivating (a backend that restarted mid-teardown has no memory of it).
 * A link stays excluded while its device reads deactivating or cannot be read.
 */
async function reconcilePendingTeardowns(): Promise<void> {
	// A teardown in flight owns its mark until its own outcome.
	const pending = new Set(
		[...deps.pendingIfnames(), ...unsettledTeardowns].filter(
			(ifname) => !teardownsInFlight.has(ifname),
		),
	);
	const scan = !pendingSeeded;
	pendingSeeded = true;
	if (pending.size === 0 && !scan) return;
	const owned = new Set<string>();
	for (const id of deps.ids()) {
		const modem = getModem(id);
		const uuid = modem?.config?.conn;
		if (!modem?.ifname || !uuid) continue;
		owned.add(modem.ifname);
		const ifname = modem.ifname;
		const watched = pending.has(ifname);
		if (!watched && !scan) continue;
		const device = await deps.resolveDevice(uuid);
		// Unreadable proves nothing: a watched link stays as it is.
		if (device === undefined) continue;
		const state = device === null ? null : await deps.deviceState(device);
		if (state === undefined) continue;
		if (state?.state === "110") {
			// Deactivating, also after a poll that lifted the mark: (re-)mark it.
			if (!deps.pendingIfnames().includes(ifname)) {
				deps.markPending([ifname], true);
				logger.warn("modem link found deactivating; kept out of the bond", {
					id,
					iface: ifname,
				});
			}
			continue;
		}
		// Settled, or no device carries the profile any more.
		if (watched) deps.markPending([ifname], false);
		unsettledTeardowns.delete(ifname);
	}
	// A mark no profiled modem owns (re-enumerated without a profile, or gone)
	// would otherwise exclude that name forever.
	const stale = [...pending].filter((ifname) => !owned.has(ifname));
	if (stale.length > 0) deps.markPending(stale, false);
	for (const ifname of stale) unsettledTeardowns.delete(ifname);
}

let pendingSeeded = false;
/** Interfaces whose teardown is between its mark and its outcome. */
const teardownsInFlight = new Set<string>();
/** Interfaces whose teardown ended unsettled, until a poll reads them settled. */
const unsettledTeardowns = new Set<string>();

/** Seed the bond exclusion from NetworkManager at startup, before the first poll. */
export async function seedPendingTeardowns(): Promise<void> {
	if (pendingSeeded) return;
	await reconcilePendingTeardowns();
}

/** Give every running check this poll's look at the stream. */
function sampleStreamForChecks(): void {
	if (checks.size === 0) return;
	const sample = streamSample();
	for (const [key, check] of checks)
		checks.set(key, checkAfterStreamSample(check, sample));
}

/**
 * The input a decision is taken on, after the owner reads. Those awaited, for
 * this modem and for the ones before it in the poll, and a stream started
 * meanwhile is in neither the poll's look nor the sample taken before the
 * reads. So the decision takes the stream as it is in the turn it is taken
 * in: its traffic vetoes and its cycle can restart the hold. Traffic carried
 * before the reads still ends the outage and clears "No data". The check
 * gets the same look: a stream seen there moves its settle and its hold to
 * now, and no verdict or step comes from the sample.
 */
function inputAtDecision(
	key: string,
	iface: string,
	input: DeadBearerInput,
): DeadBearerInput {
	const sample = streamSample();
	const decisionInput = {
		...input,
		stream: streamState(iface),
		streamCycle: sample.streamCycle,
		streamSampleAt: sample.now,
		carriedBeforeDecision: input.stream === "carrying",
	};
	const running = checks.get(key);
	if (input.check === undefined || running === undefined) return decisionInput;
	const again = checkAfterStreamSample(running, sample);
	// A second look in the same poll: what the first one left for the next
	// poll to count stays.
	const check =
		running.streamRan === true ? { ...again, streamRan: true as const } : again;
	checks.set(key, check);
	return { ...decisionInput, check };
}

/**
 * The look right before a step that is not sent under a stream. True when a
 * stream runs or started since the check last looked: the check is told,
 * so its hold starts again, and the step is left for a later poll.
 */
function streamSeenBeforeStep(key: string): boolean {
	const running = checks.get(key);
	if (running === undefined) return false;
	const sample = streamSample();
	if (!sample.streaming && running.streamCycle === sample.streamCycle)
		return false;
	checks.set(key, checkAfterStreamSample(running, sample));
	return true;
}

/**
 * End every check past its bound, whether or not its modem is listed, and
 * forget the "No data" memory of modems that have been gone that long.
 */
function expireChecks(): void {
	const now = deps.now();
	for (const [key, check] of checks) {
		if (!checkExpired(check, now)) continue;
		checks.delete(key);
		// Still dead at the end is worth a warning; anything else was no answer.
		const detail = { stableKey: key, cause: check.cause };
		if (lostSeen.has(key))
			logger.warn("modem data path check ended without an answer", {
				...detail,
				noData: true,
			});
		else logger.info("modem data path check ended without an answer", detail);
	}
	if (lostSeen.size === 0) return;
	const listed = new Set(deps.ids().map((id) => deps.stableKey(id)));
	for (const [key, seenAt] of lostSeen)
		if (!listed.has(key) && now - seenAt > DATA_CHECK_BOUND_MS)
			lostSeen.delete(key);
}

/**
 * The check running for this modem. A stable key names a port, so a check is
 * tied to the modem it was first seen with: another modem on that port ends
 * it, and takes over none of its row state.
 */
function checkForModem(id: ModemId, key: string): DataPathCheck | undefined {
	const check = checks.get(key);
	if (check === undefined) return undefined;
	const identity = deps.identity(id);
	if (identity === undefined) return check;
	if (check.identity === undefined) {
		const bound = { ...check, identity };
		checks.set(key, bound);
		return bound;
	}
	if (check.identity === identity) return check;
	checks.delete(key);
	memories.delete(key);
	lostSeen.delete(key);
	logger.info("modem data path check ended: another modem is on its port", {
		id,
		stableKey: key,
		cause: check.cause,
	});
	return undefined;
}

/**
 * The status poll calls this after its reconcile lock is released. Returns the
 * modems whose data-call warning it raised, for the caller to broadcast.
 */
export async function runDeadBearerRecovery(
	skip: readonly number[] = [],
): Promise<readonly ModemId[]> {
	const changed: ModemId[] = [];
	try {
		await reconcilePendingTeardowns();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		logger.warn("modem link teardown reconcile did not complete", {
			error: error.message,
		});
	}
	for (const [key, cause] of deps.takeCheckRequests()) armCheck(key, cause);
	sampleStreamForChecks();
	sampleStreamForAnswers();
	expireChecks();
	const lostChanged: ModemId[] = [];
	for (const id of deps.ids()) {
		if (skip.includes(id)) continue;
		const modem = getModem(id);
		if (modem && (!modem.config?.conn || !modem.ifname))
			clearRecoveryLog("data_session_reconnect", id);
		const key = deps.stableKey(id);
		if (!key) continue;
		const registration = modemRegistrationToken(id);
		const currentRegistration = () =>
			registration !== undefined &&
			modemRegistrationToken(id) === registration &&
			deps.stableKey(id) === key;
		try {
			// A module restart this backend attempted is a change of ours too.
			const restartAt = deps.lastModuleRestart(key);
			if (restartAt !== undefined && restartsSeen.get(key) !== restartAt) {
				restartsSeen.set(key, restartAt);
				armCheck(key, "module-restart");
			}
			const check = checkForModem(id, key);
			const before = memories.get(key) ?? { reconnects: 0 };
			// Read before the evidence it is to vouch for.
			const activation =
				modem?.config?.conn && modem.ifname
					? await deps.activation(modem.config.conn, modem.ifname)
					: undefined;
			const first = await readInput(id, key, before, check, activation);
			if (!first) {
				if (dropDataPathLostWithoutProfile(id, key)) lostChanged.push(id);
				continue;
			}
			const currentSample = () => {
				const row = getModem(id);
				return (
					currentRegistration() &&
					row?.config?.conn === first.uuid &&
					row.ifname === first.iface
				);
			};
			if (!currentSample()) continue;
			const input = inputAtDecision(key, first.iface, first.input);
			noteWorked(id, key, input, activation);
			if (noteDataPathLost(id, key, input)) lostChanged.push(id);
			const decision = decideDeadBearer(input);
			if (check !== undefined && decision.verdict !== undefined)
				endCheck(id, key, check, decision.verdict, decision.reason);
			if (decision.trafficVeto !== undefined)
				noteRecoveryTrafficVeto(id, decision.trafficVeto);
			else if (decision.action !== "reconnect")
				clearRecoveryLog("data_session_reconnect", id);
			if (decision.action === "restart_modem_manager") {
				await restartModemManagerFor(id, key, first);
				continue;
			}
			if (decision.action !== "reconnect") {
				memories.set(key, decision.memory);
				continue;
			}
			const outcome = await deps.mutate(key, async () => {
				if (currentSample()) clearRecoveryLog("data_session_reconnect", id);
				// Memory changes only here, so a refused lease leaves it as it was.
				const fresh = await readInput(
					id,
					key,
					memories.get(key) ?? before,
					checks.get(key),
					await deps.activation(first.uuid, first.iface),
				);
				if (!fresh || fresh.uuid !== first.uuid || fresh.iface !== first.iface)
					return;
				const device = await deps.resolveDevice(fresh.uuid);
				// The owner reads and the device lookup awaited. Re-sample the
				// sender, link and identity synchronously at the decision that sends
				// NM down. A stream being launched or forwarded is left to the
				// teardown hold below, which refuses then and treats it as stream
				// activity.
				const row = getModem(id);
				const refusal = backgroundModemRefusal(key);
				if (
					row?.ifname !== fresh.iface ||
					row.config?.conn !== fresh.uuid ||
					row.inhibit ||
					row.is_scanning ||
					deps.stableKey(id) !== key ||
					(refusal !== undefined && refusal !== "streaming_active")
				)
					return;
				// The reads above awaited, and the background lease does not refuse
				// a Stream Start. From here to the `down` nothing awaits, so these
				// checks, the interlock and the bond exclusion see the state the
				// `down` meets.
				const ifname = fresh.iface;
				const observed = pathObservation(ifname, key);
				const streamNow = observed.stream;
				const streamChanged =
					streamNow !== fresh.input.stream ||
					deps.streamCycle() !== fresh.input.streamCycle;
				const skipped = (message: string) => {
					const memory = restartOutageHold(fresh.input.memory);
					memories.set(key, memory);
					logger.info(message, {
						id,
						stableKey: key,
						was: fresh.input.stream,
						now: streamNow,
						holdRestarts: memory.holdRestarts,
					});
				};
				const final = { ...fresh.input, ...observed };
				// Evidence either sample under the lease saw (the link or its native
				// path answering, stream traffic carried, no failed-probe outage, the
				// bearer or profile changing) ends the outage, as in an ordinary poll.
				// Saved also when the device lookup failed or a Start holds the
				// interlock: the identity checked out above.
				const ended = [final, fresh.input]
					.map(onLinkEvidence)
					.find((decision) => decision.action === "none");
				if (ended) {
					memories.set(key, ended.memory);
					return;
				}
				const again = decideDeadBearer(final);
				if (again.action !== "reconnect") {
					// Still an outage. Unknown traffic vetoes the `down` but is no
					// evidence about the link, so judge it on the earlier stream
					// sample: one still waiting keeps its age (the next poll sees any
					// new stream cycle); anything else is stream activity.
					const prior = streamChanged
						? decideDeadBearer({ ...final, stream: fresh.input.stream })
						: again;
					if (prior.action === "wait") {
						memories.set(key, prior.memory);
						return;
					}
					skipped("modem reconnect skipped: the stream changed");
					return;
				}
				if (streamChanged) {
					skipped("modem reconnect skipped: the stream changed");
					return;
				}
				if (device == null) {
					logger.info("modem reconnect skipped: its device is not resolved", {
						id,
						stableKey: key,
					});
					return;
				}
				// The reads above awaited: a check that ran out meanwhile takes no
				// step. The next poll ends it.
				const running = checks.get(key);
				if (running !== undefined && checkExpired(running, deps.now())) return;
				const teardown = deps.holdTeardown(LINK_TEARDOWN_MAX_HOLD_MS);
				if (teardown === undefined) {
					// Only stream activity restarts the hold; another modem's change
					// says nothing about this link.
					if (deps.teardownRefusal() === "transition") {
						logger.info(
							"modem reconnect skipped: another modem change holds the link set",
							{ id, stableKey: key },
						);
						return;
					}
					skipped("modem reconnect skipped: a stream holds the link set");
					return;
				}
				teardownsInFlight.add(ifname);
				deps.markPending([ifname], true);
				let outcome: TeardownOutcome = "unsettled";
				try {
					memories.set(key, again.memory);
					spendSilence(id, key);
					const armed = checks.get(key);
					if (armed !== undefined)
						checks.set(key, {
							...armed,
							reconnectedAt: deps.now(),
							// Counted from the sample taken at this dispatch, not from
							// the read before the device lookup.
							stepFailures: final.record?.probes.failures ?? 0,
						});
					deps.noteDial(key, fresh.uuid);
					logger.warn("modem data session carries no traffic; reconnecting", {
						id,
						stableKey: key,
						iface: fresh.iface,
						reason: again.reason,
						attempt: again.memory.reconnects,
						nextSpacingS: deadBearerSpacing(again.memory.reconnects - 1) / 1000,
					});
					outcome = await takeDown(fresh.uuid, device);
				} finally {
					// Re-marked when unsettled: nothing else may have lifted it.
					deps.markPending([ifname], outcome === "unsettled");
					if (outcome === "unsettled") unsettledTeardowns.add(ifname);
					else unsettledTeardowns.delete(ifname);
					teardownsInFlight.delete(ifname);
					teardown.release();
				}
				// NetworkManager takes the `down` for the operator's wish and stops
				// autoconnecting the profile. Where no `up` follows, the redial has
				// to bring it back; a prepared profile it answers for anyway.
				const owe = () => {
					if (!fresh.input.owned) deps.oweDial(key, fresh.uuid);
				};
				if (outcome === "unsettled") {
					owe();
					logger.warn(
						"modem link deactivation did not settle; kept out of the bond",
						{ id, stableKey: key, iface: ifname },
					);
					return;
				}
				if (outcome === "kept") {
					logger.warn("modem link stayed connected after the down", {
						id,
						stableKey: key,
					});
					return;
				}
				// Bring the profile back only onto a free device: another profile
				// that activated after the down may already be carrying a stream.
				const free = await deps.deviceState(device);
				if (free?.state !== "30" || free.connection !== undefined) {
					owe();
					logger.info("modem reconnect left the device to its new state", {
						id,
						stableKey: key,
						state: free?.state,
					});
					return;
				}
				const result = await deps.connect(fresh.uuid, 45);
				logger.info("modem data session reconnect finished", {
					id,
					stableKey: key,
					result,
				});
				const current = getModem(id);
				if (
					result === false &&
					deps.stableKey(id) === key &&
					current?.config?.conn === fresh.uuid &&
					current.data_connection_failed !== true
				) {
					setModem(id, { ...current, data_connection_failed: true });
					changed.push(id);
				}
			});
			if (!outcome.ok && currentSample())
				noteRecoveryLeaseRefusal("data_session_reconnect", id, outcome.refusal);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			logger.warn("data session check did not complete", {
				id,
				error: error.message,
			});
		}
	}
	if (lostChanged.length > 0) deps.broadcast(lostChanged);
	return changed;
}
