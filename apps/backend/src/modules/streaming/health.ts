import type { CaptureStatus } from "@ceraui/cerastream";
import {
	isNetworkSourceSelected,
	type StreamHealthOutput,
	type StreamHealthReason,
} from "@ceraui/rpc/schemas";
import { getMockHealth, shouldUseMocks } from "../../mocks/mock-service.ts";
import { broadcast } from "../../rpc/events.ts";
import { getConfig } from "../config.ts";
import { getActiveEncodeStatus } from "./active-encode-status.ts";
import {
	type ActiveEncodeLiveness,
	getActiveEncodeFrameStartup,
	getActiveEncodeLiveness,
} from "./active-passthrough.ts";
import {
	noticeNetworkCameraAway,
	reportAllLinksDown,
} from "./lifecycle-indicators.ts";
import { buildLinkTelemetry } from "./link-telemetry.ts";
import { genSrtlaIpList } from "./srtla.ts";
import { getIsStreaming } from "./streaming.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

/**
 * Real device-health signals. `isStreaming` gates the IDLE posture: while a
 * stream is NOT requested, process/frame/SRT liveness is UNKNOWN (`null`), never
 * a "dead" claim. `reconnecting` is TRI-STATE (`true|false|null`) — `null` is the
 * honest value from the current stats-file source, which carries no reconnect
 * flag. `framesAdvancing` is derived from the engine's real frame counter (never
 * equated with process liveness).
 */
export interface LivenessSources {
	captureState?: CaptureStatus["state"];
	/** The stream reads a network input, so standby means no camera was lost. */
	networkInput?: true;
	isStreaming: boolean;
	processAlive: boolean | null;
	framesAdvancing: boolean | null;
	frameCount: number | null;
	reconnecting: boolean | null;
	reconnectCount: number;
	/** The links of the bond, and the modems the stream lost (`lost-links.ts`). */
	linkCount: number;
	activeLinks: number;
	/** Modems in `linkCount` that have no row of the sender any more. */
	lostLinks?: number;
	bondActivityUnknown?: true;
	/**
	 * A network camera input is running, and the engine has named no incoming
	 * video for it: the feed arrives as audio alone.
	 */
	videoMissing?: true;
	/** The gateway's log says the camera of a network input stopped sending. */
	cameraAway?: true;
	/**
	 * The engine says its output is backed up (store and forward active): the
	 * relay server or receiver is not taking what the box sends.
	 */
	egressBlocked?: true;
}

export const HEALTH_EVENT_TYPE = "health";

/**
 * The `active_encode` liveness telemetry is stale past this window ⇒ the stream
 * is treated as not advancing (degraded). Sized above the engine's 2 s status
 * heartbeat cadence so a single dropped heartbeat does not flap the verdict.
 */
export const FRAMES_FRESHNESS_MS = 5000;

/** Allow two 2 s engine status intervals plus 1 s for startup and delivery. */
const FRAME_START_SETTLE_MS = 5_000;

/**
 * How long a network camera input may run before the engine has to have named
 * its incoming video. The engine names it about a second after the first
 * status of a feed that carries video; a feed that arrives as audio alone
 * never gets one.
 */
export const INCOMING_VIDEO_GRACE_MS = 8000;

let nowFn: () => number = Date.now;
/** Frame startup and `buffering_at` use the monotonic clock. */
let monotonicFn: () => number = () => performance.now();

/** Test seam: pin the freshness clock (null restores Date.now). */
export function setHealthClockForTest(fn: (() => number) | null): void {
	nowFn = fn ?? Date.now;
}

/** Test seam: pin the monotonic clock. */
export function setHealthMonotonicClockForTest(
	fn: (() => number) | null,
): void {
	monotonicFn = fn ?? (() => performance.now());
}

/**
 * Resolve `frames.advancing` from the real engine signals. Stale telemetry ⇒ not
 * advancing; otherwise the frame counter must have increased across two
 * consecutive reads AND the pipeline be PLAYING. On the first read (only one
 * counter seen) the pipeline-PLAYING state stands in — a real signal, never a
 * hardcoded assumption.
 */
export function deriveFramesAdvancing(
	fresh: boolean,
	advancingByCounter: boolean | undefined,
	pipelinePlaying: boolean | undefined,
): boolean {
	if (!fresh) return false;
	const playing = pipelinePlaying === true;
	if (advancingByCounter === undefined) return playing;
	return advancingByCounter && playing;
}

/**
 * Whether the network camera input on air has sound but no video. The engine's
 * frame counter counts what leaves the box, so it keeps rising on audio alone
 * and cannot answer this. The answer is that the engine has had a network leg
 * on air and named no incoming video codec for longer than the grace. Which
 * leg is on air is the engine's word, not the saved source. An engine too old
 * to send the frame counter or its legs is not judged.
 */
export function deriveVideoMissing(
	live: Pick<ActiveEncodeLiveness, "incomingVideoAbsentSinceMs"> | undefined,
	now: number,
): boolean {
	const absentSince = live?.incomingVideoAbsentSinceMs;
	if (absentSince === undefined) return false;
	return now - absentSince >= INCOMING_VIDEO_GRACE_MS;
}

/**
 * State machine:
 *   idle     — no stream requested (device up, liveness unknown — NOT "dead")
 *   dead     — streaming but the process is not alive
 *   degraded — alive BUT (frames not advancing OR fewer active links than expected)
 *   unknown  - alive, no confirmed fault, and frame or bond activity unknown
 *   healthy  — alive AND frames advancing AND every bonded link active
 *
 * `reconnecting` is display-only tri-state; it never drives the state (the live
 * value is always `null`, so it could not honestly gate degraded today).
 */
function deriveReason(s: LivenessSources): StreamHealthReason | undefined {
	if (!s.isStreaming) return undefined;
	if (s.processAlive !== true) {
		return { component: "process", detail: "Streaming process not running" };
	}
	if (s.captureState === "standby") {
		return {
			component: "capture",
			detail: s.networkInput
				? "Network video stopped, stream on standby"
				: "All cameras lost — stream on standby",
		};
	}
	if (s.cameraAway) {
		return {
			component: "camera",
			detail: "The camera stopped sending to the network input",
		};
	}
	if (s.videoMissing) {
		return {
			component: "frames",
			detail: "The camera feed has sound but no video",
		};
	}
	if (s.framesAdvancing === false) {
		// The frame counter also stops when nothing leaves the box: the engine
		// spools its output while the far end takes nothing, and the encoder
		// stalls behind it. Then the source is fine, and the cause is the path
		// to the receiver: say that, not "no video".
		if (s.egressBlocked) {
			return {
				component: "receiver",
				detail: "Nothing is reaching the relay server or receiver",
			};
		}
		return { component: "frames", detail: "No frames advancing" };
	}
	if (s.bondActivityUnknown) {
		return undefined;
	}
	if (s.linkCount === 0) {
		return { component: "links", detail: "No bonded links configured" };
	}
	if (s.activeLinks === 0) {
		return {
			component: "links",
			detail: `All ${s.linkCount} link${s.linkCount === 1 ? "" : "s"} down \u2014 no data can be sent`,
		};
	}
	if (s.activeLinks < s.linkCount) {
		const down = s.linkCount - s.activeLinks;
		return {
			component: "links",
			detail: `${down} of ${s.linkCount} link${s.linkCount === 1 ? "" : "s"} down`,
		};
	}
	return undefined;
}

export function deriveStreamHealth(s: LivenessSources): StreamHealthOutput {
	const idle = !s.isStreaming;
	let state: StreamHealthOutput["state"];
	if (idle) {
		state = "idle";
	} else if (s.processAlive !== true) {
		state = "dead";
	} else if (
		s.captureState === "standby" ||
		s.cameraAway === true ||
		s.videoMissing === true ||
		s.framesAdvancing === false ||
		(!s.bondActivityUnknown &&
			(s.linkCount === 0 || s.activeLinks < s.linkCount))
	) {
		state = "degraded";
	} else if (s.bondActivityUnknown || s.framesAdvancing === null) {
		state = "unknown";
	} else {
		state = "healthy";
	}

	const reason =
		state === "degraded" || state === "dead" ? deriveReason(s) : undefined;

	return {
		state,
		...(reason ? { reason } : {}),
		process: { alive: idle ? null : s.processAlive },
		frames: {
			advancing: idle ? null : s.framesAdvancing,
			count: idle ? null : s.frameCount,
		},
		srt: {
			reconnecting: idle ? null : s.reconnecting,
			reconnectCount: s.reconnectCount,
		},
		bond: {
			linkCount: s.linkCount,
			activeLinks: s.activeLinks,
			...(s.lostLinks ? { lostLinks: s.lostLinks } : {}),
			...(s.bondActivityUnknown ? { activity_unknown: true } : {}),
		},
	};
}

let sourcesOverride: (() => LivenessSources) | null = null;

export function setLivenessSourcesForTest(
	fn: (() => LivenessSources) | null,
): void {
	sourcesOverride = fn;
}

// getMockHealth() derives liveness from the mock streaming/srtla engine state,
// so this rollup reflects the mock engine; the mock's `processAlive` tracks the
// streaming-active flag, so it is the mock's `isStreaming` (idle ⇒ idle posture).
// Manual override stays available for edge-case tests via setMockHealth().
function collectMockLiveness(): LivenessSources {
	const h = getMockHealth();
	return {
		isStreaming: h.processAlive,
		processAlive: h.processAlive,
		framesAdvancing: h.framesAdvancing,
		frameCount: h.frameCount,
		reconnecting: h.reconnecting,
		reconnectCount: h.reconnectCount,
		linkCount: h.linkCount,
		activeLinks: h.activeLinks,
	};
}

// Set when a supervised streaming process exits unexpectedly. Per ADR-0005,
// streamloop observes the exit and marks the stream dead — it never respawns
// (systemd is the sole restart authority). Cleared when a new stream starts.
let processExited = false;

export function reportStreamProcessExit(): void {
	processExited = true;
}

export function clearStreamProcessExit(): void {
	processExited = false;
}

// Said by the network-input watch (network-input-recovery.ts), which takes it
// back when the stream ends or its camera is read again.
let networkCameraAway = false;

/** The camera of the running network-input stream went away, or is back. */
export function reportNetworkCameraAway(away: boolean): void {
	networkCameraAway = away;
	noticeNetworkCameraAway(away);
	broadcastHealthIfChanged();
}

// A roster (even one with fresh rates) doesn't establish connectivity. A
// file-only or stale source can supply a count but not the sender's verdict.
function deriveBond(
	isStreaming: boolean,
): Pick<
	LivenessSources,
	"linkCount" | "activeLinks" | "lostLinks" | "bondActivityUnknown"
> {
	if (!isStreaming) return { linkCount: 0, activeLinks: 0 };
	const telemetry = buildLinkTelemetry();
	const lostLinks = telemetry?.lost_links?.length ?? 0;
	return {
		linkCount: (telemetry?.links.length ?? genSrtlaIpList().length) + lostLinks,
		activeLinks: telemetry?.active_links ?? 0,
		lostLinks,
		...(telemetry?.active_links === undefined
			? { bondActivityUnknown: true }
			: {}),
	};
}

/**
 * The engine's frame verdict for a running stream. Keep the process fallback
 * for schemas that predate the counter and streams with no tracked Start or
 * telemetry. For a tracked counter-capable Start, wait for positive output or
 * the startup deadline.
 */
function realFrames(processAlive: boolean): {
	framesAdvancing: boolean | null;
	frameCount: number | null;
} {
	const live = getActiveEncodeLiveness();
	const startup = getActiveEncodeFrameStartup();
	if (startup?.legacy)
		return { framesAdvancing: processAlive, frameCount: null };
	if (startup !== undefined && !startup.hasOutput) {
		return {
			framesAdvancing:
				processAlive &&
				monotonicFn() - startup.startedAt < FRAME_START_SETTLE_MS
					? null
					: false,
			frameCount: live?.framesEmitted ?? null,
		};
	}
	if (live === undefined)
		return {
			framesAdvancing: startup === undefined && processAlive,
			frameCount: null,
		};
	const now = nowFn();
	const fresh = now - live.lastStatusAtMs <= FRAMES_FRESHNESS_MS;
	const advancing = deriveFramesAdvancing(
		fresh,
		live.framesAdvancing,
		live.pipelinePlaying,
	);
	// The launch reply and the first status can report the same first buffer.
	// Until the counter passes it, "not advancing" is not yet an outage, for one
	// freshness window from the session's first status.
	const warmingUp =
		!live.produced && now - live.firstStatusAtMs < FRAMES_FRESHNESS_MS;
	return {
		framesAdvancing: advancing || !warmingUp ? advancing : null,
		frameCount: live.framesEmitted ?? null,
	};
}

/**
 * The health rollup's frame verdict alone, without the bond telemetry the full
 * rollup builds: `null` while output is pending at Start, while idle, or on a
 * mocked device.
 */
export function framesAdvancingNow(): boolean | null {
	if (sourcesOverride) return sourcesOverride().framesAdvancing;
	if (shouldUseMocks() || !getIsStreaming()) return null;
	return realFrames(!processExited).framesAdvancing;
}

// Device path: truthful telemetry — process liveness from the supervised stream
// process, frame advancement from the engine's real `active_encode.frames_emitted`
// counter (raw event bridge), bond activity from the sender's control stats. NO synthetic values:
// SRT reconnect is `null` (the stats-file source carries no reconnect flag), and
// idle reports the IDLE posture (process/frames/SRT unknown), never "dead".
function collectRealLiveness(): LivenessSources {
	const isStreaming = getIsStreaming();
	const bond = deriveBond(isStreaming);

	if (!isStreaming) {
		return {
			isStreaming: false,
			processAlive: null,
			framesAdvancing: null,
			frameCount: null,
			reconnecting: null,
			reconnectCount: 0,
			...bond,
		};
	}

	const processAlive = !processExited;
	const frames = realFrames(processAlive);

	const captureState = getActiveEncodeStatus()?.capture?.state;
	// Asked only while the counter rises. When it does not, nothing is arriving
	// at all, and that has its own reason below.
	const videoMissing =
		frames.framesAdvancing === true &&
		deriveVideoMissing(getActiveEncodeLiveness(), nowFn());
	return {
		isStreaming: true,
		...(captureState !== undefined ? { captureState } : {}),
		...(isNetworkSourceSelected(getConfig()) ? { networkInput: true } : {}),
		...(networkCameraAway ? { cameraAway: true as const } : {}),
		...(videoMissing ? { videoMissing: true as const } : {}),
		...(engineEgressBlocked() ? { egressBlocked: true } : {}),
		processAlive,
		// No video is no frames, whatever the egress counter does.
		framesAdvancing:
			videoMissing || networkCameraAway ? false : frames.framesAdvancing,
		frameCount: frames.frameCount,
		reconnecting: null,
		reconnectCount: 0,
		...bond,
	};
}

/**
 * The engine's store-and-forward report for this session says its output is
 * backed up, and the report is current: dated within the same freshness
 * window as the frame counter, so an old backlog cannot explain a new stall.
 */
function engineEgressBlocked(): boolean {
	const telemetry = getStreamingBackend().getTelemetry?.();
	const buffering = telemetry?.buffering;
	const at = telemetry?.buffering_at;
	const age = typeof at === "number" ? monotonicFn() - at : Number.NaN;
	return (
		typeof buffering === "object" &&
		buffering !== null &&
		(buffering as { readonly active?: unknown }).active === true &&
		age >= 0 &&
		age <= FRAMES_FRESHNESS_MS
	);
}

export function collectLivenessSources(): LivenessSources {
	if (sourcesOverride) return sourcesOverride();
	if (shouldUseMocks()) return collectMockLiveness();
	return collectRealLiveness();
}

export function getStreamHealth(): StreamHealthOutput {
	return deriveStreamHealth(collectLivenessSources());
}

let lastBroadcastVerdict: string | null = null;

export function resetHealthBroadcastState(): void {
	lastBroadcastVerdict = null;
}

/**
 * Publish verdict and bond detail changes, not every increment of a frame counter.
 */
export function broadcastHealthIfChanged(): StreamHealthOutput {
	const sources = collectLivenessSources();
	const health = deriveStreamHealth(sources);
	const verdict = JSON.stringify([
		health.state,
		health.reason,
		health.frames.advancing,
		health.bond,
	]);
	if (verdict !== lastBroadcastVerdict) {
		lastBroadcastVerdict = verdict;
		broadcast(HEALTH_EVENT_TYPE, health);
	}
	// Lifecycle indicator: all bonded links down mid-stream (0 active of N>0) is a
	// distinct notification from the health "degraded" state; evaluated every tick
	// so a link recovering clears it with a transient "links recovered" toast.
	reportAllLinksDown({
		isStreaming: sources.isStreaming,
		linkCount: sources.linkCount,
		activeLinks: sources.bondActivityUnknown ? null : sources.activeLinks,
	});
	return health;
}
