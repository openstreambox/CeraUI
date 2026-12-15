/*
  RECONNECTING A STREAM THAT LOST EVERY LINK.

  A connection restart (connection-restart.ts) stops the session and starts it
  again. When every link is gone, that Start fails at once
  (`no_available_network_connections`), and on its own nothing would try again
  when a link comes back. This window does: until the streamer presses Stop, it
  starts the stream again for up to the box's maximum retry time (default two
  minutes, `auto_reconnect_max_s`), and says "Stream reconnected" when it is
  back. The setting `auto_reconnect: false` turns the automatic window off.

  WHEN IT OPENS. Only after every link was lost: the restart was for a total
  loss, or no link source is left when its Start fails. A restart that failed
  for another reason while links are up (a capture device gone, say) does not
  retry on its own; it goes straight to the end state below, where the streamer
  can still choose "Keep trying".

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
    attempt at once, within the same spacing as a link edge. One that was not
    tried when the deadline came gets one last attempt, with that spacing
    too. A return that waits for its attempt is dropped when the log says the
    input is empty again, or cannot say.
  - When the window runs out with the input empty, it says so (`no_input`),
    not that links were up; also when the log lost lines and the last one it
    showed said the input is empty (`inputLikelyEmpty`). With the automatic
    window on, the camera's return then runs a new automatic window
    (`resumes`), for INPUT_WAIT_MAX_MS at most; after that, and from the
    moment the automatic window is switched off, nothing retries and the end
    state says so.

  A Stop ends all of it, as everywhere.

  AFTER A `no_link` END, A LINK MAY RESUME IT (off unless set). With the wait
  for a link set (`linkWaitMs`, config `auto_reconnect_link_wait_s`) and the
  automatic window on, a window that ran out with no link up keeps listening
  for links: the first edge that brings one runs a new automatic window, like
  the camera's return above. It costs no attempts while it waits: no probe
  runs, only the link listener and the bound. The bound runs from the first
  `no_link` end of the episode, across windows it reopened, so a link that
  flaps does not extend it; Keep trying gives a fresh one. The end state says
  `resumes` while it holds. Restoration stays disarmed during the wait, as
  after any end, so a reboot does not start the stream. A window that began
  with a Start does not wait: the person who pressed it sees it fail. The
  wait comes from the config loaded at backend start, and no setting writes
  it, so a hand edit of the key applies after a restart. A Stop ends a
  current wait.

  The resume belongs to the destination (receiver, relay and stream ID) that
  was streaming when the links went away: the one the launch that went on air
  sent to, remembered when it committed (stream-destination.ts). After a backend
  restart the restoration marker says it until the next commit. Without either,
  the window promises and resumes nothing.

  From its first wait for a link on, the episode is `bound`: it starts, arms and
  promises only while its launch would dial that destination and the saved
  settings name it too (`mayLaunch`). It asks before every attempt, when the
  launch reads the settings, and after the address lookup, before anything is
  written. A save of another destination therefore ends a window that a link
  reopened, also while it waits for the camera, and takes back the promise of
  one that still waits; saving the old one back within the wait restores that
  promise. A person's Start, or Keep trying, launches the saved settings and
  makes theirs the destination a later wait belongs to.

  It also opens when stream restoration's one attempt fails
  (stream-restoration.ts), links up or not: the streaming engine restarted
  under a running stream, most often because the receiver stopped taking data,
  so the stream stays wanted until the receiver or a link comes back. A cause
  on the box itself (a capture input gone, a modem switching mode) is the
  exception, as above, but there restoration keeps its own failure notice.
  Such an episode runs restoration's own launch, judges links for the receiver
  that launch dials, and rearms restoration from the same snapshot, all from
  the configuration the stream was running rather than the saved one. With the
  wait for a link set, Keep trying leaves the snapshot for the saved settings,
  so that they, and not the snapshot, are what a later link resumes. While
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
  while links are up backs off (BACKOFF_MIN_MS doubling to BACKOFF_MAX_MS). With
  no link to try, a quiet attempt runs at most once per probe interval
  (NO_LINK_PROBE_MS, or a third of a shorter window), in case an edge was missed.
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
			 * publisher returns. With `no_link`: when a link returns (off unless
			 * set). Absent when nothing retries.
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
	/** After a `no_link` end, how long a returning link still resumes; 0 or absent is off. */
	readonly linkWaitMs?: number;
};

/** The default maximum retry time, and the bounds a setting may take. */
export const RECONNECT_DEFAULT_MAX_S = 120;
export const RECONNECT_MIN_MAX_S = 30;
export const RECONNECT_MAX_MAX_S = 3600;
/** The bounds a wait for a link after a `no_link` end may take; 0 is off. */
export const LINK_WAIT_MIN_S = 60;
export const LINK_WAIT_MAX_S = 24 * 3600;

export const EDGE_SPACING_MS = 2_000;
export const BACKOFF_MIN_MS = 2_000;
export const BACKOFF_MAX_MS = 30_000;
export const NO_LINK_PROBE_MS = 30_000;
/**
 * The least time between two attempts while the network input is empty or
 * the gateway's log cannot say. An attempt on an empty input makes the
 * engine's reader ask the gateway many times a second, and two of them within
 * one journald rate-limit interval (30 s) could cost the log the very line
 * that says the publisher is back. Not shortened for a short window.
 */
export const INPUT_PROBE_MS = 30_000;
/** How long after a `no_input` end the publisher's return still resumes. */
export const INPUT_WAIT_MAX_MS = 30 * 60_000;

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
	/** The link sources a Start would bond now, for the configured receiver. */
	readonly linkSources: () => readonly string[];
	/** Calls back when the bond's link sources may have changed. */
	readonly onLinkChange: (listener: () => void) => () => void;
	readonly onOperatorStop: (listener: () => void) => () => void;
	readonly isStreaming: () => boolean;
	/** Raises `connection_restarting`; the returned function lowers it, once. */
	readonly beginRestart: () => () => void;
	/**
	 * A full, supervised Start of the session that stopped. It checks
	 * `stillWanted` after its last await, before the supervisor takes it, and
	 * does not start when it says no. `launchWanted`, when given, is asked
	 * again right before the launch, and `sendWanted` after its address
	 * lookup, before it saves anything. Never rejects. `local`: it failed for
	 * a cause on the box, which no automatic retry fixes.
	 */
	readonly start: (
		stillWanted: () => boolean,
		launchWanted?: () => boolean,
		sendWanted?: () => boolean,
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
	/** Receiver, relay and stream ID of the saved settings, as one comparable text. */
	readonly savedDestination?: () => string;
	/** The same of the launch that went on air last; `undefined` when nothing recorded it. */
	readonly streamedDestination?: () => string | undefined;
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
	/**
	 * Rearms restoration with that same snapshot, for this window's attempts
	 * and, with no wait for a link set, for "Keep trying".
	 */
	readonly rearm: () => void;
	/** The network input that launch reads, if it reads one. */
	readonly networkInput?: () => NetworkInputKind | undefined;
	/** Where that launch sends; unknown, it never resumes on a link. */
	readonly destination?: () => string | undefined;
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
	/** Set when the window ran out: what was missing then. */
	reason: StreamReconnectExpiry;
	/** With `no_input`: which input. */
	input: NetworkInputKind | undefined;
	/**
	 * After a `no_input` end: until when the publisher's return resumes. After
	 * a `no_link` end: until when a returning link does.
	 */
	resumeUntil: number | undefined;
	/** The bound of the wait for a link, set at the first `no_link` end. */
	linkWaitUntil: number | undefined;
	/**
	 * Where the stream that ran was launched to, `undefined` when nothing
	 * recorded it; a person's Start or Keep trying sets it to what is saved.
	 */
	destination: string | undefined;
	/** Where an attempt would send now. */
	launchDestination: () => string | undefined;
	/**
	 * The episode has waited for a link, so every automatic Start of it, after
	 * that wait or a later one, launches `destination` only. Nothing but a
	 * person's Start or Keep trying lifts this.
	 */
	bound: boolean;
	/** The last end state said that a return resumes. */
	resumeTold: boolean;
	cancelResume: (() => void) | undefined;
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
				remaining_ms: Math.max(0, ep.deadline - deps.now()),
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
	const linkWaitMs = (): number => deps.settings().linkWaitMs ?? 0;
	/**
	 * The one check every automatic Start, every promise of one and every rearm
	 * for one answers to. The restart caller's own check must hold. Once the
	 * episode has waited for a link, the stream that ran, the launch an attempt
	 * would make and the saved settings must also all name one destination.
	 */
	const mayLaunch = (ep: Episode): boolean =>
		ep.launchCurrent?.() !== false &&
		(!ep.bound ||
			(ep.destination !== undefined &&
				ep.launchDestination() === ep.destination &&
				deps.savedDestination?.() === ep.destination));
	/** After a `no_input` or `no_link` end: does a return still resume? */
	const resumes = (ep: Episode): boolean =>
		ep.phase === "expired" &&
		ep.resumeUntil !== undefined &&
		deps.now() < ep.resumeUntil &&
		deps.settings().enabled &&
		(ep.reason !== "no_link" || linkWaitMs() > 0) &&
		// The attempt would be refused, so the end state must not promise it.
		mayLaunch(ep);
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

	/** Ends the episode, in either phase; no later edge or timer acts on it. */
	const end = (ep: Episode, why: string) => {
		if (episode !== ep) return;
		episode = undefined;
		stopTrying(ep);
		endRestart(ep);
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
		if (!mayLaunch(ep)) {
			// Until a Start or Keep trying, a reboot may bring back neither the
			// saved settings nor the stream the window held, whether automatic
			// reconnect is on or off.
			ep.spendRestoration();
			return;
		}
		// A snapshot does not follow saves. Once bound it is armed again all the
		// same: the old destination saved back undoes the disarming above.
		if ((ep.start !== deps.start && !ep.bound) || automaticOff(ep)) return;
		rearm(ep);
	};

	const nextDue = (ep: Episode): number => {
		if (ep.linkSources().length === 0)
			return Math.max(ep.nextAt, ep.lastAttemptStartedAt + ep.probeMs);
		// An empty input, or a log that cannot say: the probe, not the backoff.
		if (away(ep) !== undefined)
			return Math.max(ep.nextAt, ep.lastAttemptStartedAt + INPUT_PROBE_MS);
		return ep.nextAt;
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
		// for ever; a returning link only with its wait set, and not for ever.
		ep.resumeUntil = undefined;
		if (ep.reason === "no_input" && deps.settings().enabled)
			ep.resumeUntil = deps.now() + INPUT_WAIT_MAX_MS;
		if (
			ep.reason === "no_link" &&
			deps.settings().enabled &&
			linkWaitMs() > 0 &&
			!ep.firstStart
		) {
			ep.bound = true;
			ep.linkWaitUntil ??= deps.now() + linkWaitMs();
			// Without a record of where the stream went, no link resumes it.
			if (ep.destination !== undefined && deps.now() < ep.linkWaitUntil)
				ep.resumeUntil = ep.linkWaitUntil;
		}
		if (ep.resumeUntil !== undefined) {
			ep.cancelResume = deps.schedule(
				() => endResume(ep, "waited long enough"),
				Math.max(0, ep.resumeUntil - deps.now()),
			);
			if (ep.reason === "no_link")
				ep.removeLinkListener = deps.onLinkChange(() => onLink(ep));
		}
		// Nothing retries now, a reboot included; for a missing input, only the
		// publisher coming back (`inputReturned`), and for a missing link, only
		// a link coming back, while `resumes` says so.
		deps.disarmRestoration();
		// Read after the disarm: the restart's check may look at that marker.
		deps.log("window ran out", {
			attempts: ep.attempts,
			reason: ep.reason,
			...(input !== undefined ? { input } : {}),
			resumes: resumes(ep),
		});
		ep.resumeTold = resumes(ep);
		deps.announceExpired(ep.reason, ep.token, input, ep.resumeTold, {
			firstStart: ep.firstStart,
			atBoot: ep.atBoot,
			toldBefore: ep.endTold,
		});
		ep.endTold = true;
		// The end state first, then the restarting flag: the session stays held.
		publish();
		endRestart(ep);
	};

	/** The wait for the publisher or a link is over: the end state promises nothing now. */
	const endResume = (ep: Episode, why: string) => {
		if (episode !== ep || ep.phase !== "expired") return;
		if (ep.resumeUntil === undefined) return;
		ep.resumeUntil = undefined;
		ep.cancelResume?.();
		ep.cancelResume = undefined;
		ep.removeLinkListener?.();
		ep.removeLinkListener = undefined;
		ep.resumeTold = false;
		deps.log(
			ep.reason === "no_link"
				? "no longer waiting for a link"
				: "no longer waiting for the input",
			{ why },
		);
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
		// streamer's own, so the checks of the window it had no longer apply. An
		// attempt of a launch Keep trying replaced does not go out any more.
		const { start, launchCurrent, bound } = ep;
		let refused = false;
		const launchWanted = () => {
			refused = ep.start !== start || !mayLaunch(ep);
			return !refused;
		};
		void start(
			() => episode === ep && ep.phase === "reconnecting" && launchWanted(),
			launchCurrent === undefined && !bound ? undefined : launchWanted,
			bound ? launchWanted : undefined,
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
				const takenOver =
					ep.start !== start || ep.launchCurrent !== launchCurrent;
				if (
					CANCELLED_RESULTS.has(result) &&
					refused &&
					(ep.bound || bound || takenOver) &&
					ep.phase === "reconnecting"
				) {
					// Nobody ended the stream: a save ended what a link resumed, and
					// the end state offers Keep trying. When that was pressed already,
					// or the old destination saved back, the window tries again.
					deps.log("attempt refused by the launch check", {
						attempt: ep.attempts,
						takenOver,
					});
					if (!mayLaunch(ep) || ep.closing || overdue(ep)) expire(ep);
					else arm(ep);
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
				if (
					automaticOff(ep) ||
					(ep.bound && !mayLaunch(ep)) ||
					(local === true && !ep.manual)
				) {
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
		// Like every attempt on an edge, not within the spacing of the last one.
		const wait = ep.lastAttemptEndedAt + EDGE_SPACING_MS - deps.now();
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
		if (ep.bound && !mayLaunch(ep)) {
			if (!ep.inFlight) expire(ep);
			return false;
		}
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
		const fresh = ep
			.linkSources()
			.some((source) => !ep.lastSources.has(source));
		if (!fresh) return false;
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

	/**
	 * Reopens an ended window as a new automatic one, trying at once: for the
	 * publisher's return after a `no_input` end, or a link's after `no_link`.
	 */
	const reopen = (ep: Episode, what: string) => {
		deps.clearExpired();
		if (ep.start !== deps.start) rearm(ep);
		ep.failures = 0;
		ep.lastSources = new Set();
		ep.nextAt = deps.now();
		ep.input = undefined;
		ep.manual = false;
		ep.token = deps.token();
		deps.log(`${what} returned, window reopened`, {});
		run(ep, { immediately: true });
	};

	/** A link edge after a `no_link` end, while the wait for a link holds. */
	const onLinkReturn = (ep: Episode) => {
		if (episode !== ep || ep.phase !== "expired" || ep.reason !== "no_link")
			return;
		if (ep.linkSources().length === 0 || deps.isStreaming()) return;
		if (!resumes(ep)) {
			deps.log("link returned, not reconnecting", { reason: ep.reason });
			endResume(ep, "not resuming");
			return;
		}
		reopen(ep, "link");
	};

	const onLink = (ep: Episode) => {
		if (ep.phase === "reconnecting") onEdge(ep);
		else onLinkReturn(ep);
	};

	/** A returning publisher: an attempt without waiting for a new link. */
	const onInputEdge = (ep: Episode): InputReturnResult => {
		if (ep.inFlight) {
			ep.inputPending = true;
			return "pending";
		}
		if (!mayAttempt(ep)) return "ignored";
		const spaced = ep.lastAttemptEndedAt + EDGE_SPACING_MS;
		if (deps.now() < spaced) {
			// The backoff and the probe give way; the spacing does not.
			ep.inputPending = true;
			ep.nextAt = Math.min(ep.nextAt, spaced);
			ep.cancelTimer?.();
			ep.cancelTimer = deps.schedule(
				() => onTimer(ep),
				Math.max(0, spaced - deps.now()),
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
		// A returned publisher waits for the spacing only, not for the probe.
		if (returned(ep) || deps.now() >= nextDue(ep)) attempt(ep);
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
		{ immediately = false, afterStartWithoutInput = false } = {},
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
		if (afterStartWithoutInput) {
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
		ep.removeLinkListener ??= deps.onLinkChange(() => onLink(ep));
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

	/** What a window launches: restoration's snapshot, or the saved settings. */
	const launchOf = (restoration?: RestorationEpisode) =>
		restoration === undefined
			? {
					start: deps.start,
					linkSources: deps.linkSources,
					rearm: deps.rearmRestoration,
					networkInput: deps.networkInput ?? (() => undefined),
					launchDestination: deps.savedDestination ?? (() => undefined),
				}
			: {
					start: restoration.start,
					linkSources: restoration.linkSources,
					rearm: restoration.rearm,
					networkInput:
						restoration.networkInput ?? deps.networkInput ?? (() => undefined),
					launchDestination: restoration.destination ?? (() => undefined),
				};

	/**
	 * A Start or Keep trying takes the window over: what it launches is the
	 * streamer's choice, so the checks for the stream that ran end, and a later
	 * wait for a link gets a full bound and belongs to what is saved now.
	 */
	const takeOver = (ep: Episode) => {
		ep.launchCurrent = undefined;
		ep.destination = deps.savedDestination?.();
		ep.bound = false;
		ep.linkWaitUntil = undefined;
		ep.endTold = false;
	};

	const open = (restoration?: RestorationEpisode): Episode => {
		const launch = launchOf(restoration);
		const ep: Episode = {
			...launch,
			token: deps.token(),
			phase: "reconnecting",
			manual: false,
			firstStart: false,
			atBoot: false,
			endTold: false,
			launchCurrent: undefined,
			spendRestoration: deps.holdRestoration(),
			reason: "no_link",
			input: undefined,
			resumeUntil: undefined,
			linkWaitUntil: undefined,
			destination: deps.streamedDestination?.(),
			bound: false,
			resumeTold: false,
			cancelResume: undefined,
			deadline: deps.now(),
			closing: false,
			probeMs: NO_LINK_PROBE_MS,
			attempts: 0,
			failures: 0,
			inFlight: false,
			edgePending: false,
			inputPending: false,
			lastChanceUsed: false,
			lastSources: new Set(launch.linkSources()),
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
		/**
		 * A connection restart stopped the stream and its Start did not start it
		 * again. After every link was lost, or for a returning publisher on the
		 * network input, with the window on, it opens; for any
		 * other failure, or with it off, the end state (the notice with "Keep
		 * trying") stands at once and nothing retries.
		 */
		afterRestartStartFailed(failure: RestartFailure): void {
			if (episode !== undefined || deps.isStreaming()) return;
			const ep = open();
			ep.launchCurrent = failure.launchCurrent;
			const noLink = deps.linkSources().length === 0;
			const input =
				failure.inputReturned === true || failure.inputLost === true;
			if (!deps.settings().enabled || !(failure.totalLoss || noLink || input)) {
				deps.log("not reconnecting on its own", {
					enabled: deps.settings().enabled,
					totalLoss: failure.totalLoss,
					noLink,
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
				// The Start just pressed is the stream wanted now. A window that
				// retried restoration's launch (the stream that ran before, with
				// its receiver) retries this Start's from here on, and never the
				// older one again.
				const replaced = current.start !== deps.start;
				Object.assign(current, launchOf());
				takeOver(current);
				current.lastSources = new Set(current.linkSources());
				current.inputPending = false;
				current.edgePending = false;
				const expired = current.phase === "expired";
				if (expired) deps.clearExpired();
				if (expired) current.firstStart = true;
				// A window still reconnecting a stream that ran stays that
				// stream's, also when the box's own Start joins it: its page says
				// "Reconnecting", and so does its ending.
				current.atBoot = by === "boot" && current.firstStart;
				if (expired) {
					current.failures = 0;
					current.lastSources = new Set(current.linkSources());
					current.input = undefined;
					current.token = deps.token();
				}
				deps.log("window takes a Start without input", {
					expired,
					...(replaced ? { replacedLaunch: true } : {}),
				});
				run(current, { afterStartWithoutInput: true });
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
			run(ep, { afterStartWithoutInput: true });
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
			// With the wait for a link set, a restored snapshot gives way to the
			// saved settings. Without it, this asks for the same snapshot again.
			if (ep.start !== deps.start && linkWaitMs() > 0) {
				Object.assign(ep, launchOf());
				ep.inputPending = false;
				ep.edgePending = false;
			}
			takeOver(ep);
			if (expired) {
				deps.clearExpired();
				if (ep.start !== deps.start) rearm(ep);
				ep.failures = 0;
				ep.lastSources = new Set();
				ep.nextAt = deps.now();
			}
			ep.manual = true;
			// A person asked for this window: it is no longer the box's own.
			ep.atBoot = false;
			ep.token = deps.token();
			deps.log("keep trying", { expired });
			run(ep, { immediately: expired });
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
			if (ep.reason === "no_link" && resumes(ep)) {
				// It waits for a link, not for the camera.
				deps.log("input returned, waiting for a link", {});
				return "ignored";
			}
			if (!resumes(ep)) {
				deps.log("input returned, not reconnecting", { reason: ep.reason });
				// The switch went off, or the wait ran out, since the end state said
				// it would resume: correct what it says.
				endResume(ep, "not resuming");
				return "ignored";
			}
			reopen(ep, "input");
			return "reopened";
		},

		/**
		 * The network input an open window retries on or waits for: while it
		 * reconnects, and after a `no_input` end that still resumes.
		 */
		networkInput(): NetworkInputKind | undefined {
			const ep = episode;
			if (ep === undefined) return undefined;
			if (ep.phase === "expired" && (!resumes(ep) || ep.reason !== "no_input"))
				return undefined;
			return ep.networkInput();
		},

		/** A successful save updates the next launch of a saved-settings window. */
		savedLaunchChanged(): void {
			const ep = episode;
			if (ep === undefined) return;
			if (ep.phase === "reconnecting") {
				refreshSavedRestoration(ep);
				if (ep.bound && !mayLaunch(ep) && !ep.inFlight) expire(ep);
				return;
			}
			// A wait, for a link or the camera, holds for what the restart's check
			// allows and, in a bound episode, for one destination: say at the save
			// whether it still does, either way. Switches are `settingsChanged`'s.
			if (ep.resumeUntil === undefined || !deps.settings().enabled) return;
			if (ep.reason === "no_link" && linkWaitMs() === 0) return;
			if (resumes(ep) === ep.resumeTold) return;
			ep.resumeTold = !ep.resumeTold;
			deps.log("the saved settings changed the resume", {
				resumes: ep.resumeTold,
			});
			deps.announceExpired(ep.reason, ep.token, ep.input, ep.resumeTold, {
				firstStart: ep.firstStart,
				atBoot: ep.atBoot,
				toldBefore: true,
			});
			publish();
		},

		/**
		 * The settings were saved. An end state that said the stream starts
		 * again with the camera or a link no longer holds once the automatic
		 * window, or the wait for a link, is switched off: say so now, not when
		 * the camera or the link returns.
		 */
		settingsChanged(): void {
			const ep = episode;
			if (ep === undefined || ep.phase !== "expired") return;
			if (ep.resumeUntil === undefined) return;
			if (!deps.settings().enabled)
				endResume(ep, "automatic reconnect switched off");
			else if (ep.reason === "no_link" && linkWaitMs() === 0)
				endResume(ep, "link wait switched off");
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
				episode.removeStopListener();
			}
			episode = undefined;
		},
	};
}

export type StreamReconnect = ReturnType<typeof createStreamReconnect>;

/** Reads the box's settings, with the defaults for a config without them. */
export function reconnectSettings(config: {
	readonly auto_reconnect?: boolean | undefined;
	readonly auto_reconnect_max_s?: number | undefined;
	readonly auto_reconnect_link_wait_s?: number | undefined;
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
		linkWaitMs: linkWaitSeconds(config.auto_reconnect_link_wait_s) * 1000,
	};
}

/** The wait for a link in seconds: 0 when absent, not positive or not a number. */
function linkWaitSeconds(seconds: number | undefined): number {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0)
		return 0;
	return Math.min(
		LINK_WAIT_MAX_S,
		Math.max(LINK_WAIT_MIN_S, Math.round(seconds)),
	);
}
