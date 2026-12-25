/*
  RECONNECTING A STREAM THAT LOST EVERY LINK.

  A connection restart (connection-restart.ts) stops the session and starts it
  again. When every link is gone, that Start fails at once
  (`no_available_network_connections`), and on its own nothing would try again
  when a link comes back. This window does: until the streamer presses Stop, it
  starts the stream again for up to the box's maximum retry time (default two
  minutes, `auto_reconnect_max_s`), and says "Stream reconnected" when it is
  back. The setting `auto_reconnect: false` turns the automatic window off.

  WHEN IT OPENS. When the box stopped a running stream to start it again and
  that Start failed, links up or not: the streamer still wants the stream, and
  a receiver that did not answer one Start often answers the next. That holds
  for a connection restart and for a profile push alike
  (`afterProfileStartFailed`). The exception is a cause on the box itself (a
  capture device gone, a modem switching mode), which no retry between the box
  and the receiver can fix: a connection restart then goes straight to the end
  state below, where the streamer can still choose "Keep trying", and a profile
  push keeps its own failure notice. A total loss and a connection restart left
  without a link always open it, since a returning link fixes those. A profile
  push whose Start fails while a window is open takes that window over: a full
  length from now, with the pushed profile. It ends that window instead when the
  cause is on the box or automatic reconnect was switched off meanwhile. After
  "Keep trying" it does neither, also when the push cut the window's own attempt.

  A NETWORK INPUT THAT IS EMPTY. When the video comes from the network input
  (a camera or encoder publishing RTMP or SRT to the box) and nothing publishes
  there, starting the engine cannot help: its Start fails after some seconds,
  and its reader floods the gateway's log while it tries. So the window waits
  for the camera instead:

  - It opens without a Start when the stream was stopped because its input is
    empty (`inputLost`, network-input-recovery.ts), and when a Start failed in
    the engine with the input empty (`afterStartWithoutInput`). A Start that
    fails that way while the window already waits, or after it ended, gives it
    a full length again instead of a start failure next to it.
  - While the input is empty, or the gateway's log cannot say (`publisherAway`),
    attempts run only at the probe interval (INPUT_PROBE_MS), whatever the
    backoff says, and `reconnecting` names the input it waits for when the log
    is sure.
    A link coming back does not change that: it brings no camera.
  - The publisher coming back is an edge of its own (`inputReturned`): an
    attempt at once, within the same spacing as a link edge, but not while a
    receiver that refused too often has to be left alone (WHEN IT TRIES). One
    that was not tried when the deadline came gets one last attempt, with the
    same waits. A return that waits for its attempt is dropped when the log
    says the input is empty again, or cannot say.
  - When the window runs out with the input empty, it says so (`no_input`),
    not that links were up; also when the log lost lines and the last one it
    showed said the input is empty (`inputLikelyEmpty`). With the automatic
    window on, the camera's return then runs a new automatic window
    (`resumes`), for INPUT_WAIT_MAX_MS at most; after that, and from the
    moment the automatic window is switched off, nothing retries and the end
    state says so.

  A Stop ends all of it, as everywhere.

  THE START AT BOOT. It opens too when the Start at boot found no link in its
  own few checks, or failed for a cause that is not on the box
  (`afterBootStartFailed`): a modem has its address long after the backend is
  up, a modem in router mode has one before it is online, and a receiver can
  come up after the box. Its status says `first_start`, and its end is the
  Start at boot's own (`tellAutostartWaitEnded`).

  It also opens when stream restoration's one attempt fails
  (stream-restoration.ts), links up or not: the streaming engine restarted
  under a running stream, most often because the receiver stopped taking data,
  so the stream stays wanted until the receiver or a link comes back. A cause
  on the box itself is the exception, as above, and there restoration keeps
  its own failure notice.
  Such an episode runs restoration's own launch, judges links for the receiver
  that launch dials, and rearms restoration from the same snapshot, all from
  the configuration the stream was running rather than the saved one. While
  any window is open, restoration itself stands down: the window owns the
  retries. A window that retries from saved settings arms its next launch
  when it opens and follows saves until a stream is running again.

  A BOX-SIDE FAILURE ENDS AN AUTOMATIC WINDOW. An attempt whose Start says its
  cause is on the box (`local`) moves the window to its end state at once,
  where "Keep trying" still waits for the streamer; a window the streamer
  asked for keeps trying.

  WHEN IT TRIES. On an edge, not on a clock: a link source the last attempt did
  not have (netif `sourcesChange`, which a Wi-Fi carrier mark clearing and a
  modem bearer getting its address both raise, or a committed USB-net scan)
  starts an attempt at once, at most one per EDGE_SPACING_MS. A Start that fails
  while links are up backs off (BACKOFF_MIN_MS doubling to BACKOFF_MAX_MS), and
  longer when one more refusal would have the receiver shut the box out
  (recent-relay-session.ts). That pause belongs to the receiver the next attempt
  dials, so a save of another one ends it; a new link and Keep trying do not
  wait for it. With no link to try, a quiet attempt runs at most once per probe
  interval (NO_LINK_PROBE_MS, or a third of a shorter window), in case an edge
  was missed.
  One attempt runs at a time, with at most one retry timer and one deadline
  timer. A backoff, probe or link retry timer is armed only when due before
  the deadline. An attempt already running at the deadline may finish: its
  success is the stream coming back, its failure ends the window.

  STOP WINS. An operator Stop ends the window at once, wherever it is, including
  during an attempt and after the window ran out. Every attempt hands its Start
  a check that the window is still current, which the Start makes after its
  last await and before the session supervisor takes it, so a Stop in between
  cannot be overtaken. The window never retries after a Stop. An attempt whose
  Start was cancelled (by a Stop, another Start, or the streaming engine itself)
  ends the window the same way, without the end state: nothing failed, and a
  retry would override whoever ended it. It also spends restoration's marker
  for the stream the window held, so a later heal or engine loss does not start
  it either; a newer session's marker stays.

  WHAT EVERY SURFACE SEES. While the window runs, `connection_restarting` stays
  up (the box is reconnecting, the receiver shows its BRB scene), and
  `stream_reconnect` says `reconnecting` with the time left and a token for this
  run of the window. When the window runs out, nothing retries: `stream_reconnect`
  says `expired` with what was missing (published before the restarting flag
  drops, so no surface sees the session end in between), the persistent
  restart-failed notice offers "Keep trying", and stream restoration is
  disarmed, so a later reboot does not bring the stream back on its own either.
  "Keep trying" (the notice or the Live banner) restarts the full window in
  either state, with a new token: each press buys one more bounded window, never
  an open-ended retry, so the maximum retry time still limits how long the box
  keeps trying without the streamer. It is the streamer's own request, so it
  runs even with the automatic window switched off, and it rearms restoration.
*/

/** What the reconnect window publishes; `null` when there is none. */
export type StreamReconnectStatus =
	| {
			readonly state: "reconnecting";
			/** Time left at the moment of publication. */
			readonly remaining_ms: number;
			/**
			 * The network input the window waits for, when nothing publishes to
			 * it: attempts then run on the publisher's return and at the probe.
			 */
			readonly input?: NetworkInputKind;
			/** The window began with a Start, and no stream ran before it. */
			readonly first_start?: true;
			readonly token: string;
	  }
	| {
			readonly state: "expired";
			/**
			 * `no_link`: no link came back; `no_input`: links were up and nothing
			 * published to the network input the stream reads; `start_failed`:
			 * links were up.
			 */
			readonly reason: StreamReconnectExpiry;
			/** With `no_input`, always: the network input that stayed empty. */
			readonly input?: NetworkInputKind;
			/**
			 * With `no_input`: the stream starts again on its own when the
			 * publisher returns. Absent when nothing retries.
			 */
			readonly resumes?: true;
			/** The window began with a Start, and no stream ran before it. */
			readonly first_start?: true;
			readonly token: string;
	  };

/** Who asked for a Start that found the network input empty. */
export type StartWithoutInputBy = "operator" | "boot";

/** What the window was when it succeeded or ran out. */
export type ReconnectWindowKind = {
	/**
	 * It began with a Start, and no stream ran before it: nothing was
	 * "reconnected", and no viewer saw the stream go away.
	 */
	readonly firstStart: boolean;
	/** The Start it retries is the box's own, at boot. */
	readonly atBoot: boolean;
};

export type StreamReconnectExpiry = "no_link" | "start_failed" | "no_input";

/** The network inputs a camera or encoder publishes to. */
export type NetworkInputKind = "rtmp" | "srt";

export type StreamReconnectSettings = {
	readonly enabled: boolean;
	readonly maxMs: number;
};

/** The default maximum retry time, and the bounds a setting may take. */
export const RECONNECT_DEFAULT_MAX_S = 120;
export const RECONNECT_MIN_MAX_S = 30;
export const RECONNECT_MAX_MAX_S = 3600;

export const EDGE_SPACING_MS = 2_000;
export const BACKOFF_MIN_MS = 2_000;
export const BACKOFF_MAX_MS = 30_000;
export const NO_LINK_PROBE_MS = 30_000;
/**
 * The least time between two attempts while the network input is empty or
 * the gateway's log cannot say. An attempt on an empty input fails after some
 * five seconds, in which the engine's reader asks the gateway again and again,
 * and every refusal goes to the log that has to show the publisher's return
 * (which starts an attempt at once). Not shortened for a short window.
 */
export const INPUT_PROBE_MS = 30_000;
/** How long after a `no_input` end the publisher's return still resumes. */
export const INPUT_WAIT_MAX_MS = 30 * 60_000;

/** A profile push's failed Start, as the window needs to know it. */
export type ProfileStartFailure = {
	/** The cause is on the box itself. */
	readonly local: boolean;
	/** The streamer had asked the window the push cut to keep trying. */
	readonly keepTrying: boolean;
};
/** `expired`: a running window took the failure and ended, notice included. */
export type ProfileTakeover = "reconnecting" | "expired" | "not_taken";

/**
 * An attempt's Start results that mean someone else ended it: the session's
 * `cancelled` (a restart's Start) and restoration's `start_cancelled`.
 */
const CANCELLED_RESULTS: ReadonlySet<string> = new Set([
	"cancelled",
	"start_cancelled",
]);

export type StreamReconnectDeps = {
	readonly now: () => number;
	/** Runs `run` after `ms`; the returned function cancels it. */
	readonly schedule: (run: () => void, ms: number) => () => void;
	readonly token: () => string;
	readonly settings: () => StreamReconnectSettings;
	/** How long the receiver the saved settings name has to be left alone. */
	readonly refusalPauseMs?: () => number;
	/** The link sources a Start would bond now, for the configured receiver. */
	readonly linkSources: () => readonly string[];
	/** Calls back when the bond's link sources may have changed. */
	readonly onLinkChange: (listener: () => void) => () => void;
	readonly onOperatorStop: (listener: () => void) => () => void;
	readonly isStreaming: () => boolean;
	/** Raises `connection_restarting`; the returned function lowers it, once. */
	readonly beginRestart: () => () => void;
	/** Keeps the box from restarting; the returned function lets go, once. */
	readonly keepBoxUp: () => () => void;
	/**
	 * A full, supervised Start of the session that stopped. It checks
	 * `stillWanted` after its last await, before the supervisor takes it, and
	 * does not start when it says no. `launchWanted`, when given, is asked
	 * again right before the launch. Never rejects. `local`: it failed for a
	 * cause on the box, which no automatic retry fixes.
	 */
	readonly start: (
		stillWanted: () => boolean,
		launchWanted?: () => boolean,
	) => Promise<{ readonly result: string; readonly local?: boolean }>;
	readonly publish: (status: StreamReconnectStatus | null) => void;
	readonly announceReconnected: (window: ReconnectWindowKind) => void;
	/**
	 * `resumes`: with `no_input`, the publisher's return starts the stream
	 * again. `window.toldBefore`: an ending was told since a Start or Keep
	 * trying last took the window, so this is no second ending of that Start.
	 * Either the window said it would resume and no longer does, or the
	 * publisher's return reopened it and it ran out again.
	 */
	readonly announceExpired: (
		reason: StreamReconnectExpiry,
		token: string,
		input?: NetworkInputKind,
		resumes?: boolean,
		window?: ReconnectWindowKind & { readonly toldBefore: boolean },
	) => void;
	/**
	 * The network input the saved configuration reads, which a restart's Start
	 * launches; `undefined` for any other source.
	 */
	readonly networkInput?: () => NetworkInputKind | undefined;
	/**
	 * Is the network input empty? `empty`: nothing publishes to it; `unsure`:
	 * the gateway's log cannot say; `undefined`: a publisher is there, or
	 * nothing is known.
	 */
	readonly publisherAway?: () => "empty" | "unsure" | undefined;
	/**
	 * While `publisherAway` is unsure: did the last line the gateway's log did
	 * show say the input is empty? Only for what the end state says and waits
	 * for. No attempt starts on it.
	 */
	readonly inputLikelyEmpty?: () => boolean;
	readonly clearExpired: () => void;
	readonly disarmRestoration: () => void;
	/** Arms the settings a connection retry would launch. */
	readonly rearmRestoration: () => void;
	/**
	 * Names restoration's marker armed now; the returned function spends that
	 * marker, and keeps a newer one (holdArmedStreamMarker).
	 */
	readonly holdRestoration: () => () => void;
	readonly log: (event: string, meta: Record<string, unknown>) => void;
};

export type KeepTryingResult = "reconnecting" | "refused";

/**
 * What a returning publisher did: `attempt` started one, `pending` runs one
 * when the attempt in flight or the edge spacing allows, `reopened` ran a new
 * window after one that ran out for the missing input, `ignored` nothing.
 */
export type InputReturnResult = "attempt" | "pending" | "reopened" | "ignored";

export type RestartFailure = {
	/** The restart was for every link lost. */
	readonly totalLoss: boolean;
	/** The restart was for the network input's publisher coming back. */
	readonly inputReturned?: boolean;
	/** The stream was stopped because its network input is empty; no Start ran. */
	readonly inputLost?: boolean;
	/** The Start failed for a cause on the box itself, which no retry fixes. */
	readonly local?: boolean;
	/**
	 * The restart caller's own launch check, asked with every attempt's Start
	 * until the streamer takes the window over (Keep trying, or a Start).
	 */
	readonly launchCurrent?: () => boolean;
};

export type RestorationFailure = {
	/**
	 * `remote`: the start failed between the box and the receiver, or in the
	 * engine. `no_link`: no link was left to bond. `local`: a cause on the box
	 * itself (a capture input gone, an unusable config, a modem switching mode).
	 */
	readonly cause: "remote" | "no_link" | "local";
};

/** What a restoration episode does differently from a restart's. */
export type RestorationEpisode = {
	/** Restoration's launch with the snapshot the stream was running. */
	readonly start: ReconnectStart;
	/** The links that launch would bond, for the receiver it dials. */
	readonly linkSources: () => readonly string[];
	/** "Keep trying" rearms restoration with that same snapshot. */
	readonly rearm: () => void;
	/** The network input that launch reads, if it reads one. */
	readonly networkInput?: () => NetworkInputKind | undefined;
	/** How long the receiver that launch dials has to be left alone. */
	readonly refusalPauseMs?: () => number;
};

/** An attempt's Start, with the contract of `StreamReconnectDeps.start`. */
export type ReconnectStart = StreamReconnectDeps["start"];

type Episode = {
	/** This run of the window; Keep trying starts a new one. */
	token: string;
	phase: "reconnecting" | "expired";
	/** Keep trying: the streamer's own window, which the off switch leaves alone. */
	manual: boolean;
	/** It began with a Start, and no stream ran before it. */
	firstStart: boolean;
	/** A running stream was lost, as opposed to a failed Start. */
	lost: boolean;
	/** The Start it retries is the box's own, at boot. */
	atBoot: boolean;
	/** An ending was told since a Start or Keep trying last took the window. */
	endTold: boolean;
	/**
	 * What every attempt starts: the restart's Start, or restoration's launch
	 * until a Start the streamer pressed takes the window over.
	 */
	start: ReconnectStart;
	/**
	 * The restart caller's launch check: an attempt launches only while it
	 * holds. Dropped when the streamer takes the window over.
	 */
	launchCurrent: (() => boolean) | undefined;
	linkSources: () => readonly string[];
	rearm: () => void;
	/** Spends the marker this window would restore, refreshed after a rearm. */
	spendRestoration: () => void;
	/** The network input every attempt reads, if it reads one. */
	networkInput: () => NetworkInputKind | undefined;
	/** How long the receiver every attempt dials has to be left alone. */
	refusalPauseMs: () => number;
	/** Set when the window ran out: what was missing then. */
	reason: StreamReconnectExpiry;
	/** With `no_input`: which input. */
	input: NetworkInputKind | undefined;
	/** After a `no_input` end: until when the publisher's return resumes. */
	resumeUntil: number | undefined;
	cancelResume: (() => void) | undefined;
	/** Set while the publisher's return resumes: the box must not restart. */
	letBoxGo: (() => void) | undefined;
	deadline: number;
	/** The deadline passed during an attempt: no new attempt starts. */
	closing: boolean;
	probeMs: number;
	attempts: number;
	failures: number;
	inFlight: boolean;
	edgePending: boolean;
	/** A returning publisher no attempt has tried yet: it needs no new link. */
	inputPending: boolean;
	/** The one attempt past the deadline, for such a publisher, has run. */
	lastChanceUsed: boolean;
	lastSources: ReadonlySet<string>;
	lastAttemptStartedAt: number;
	lastAttemptEndedAt: number;
	nextAt: number;
	cancelTimer: (() => void) | undefined;
	cancelDeadline: (() => void) | undefined;
	endRestart: (() => void) | undefined;
	removeLinkListener: (() => void) | undefined;
	readonly removeStopListener: () => void;
};

export function createStreamReconnect(deps: StreamReconnectDeps) {
	let episode: Episode | undefined;

	const status = (): StreamReconnectStatus | null => {
		const ep = episode;
		if (ep === undefined) return null;
		if (ep.phase === "reconnecting") {
			const input = awaited(ep);
			return {
				state: "reconnecting",
				// Whole milliseconds on the wire; the clock counts fractions.
				remaining_ms: Math.ceil(Math.max(0, ep.deadline - deps.now())),
				...(input !== undefined ? { input } : {}),
				...(ep.firstStart ? { first_start: true as const } : {}),
				token: ep.token,
			};
		}
		return {
			state: "expired",
			reason: ep.reason,
			...(ep.input !== undefined ? { input: ep.input } : {}),
			...(resumes(ep) ? { resumes: true as const } : {}),
			...(ep.firstStart ? { first_start: true as const } : {}),
			token: ep.token,
		};
	};

	/** The publisher's answer for this window; none while no link is up. */
	const away = (ep: Episode): "empty" | "unsure" | undefined =>
		ep.linkSources().length > 0 && ep.networkInput() !== undefined
			? deps.publisherAway?.()
			: undefined;
	/** The network input the window waits for, when the log is sure it is empty. */
	const awaited = (ep: Episode): NetworkInputKind | undefined =>
		away(ep) === "empty" ? ep.networkInput() : undefined;
	/**
	 * Is a publisher's return still waiting for its attempt? Not once the log
	 * says the input is empty again, or cannot say: then the probe decides.
	 */
	const returned = (ep: Episode): boolean => {
		if (ep.inputPending && away(ep) !== undefined) ep.inputPending = false;
		return ep.inputPending;
	};
	/** After a `no_input` end: does the publisher's return still resume? */
	const resumes = (ep: Episode): boolean =>
		ep.phase === "expired" &&
		ep.resumeUntil !== undefined &&
		deps.now() < ep.resumeUntil &&
		deps.settings().enabled;
	const publish = () => deps.publish(status());

	/** Cancels both timers and the link listener; the restarting flag stays. */
	const stopTrying = (ep: Episode) => {
		ep.cancelTimer?.();
		ep.cancelTimer = undefined;
		ep.cancelDeadline?.();
		ep.cancelDeadline = undefined;
		ep.removeLinkListener?.();
		ep.removeLinkListener = undefined;
		ep.cancelResume?.();
		ep.cancelResume = undefined;
	};
	const endRestart = (ep: Episode) => {
		ep.endRestart?.();
		ep.endRestart = undefined;
	};
	const letBoxGo = (ep: Episode) => {
		ep.letBoxGo?.();
		ep.letBoxGo = undefined;
	};

	/** Ends the episode, in either phase; no later edge or timer acts on it. */
	const end = (ep: Episode, why: string) => {
		if (episode !== ep) return;
		episode = undefined;
		stopTrying(ep);
		endRestart(ep);
		letBoxGo(ep);
		ep.removeStopListener();
		deps.log("ended", { why, attempts: ep.attempts });
		publish();
	};

	const automaticOff = (ep: Episode) => !ep.manual && !deps.settings().enabled;
	const overdue = (ep: Episode) => deps.now() >= ep.deadline;

	const rearm = (ep: Episode) => {
		if (episode !== ep || deps.isStreaming()) return;
		ep.rearm();
		ep.spendRestoration = deps.holdRestoration();
	};
	const refreshSavedRestoration = (ep: Episode) => {
		if (ep.start !== deps.start) return;
		if (ep.launchCurrent?.() === false) {
			// The restart caller's check keeps the saved settings off air until
			// Keep trying: restoration may bring back neither them nor the
			// stream the window held, whether automatic reconnect is on or off.
			ep.spendRestoration();
			return;
		}
		if (automaticOff(ep)) return;
		rearm(ep);
	};

	/** Is a link up that the last attempt did not have? */
	const freshLink = (ep: Episode): boolean =>
		ep.linkSources().some((source) => !ep.lastSources.has(source));
	/** When the receiver has been left alone long enough; a new link does not wait. */
	const rested = (ep: Episode): number =>
		deps.now() + (freshLink(ep) ? 0 : ep.refusalPauseMs());

	const nextDue = (ep: Episode): number => {
		let due = ep.nextAt;
		if (ep.linkSources().length === 0)
			due = Math.max(due, ep.lastAttemptStartedAt + ep.probeMs);
		// An empty input, or a log that cannot say: the probe, not the backoff.
		else if (away(ep) !== undefined)
			due = Math.max(due, ep.lastAttemptStartedAt + INPUT_PROBE_MS);
		return Math.max(due, rested(ep));
	};

	const arm = (ep: Episode) => {
		ep.cancelTimer?.();
		ep.cancelTimer = undefined;
		const due = nextDue(ep);
		if (due >= ep.deadline) return;
		ep.cancelTimer = deps.schedule(
			() => onTimer(ep),
			Math.max(0, due - deps.now()),
		);
	};

	const expire = (ep: Episode) => {
		if (episode !== ep || ep.phase !== "reconnecting") return;
		ep.phase = "expired";
		ep.closing = false;
		// The input is named when the log is sure it is empty, and also when the
		// log lost lines and the last one it did show said so.
		const answer = away(ep);
		const input =
			answer === "empty" ||
			(answer === "unsure" && deps.inputLikelyEmpty?.() === true)
				? ep.networkInput()
				: undefined;
		ep.input = input;
		ep.reason =
			ep.linkSources().length === 0
				? "no_link"
				: input !== undefined
					? "no_input"
					: "start_failed";
		stopTrying(ep);
		ep.inputPending = false;
		// The camera's return resumes only with the automatic window on, and not
		// for ever.
		ep.resumeUntil =
			ep.reason === "no_input" && deps.settings().enabled
				? deps.now() + INPUT_WAIT_MAX_MS
				: undefined;
		if (ep.resumeUntil !== undefined) {
			ep.cancelResume = deps.schedule(
				() => endResume(ep, "waited long enough"),
				INPUT_WAIT_MAX_MS,
			);
			// Taken before the restarting flag, and its hold, go.
			ep.letBoxGo ??= deps.keepBoxUp();
		}
		deps.log("window ran out", {
			attempts: ep.attempts,
			reason: ep.reason,
			...(input !== undefined ? { input } : {}),
			resumes: ep.resumeUntil !== undefined,
		});
		// Nothing retries now, a reboot included; for a missing input, only the
		// publisher coming back (`inputReturned`), while `resumes` says so.
		deps.disarmRestoration();
		deps.announceExpired(
			ep.reason,
			ep.token,
			input,
			ep.resumeUntil !== undefined,
			{ firstStart: ep.firstStart, atBoot: ep.atBoot, toldBefore: ep.endTold },
		);
		ep.endTold = true;
		// The end state first, then the restarting flag: the session stays held.
		publish();
		endRestart(ep);
	};

	/** The wait for the publisher is over: the end state promises nothing now. */
	const endResume = (ep: Episode, why: string) => {
		if (episode !== ep || ep.phase !== "expired") return;
		if (ep.resumeUntil === undefined) return;
		ep.resumeUntil = undefined;
		ep.cancelResume?.();
		ep.cancelResume = undefined;
		letBoxGo(ep);
		deps.log("no longer waiting for the input", { why });
		deps.announceExpired(ep.reason, ep.token, ep.input, false, {
			firstStart: ep.firstStart,
			atBoot: ep.atBoot,
			toldBefore: true,
		});
		publish();
	};

	const succeed = (ep: Episode) => {
		if (episode !== ep) return;
		const wasReconnecting = ep.phase === "reconnecting";
		end(ep, "reconnected");
		if (wasReconnecting)
			deps.announceReconnected({
				firstStart: ep.firstStart,
				atBoot: ep.atBoot,
			});
	};

	const attempt = (ep: Episode) => {
		const sources = ep.linkSources();
		ep.cancelTimer?.();
		ep.cancelTimer = undefined;
		ep.inFlight = true;
		ep.edgePending = false;
		ep.inputPending = false;
		ep.lastSources = new Set(sources);
		ep.lastAttemptStartedAt = deps.now();
		ep.attempts++;
		deps.log("attempt", { attempt: ep.attempts, links: sources.length });
		// Read live: Keep trying makes an attempt already on its way the
		// streamer's own, so the restart's check stops applying to it.
		const launchCurrent = ep.launchCurrent;
		/** The restart's check said no to this attempt. */
		let refused = false;
		const launchWanted = () => {
			const wanted = ep.launchCurrent?.() ?? true;
			if (!wanted) refused = true;
			return wanted;
		};
		void ep
			.start(
				() => episode === ep && ep.phase === "reconnecting" && launchWanted(),
				launchCurrent === undefined ? undefined : launchWanted,
			)
			.then(
				(outcome) => outcome,
				() => ({ result: "failed" }) as { result: string; local?: boolean },
			)
			.then(({ result, local }) => {
				if (episode !== ep) return;
				ep.inFlight = false;
				ep.lastAttemptEndedAt = deps.now();
				if (result === "started") {
					succeed(ep);
					return;
				}
				if (
					CANCELLED_RESULTS.has(result) &&
					refused &&
					launchCurrent !== undefined &&
					ep.launchCurrent !== launchCurrent &&
					ep.phase === "reconnecting"
				) {
					// The restart's check refused this attempt just before Keep trying
					// made the window the streamer's own: that window tries again.
					deps.log("attempt refused by a check Keep trying dropped", {
						attempt: ep.attempts,
					});
					arm(ep);
					return;
				}
				if (CANCELLED_RESULTS.has(result)) {
					// A Stop, another Start or the engine itself ended this Start:
					// nothing failed, and nothing here may start it again, nor may a
					// later restoration bring back the stream this window held.
					deps.log("attempt cancelled", { attempt: ep.attempts, result });
					ep.spendRestoration();
					end(ep, "start cancelled");
					return;
				}
				ep.failures++;
				const backoff = Math.min(
					BACKOFF_MIN_MS * 2 ** (ep.failures - 1),
					BACKOFF_MAX_MS,
				);
				ep.nextAt = deps.now() + backoff;
				deps.log("attempt failed", { attempt: ep.attempts, result, backoff });
				if (ep.phase !== "reconnecting") return;
				if (automaticOff(ep) || (local === true && !ep.manual)) {
					expire(ep);
					return;
				}
				if (ep.closing || overdue(ep)) {
					if (!lastChance(ep)) expire(ep);
					return;
				}
				refreshSavedRestoration(ep);
				if (returned(ep) && onInputEdge(ep) !== "ignored") return;
				if (ep.edgePending && onEdge(ep)) return;
				arm(ep);
			});
	};

	/**
	 * The deadline has come with a publisher's return that no attempt tried:
	 * one attempt more, whose failure ends the window. True when it started.
	 */
	const lastChance = (ep: Episode): boolean => {
		if (!returned(ep) || ep.lastChanceUsed || ep.inFlight) return false;
		if (automaticOff(ep) || deps.isStreaming()) return false;
		ep.lastChanceUsed = true;
		ep.closing = true;
		ep.cancelDeadline?.();
		ep.cancelDeadline = undefined;
		ep.cancelTimer?.();
		ep.cancelTimer = undefined;
		// Like every attempt on an input edge: the spacing, and the pause after
		// refusals.
		const wait =
			Math.max(ep.lastAttemptEndedAt + EDGE_SPACING_MS, rested(ep)) -
			deps.now();
		deps.log("deadline with a returned input untried", {
			waitMs: Math.max(0, wait),
		});
		if (wait <= 0) {
			attempt(ep);
			return true;
		}
		ep.cancelTimer = deps.schedule(() => {
			if (episode !== ep || ep.phase !== "reconnecting" || !ep.closing) return;
			ep.cancelTimer = undefined;
			if (ep.inFlight || deps.isStreaming()) return;
			// The publisher may have left again while this waited.
			if (returned(ep) && !automaticOff(ep)) attempt(ep);
			else expire(ep);
		}, wait);
		return true;
	};

	/** May an attempt start now? Ends the window when it may never again. */
	const mayAttempt = (ep: Episode): boolean => {
		if (episode !== ep || ep.phase !== "reconnecting" || ep.closing)
			return false;
		if (overdue(ep) || automaticOff(ep)) {
			if (!ep.inFlight && !(overdue(ep) && lastChance(ep))) expire(ep);
			return false;
		}
		return !deps.isStreaming();
	};

	/** True when the edge started an attempt. */
	const onEdge = (ep: Episode): boolean => {
		if (ep.inFlight) {
			if (episode === ep) ep.edgePending = true;
			return false;
		}
		if (!mayAttempt(ep)) return false;
		if (!freshLink(ep)) return false;
		if (away(ep) !== undefined) {
			// A new link brings no camera: while the input is empty, or the log
			// cannot say, the probe keeps its pace.
			arm(ep);
			return false;
		}
		const spaced = ep.lastAttemptEndedAt + EDGE_SPACING_MS;
		if (deps.now() < spaced) {
			// A new link may skip the backoff, not the spacing.
			ep.nextAt = Math.min(ep.nextAt, spaced);
			arm(ep);
			return false;
		}
		attempt(ep);
		return true;
	};

	/** A returning publisher: an attempt without waiting for a new link. */
	const onInputEdge = (ep: Episode): InputReturnResult => {
		if (ep.inFlight) {
			ep.inputPending = true;
			return "pending";
		}
		if (!mayAttempt(ep)) return "ignored";
		const spaced = ep.lastAttemptEndedAt + EDGE_SPACING_MS;
		const due = Math.max(spaced, rested(ep));
		if (deps.now() < due) {
			// The backoff and the probe give way; the spacing and the pause after
			// refusals do not.
			ep.inputPending = true;
			ep.nextAt = Math.min(ep.nextAt, spaced);
			ep.cancelTimer?.();
			ep.cancelTimer = deps.schedule(
				() => onTimer(ep),
				Math.max(0, due - deps.now()),
			);
			return "pending";
		}
		attempt(ep);
		return "attempt";
	};

	const onTimer = (ep: Episode) => {
		if (episode !== ep) return;
		ep.cancelTimer = undefined;
		if (ep.inFlight || !mayAttempt(ep)) return;
		// A returned publisher waited for the spacing, and does not for the probe.
		const due = returned(ep) ? rested(ep) : nextDue(ep);
		if (deps.now() >= due) attempt(ep);
		else arm(ep);
	};

	const onDeadline = (ep: Episode) => {
		if (episode !== ep || ep.phase !== "reconnecting") return;
		ep.cancelDeadline = undefined;
		if (ep.inFlight) {
			// The attempt that is running decides: back, or the end state.
			ep.closing = true;
			ep.cancelTimer?.();
			ep.cancelTimer = undefined;
			deps.log("deadline during an attempt", { attempt: ep.attempts });
			return;
		}
		if (!lastChance(ep)) expire(ep);
	};

	/** Starts retrying in `ep`, for a full window from now. */
	const run = (
		ep: Episode,
		{ immediately = false, afterFailedStart = false } = {},
	) => {
		const { maxMs } = deps.settings();
		ep.phase = "reconnecting";
		ep.closing = false;
		ep.lastChanceUsed = false;
		ep.resumeUntil = undefined;
		ep.cancelResume?.();
		ep.cancelResume = undefined;
		const beganAt = deps.now();
		ep.deadline = beganAt + maxMs;
		if (afterFailedStart) {
			// The failed Start counts as a try. Measure the next probe and the
			// deadline from the same time so a minimum-length window cannot probe.
			ep.lastAttemptStartedAt = beganAt;
			ep.lastAttemptEndedAt = beganAt;
			ep.nextAt = beganAt + BACKOFF_MIN_MS;
		}
		ep.probeMs = Math.min(NO_LINK_PROBE_MS, Math.floor(maxMs / 3));
		refreshSavedRestoration(ep);
		// A window that began with a Start says what it waits for before the
		// restarting flag goes up: a page that had the flag alone, for however
		// short, would say that a connection is restarting.
		if (ep.firstStart && ep.endRestart === undefined) publish();
		ep.endRestart ??= deps.beginRestart();
		letBoxGo(ep);
		ep.removeLinkListener ??= deps.onLinkChange(() => {
			onEdge(ep);
		});
		ep.cancelDeadline?.();
		ep.cancelDeadline = deps.schedule(
			() => onDeadline(ep),
			Math.max(0, ep.deadline - deps.now()),
		);
		publish();
		if (ep.inFlight) return;
		if (
			immediately &&
			ep.linkSources().length > 0 &&
			away(ep) === undefined &&
			!deps.isStreaming()
		)
			attempt(ep);
		else arm(ep);
	};

	/**
	 * A newer Start of the saved settings is the stream wanted now. A window that
	 * retried another launch (restoration's, for the stream that ran before, with
	 * its receiver) retries this Start's from here on, and never the older one
	 * again. True when the launch changed.
	 */
	const takeSavedStart = (ep: Episode): boolean => {
		const replaced = ep.start !== deps.start;
		ep.start = deps.start;
		ep.launchCurrent = undefined;
		ep.linkSources = deps.linkSources;
		ep.rearm = deps.rearmRestoration;
		ep.networkInput = deps.networkInput ?? (() => undefined);
		ep.refusalPauseMs = deps.refusalPauseMs ?? (() => 0);
		ep.lastSources = new Set(ep.linkSources());
		ep.inputPending = false;
		ep.edgePending = false;
		return replaced;
	};

	const open = (restoration?: RestorationEpisode): Episode => {
		const linkSources = restoration?.linkSources ?? deps.linkSources;
		const ep: Episode = {
			token: deps.token(),
			phase: "reconnecting",
			lost: false,
			manual: false,
			firstStart: false,
			atBoot: false,
			endTold: false,
			start: restoration?.start ?? deps.start,
			launchCurrent: undefined,
			linkSources,
			rearm: restoration?.rearm ?? deps.rearmRestoration,
			spendRestoration: deps.holdRestoration(),
			networkInput:
				restoration?.networkInput ?? deps.networkInput ?? (() => undefined),
			refusalPauseMs:
				restoration?.refusalPauseMs ?? deps.refusalPauseMs ?? (() => 0),
			reason: "no_link",
			input: undefined,
			resumeUntil: undefined,
			cancelResume: undefined,
			letBoxGo: undefined,
			deadline: deps.now(),
			closing: false,
			probeMs: NO_LINK_PROBE_MS,
			attempts: 0,
			failures: 0,
			inFlight: false,
			edgePending: false,
			inputPending: false,
			lastChanceUsed: false,
			lastSources: new Set(linkSources()),
			lastAttemptStartedAt: deps.now(),
			lastAttemptEndedAt: deps.now(),
			nextAt: deps.now() + BACKOFF_MIN_MS,
			cancelTimer: undefined,
			cancelDeadline: undefined,
			endRestart: undefined,
			removeLinkListener: undefined,
			removeStopListener: deps.onOperatorStop(() => {
				// The notice goes with the window: the streamer chose to stop.
				if (episode === ep) deps.clearExpired();
				end(ep, "operator stop");
			}),
		};
		episode = ep;
		return ep;
	};

	return {
		/** A missing publisher can silence every link without a network fault. */
		lostStream: () => episode?.lost === true && status()?.input === undefined,

		/**
		 * A connection restart stopped the stream and its Start did not start it
		 * again. With the window on, it opens, unless the cause is on the box
		 * (`local`) and neither a link nor the network input's publisher coming
		 * back could fix it. Then, or with it off, the end state (the notice with
		 * "Keep trying") stands at once and nothing retries.
		 */
		afterRestartStartFailed(failure: RestartFailure): void {
			if (episode !== undefined || deps.isStreaming()) return;
			const ep = open();
			ep.launchCurrent = failure.launchCurrent;
			const noLink = deps.linkSources().length === 0;
			ep.lost = failure.totalLoss || noLink;
			const input =
				failure.inputReturned === true || failure.inputLost === true;
			const local =
				failure.local === true && !(failure.totalLoss || noLink || input);
			if (!deps.settings().enabled || local) {
				deps.log("not reconnecting on its own", {
					enabled: deps.settings().enabled,
					local,
				});
				expire(ep);
				return;
			}
			deps.log("window opened", {
				maxMs: deps.settings().maxMs,
				...(failure.inputLost === true ? { inputLost: true } : {}),
			});
			run(ep);
		},

		/**
		 * Whether the streamer asked the window running now to keep trying. Taken
		 * before a profile push cuts that window's own attempt, which ends it, and
		 * read when the push's Start has failed: a press in between counts too.
		 */
		captureKeepTrying(): () => boolean {
			const ep = episode?.phase === "reconnecting" ? episode : undefined;
			return () => ep?.phase === "reconnecting" && ep.manual;
		},

		/**
		 * A profile push stopped the stream and its Start did not start it again.
		 * The window opens by the same rule as after a connection restart, but
		 * where it does not, nothing opens and this is `not_taken`: the push then
		 * reports the failure itself. A window already reconnecting takes the
		 * push's Start: a full window from now with the pushed profile, or its end
		 * state (`expired`, with the window's own notice) when the cause is on the
		 * box or automatic reconnect is off. Neither holds back a window the
		 * streamer asked to keep trying, also one whose attempt the push cut
		 * (`keepTrying`). One that had run out belongs to an earlier stream and
		 * gives way.
		 */
		afterProfileStartFailed(failure: ProfileStartFailure): ProfileTakeover {
			if (deps.isStreaming()) return "not_taken";
			if (episode?.phase === "reconnecting") {
				const replaced = takeSavedStart(episode);
				deps.log("window takes a profile push", {
					local: failure.local,
					...(replaced ? { replacedLaunch: true } : {}),
				});
				if (automaticOff(episode) || (failure.local && !episode.manual)) {
					expire(episode);
					return "expired";
				}
				run(episode, { afterFailedStart: true });
				return "reconnecting";
			}
			const enabled = deps.settings().enabled;
			if (!failure.keepTrying && (!enabled || failure.local)) {
				deps.log("not reconnecting on its own", {
					enabled,
					local: failure.local,
					profile: true,
				});
				return "not_taken";
			}
			if (episode !== undefined) {
				deps.clearExpired();
				end(episode, "replaced by a profile push");
			}
			const ep = open();
			ep.manual = failure.keepTrying;
			deps.log("window opened", {
				maxMs: deps.settings().maxMs,
				profile: true,
				...(failure.keepTrying ? { keepTrying: true } : {}),
			});
			run(ep);
			return "reconnecting";
		},

		/**
		 * A Start the streamer asked for failed in the engine, and nothing
		 * publishes to the network input it reads: with the window on, it opens
		 * and waits for the camera like after a stop for the empty input. A
		 * window that is already open, or ended, takes the Start the same way: a
		 * full window from now, retrying this Start's launch and no longer the
		 * one it had (restoration's, for the stream that ran before). False when
		 * no window waits for the input after this, and the Start's own failure
		 * stands.
		 *
		 * A window this opens began with a Start: its status says `first_start`.
		 * So does one that had run out, which starts over with this Start. A
		 * window still reconnecting a stream that ran keeps what it says, since
		 * its viewers still wait for that stream, and it is never the box's own
		 * at boot. `by` is who asked: a window that began with a Start is the
		 * box's own at boot only until a person's Start or Keep trying takes it.
		 */
		afterStartWithoutInput(by: StartWithoutInputBy = "operator"): boolean {
			if (deps.isStreaming() || !deps.settings().enabled) return false;
			const current = episode;
			if (current !== undefined) {
				// Judged by what this Start launches, not by what the window had.
				if (
					current.inFlight ||
					deps.linkSources().length === 0 ||
					deps.networkInput?.() === undefined ||
					deps.publisherAway?.() !== "empty"
				)
					return false;
				const replaced = takeSavedStart(current);
				const expired = current.phase === "expired";
				if (expired) deps.clearExpired();
				if (expired) current.firstStart = true;
				// A window still reconnecting a stream that ran stays that
				// stream's, also when the box's own Start joins it: its page says
				// "Reconnecting", and so does its ending.
				current.atBoot = by === "boot" && current.firstStart;
				current.endTold = false;
				if (expired) {
					current.lost = false;
					current.failures = 0;
					current.lastSources = new Set(current.linkSources());
					current.input = undefined;
					current.token = deps.token();
				}
				deps.log("window takes a Start without input", {
					expired,
					...(replaced ? { replacedLaunch: true } : {}),
				});
				run(current, { afterFailedStart: true });
				return true;
			}
			if (deps.networkInput?.() === undefined) return false;
			if (deps.publisherAway?.() !== "empty") return false;
			const ep = open();
			ep.firstStart = true;
			ep.atBoot = by === "boot";
			deps.log("window opened", {
				maxMs: deps.settings().maxMs,
				startWithoutInput: true,
				...(ep.atBoot ? { atBoot: true } : {}),
			});
			run(ep, { afterFailedStart: true });
			return true;
		},

		/**
		 * The Start at boot found no link, or failed for a cause that is not on
		 * the box: with the window on, it opens and retries that Start. A window
		 * that already reconnects retries for this Start too. False when nothing
		 * retries, and the Start's own failure stands.
		 */
		afterBootStartFailed(): boolean {
			if (deps.isStreaming() || !deps.settings().enabled) return false;
			if (episode !== undefined) return episode.phase === "reconnecting";
			const ep = open();
			ep.firstStart = true;
			ep.atBoot = true;
			deps.log("window opened", {
				maxMs: deps.settings().maxMs,
				atBoot: true,
			});
			run(ep, { afterFailedStart: true });
			return true;
		},

		/**
		 * Stream restoration's one attempt did not start the stream. With the
		 * window on, it opens unless the cause is on the box, and runs the
		 * episode's launch; with it off, the end state stands at once. False
		 * when nothing opened. A window already open (a connection restart's)
		 * stays as it is, and counts as taken.
		 */
		afterRestorationFailed(
			restoration: RestorationEpisode,
			failure: RestorationFailure,
		): boolean {
			if (episode !== undefined) return true;
			if (deps.isStreaming()) return false;
			if (failure.cause === "local") {
				deps.log("not reconnecting: the cause is on the box", {
					restoration: true,
				});
				return false;
			}
			const ep = open(restoration);
			ep.lost = true;
			if (!deps.settings().enabled) {
				deps.log("not reconnecting on its own", {
					enabled: false,
					restoration: true,
				});
				expire(ep);
				return true;
			}
			deps.log("window opened", {
				maxMs: deps.settings().maxMs,
				restoration: true,
				cause: failure.cause,
			});
			run(ep);
			return true;
		},

		/**
		 * "Keep trying": another full window, both while reconnecting and after
		 * the window ran out. Refused without a current window or with a token
		 * from an earlier run of it.
		 */
		keepTrying(token: string): KeepTryingResult {
			const ep = episode;
			if (ep === undefined || ep.token !== token || deps.isStreaming()) {
				deps.log("keep trying refused", {});
				return "refused";
			}
			const expired = ep.phase === "expired";
			if (expired) {
				deps.clearExpired();
				if (ep.start !== deps.start) rearm(ep);
				ep.failures = 0;
				ep.lastSources = new Set();
				ep.nextAt = deps.now();
			}
			ep.manual = true;
			// The streamer's own Start now: a restart caller's check no longer applies.
			ep.launchCurrent = undefined;
			// A person asked for this window: it is no longer the box's own.
			ep.atBoot = false;
			ep.endTold = false;
			ep.token = deps.token();
			deps.log("keep trying", { expired });
			// Pressed while the receiver is left alone, it asks at once: it is a
			// person's Start, and the pause can outlast the whole window.
			run(ep, { immediately: expired || rested(ep) > deps.now() });
			return "reconnecting";
		},

		/**
		 * A camera or encoder started publishing to the network input again.
		 * While the window runs: an attempt now, spacing allowing. After a
		 * window that ran out because that input was empty: a new automatic
		 * window, with the off switch respected. The caller calls this once per
		 * return of the publisher.
		 */
		inputReturned(): InputReturnResult {
			const ep = episode;
			if (ep === undefined || deps.isStreaming()) return "ignored";
			if (ep.phase === "reconnecting") {
				const result = onInputEdge(ep);
				deps.log("input returned", { result, attempt: ep.attempts });
				return result;
			}
			if (!resumes(ep)) {
				deps.log("input returned, not reconnecting", { reason: ep.reason });
				// The switch went off, or the wait ran out, since the end state said
				// it would resume: correct what it says.
				endResume(ep, "not resuming");
				return "ignored";
			}
			deps.clearExpired();
			if (ep.start !== deps.start) rearm(ep);
			ep.failures = 0;
			const paused = rested(ep) > deps.now();
			ep.lastSources = new Set(ep.linkSources());
			ep.inputPending = paused && ep.linkSources().length > 0;
			ep.nextAt = deps.now();
			ep.input = undefined;
			ep.manual = false;
			ep.token = deps.token();
			deps.log("input returned, window reopened", {});
			run(ep, { immediately: !paused });
			return "reopened";
		},

		/**
		 * The network input an open window retries on or waits for: while it
		 * reconnects, and after a `no_input` end that still resumes.
		 */
		networkInput(): NetworkInputKind | undefined {
			const ep = episode;
			if (ep === undefined) return undefined;
			if (ep.phase === "expired" && !resumes(ep)) return undefined;
			return ep.networkInput();
		},

		/** A successful save updates the next launch of a saved-settings window. */
		savedLaunchChanged(): void {
			const ep = episode;
			if (ep?.phase !== "reconnecting") return;
			refreshSavedRestoration(ep);
			// Another receiver has not refused anything.
			if (!ep.inFlight && !ep.closing) arm(ep);
		},

		/**
		 * The settings were saved. An end state that said the stream starts
		 * again with the camera no longer holds once the automatic window is
		 * switched off: say so now, not when the camera returns.
		 */
		settingsChanged(): void {
			const ep = episode;
			if (ep === undefined || ep.phase !== "expired") return;
			if (ep.resumeUntil !== undefined && !deps.settings().enabled)
				endResume(ep, "automatic reconnect switched off");
		},

		/** The publisher's answer changed: publish what the window says now. */
		republish(): void {
			const ep = episode;
			if (ep === undefined) return;
			publish();
			// A probe wait that no longer applies ends at the next timer.
			if (ep.phase === "reconnecting" && !ep.inFlight && !ep.closing) arm(ep);
		},

		/** A session committed, by this window or any other start. */
		noteStreamStarted(): void {
			if (episode !== undefined) succeed(episode);
		},

		status,

		/** Tests only. */
		resetForTest(): void {
			if (episode !== undefined) {
				stopTrying(episode);
				endRestart(episode);
				letBoxGo(episode);
				episode.removeStopListener();
			}
			episode = undefined;
		},
	};
}

export type StreamReconnect = ReturnType<typeof createStreamReconnect>;

/** Reads the box's two settings, with the defaults for a config without them. */
export function reconnectSettings(config: {
	readonly auto_reconnect?: boolean | undefined;
	readonly auto_reconnect_max_s?: number | undefined;
}): StreamReconnectSettings {
	const seconds = config.auto_reconnect_max_s ?? RECONNECT_DEFAULT_MAX_S;
	const bounded = Math.min(
		RECONNECT_MAX_MAX_S,
		Math.max(RECONNECT_MIN_MAX_S, Math.round(seconds)),
	);
	return {
		enabled: config.auto_reconnect !== false,
		maxMs:
			(Number.isFinite(bounded) ? bounded : RECONNECT_DEFAULT_MAX_S) * 1000,
	};
}
