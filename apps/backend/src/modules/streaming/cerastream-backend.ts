/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project


    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { srtEncryptionUnavailable } from "@ceraui/rpc/schemas";

// CerastreamBackend: the StreamingBackend implementation for the Rust `cerastream`
// engine — the only engine CeraUI drives. Every operation is a structured
// JSON-RPC call over cerastream's control socket (`@ceraui/cerastream`):
//
//   * config  -> the unified config is serialized via the binding's canonical
//                serializer + pushed over IPC (`start` / `reload-config`).
//   * errors  -> the engine emits STRUCTURED Tier-2 error events; they are mapped
//                onto Task-7's code table by `cerastream-error-mapping.ts` (no
//                stderr regex lives on this path).
//   * telemetry/device events -> bridged into the existing `status` broadcast.
//
// cerastream is a systemd-owned service (ADR-0005): CeraUI CONNECTS to it, it
// never spawns it, so `start`/`stop` drive the pipeline over IPC rather than an OS
// process. Every effectful collaborator is injected (`CerastreamBackendDeps`) so
// the contract suite drives a real backend against an in-memory fake client.
//
// THE SESSION-SCOPED CONTROL CONNECTION *IS* THE SESSION.
//
// The session uses `@ceraui/cerastream` with `autoReconnect: false`.
// A subscription's `onDisconnect` reports socket loss, but does not restore
// the session handle. Recovery requires a fresh `connect()` and subscription.
//
// That is the OPPOSITE of the rule the raw `active_encode` bridge follows
// (`active-passthrough.ts`): there the socket is a READER, so losing it says
// nothing about the session and its caches must age out instead of being wiped.
// Here the socket is the only handle CeraUI has on the engine-side pipeline.
// Losing it retires local ownership, not the remote stream: transport loss alone
// proves neither process death nor engine Idle. Confirmed live during Wave H:
// cerastream restarted mid-session, three
// `switchInput` calls rejected with `control connection is not open`, and nothing
// ever noticed — `is_streaming` stayed true, `reconcileRuntimeState()` kept
// re-affirming "streaming" from stale telemetry (it trusts `this.client !==
// undefined` as proof of a live session), and every later action failed until the
// whole backend process was restarted.
//
// `noteConnectionLoss()` is the one seam that acts on it: it drops the dead
// client + subscription + telemetry and hands off to `onSessionConnectionLost`,
// whose production wiring raises the existing `engine-crashed` indicator and
// retires local session resources. Only fresh runtime evidence can settle state.
// It is proven ONLY by a `CerastreamConnectionError` from the CURRENT session's
// client (never a guess, never an engine RPC error, never a timeout).

import { existsSync } from "node:fs";
import {
	type AudioInputConfig,
	type CancelStart,
	CERASTREAM_BIN,
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamRpcError,
	CerastreamTimeoutError,
	CHANGE_RECEIPT_FEATURE,
	type ChangeConfigParams,
	type ChangeConfigResult,
	type ChangeReceiptKey,
	type ConnectOptions,
	changeConfigResultSchema,
	connect,
	DEFAULT_CONFIG_PATH,
	DEFAULT_MAX_BITRATE,
	DEFAULT_MIN_BITRATE,
	DEFAULT_SRT_LATENCY,
	type EventParams,
	type GetCapabilitiesResult,
	LIFECYCLE_AUTHORITY_FEATURE,
	type ListDevicesParams,
	type ListDevicesResult,
	type ListSwitchTargetsResult,
	listSwitchTargetsResultSchema,
	type PartialCerastreamConfig,
	type ReloadConfigParams,
	type RuntimeErrorEvent,
	SCHEMA_VERSION,
	type SetAudioMixParams,
	type SetAudioMixResult,
	STATUS_SNAPSHOT_FEATURE,
	type StartParams,
	type Subscription,
	type SwitchAudioParams,
	type SwitchAudioResult,
	type SwitchInputParams,
	type SwitchInputResult,
	startParamsSchema,
	startResultSchema,
	switchAudioParamsSchema,
	switchAudioResultSchema,
	writeCerastreamConfig,
} from "@ceraui/cerastream";
import type {
	ActiveEncode,
	BufferingStatus,
	PreviewEncoderRealized,
	ReloadAudioDelayError,
} from "@ceraui/rpc/schemas";
import {
	activeEncodeSchema,
	RELOAD_AUDIO_DELAY_ERRORS,
	toEngineResolution,
} from "@ceraui/rpc/schemas";
import type { z } from "zod";
import {
	DEVICE_DEFAULT_BALANCER,
	type RuntimeConfig,
} from "../../helpers/config-schemas.ts";
import { logger as defaultLogger } from "../../helpers/logger.ts";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../../helpers/timing-constants.ts";
import { getConfig, saveConfig } from "../config.ts";
import { setup } from "../setup.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../ui/notifications.ts";
import { beginActiveEncodeLiveness } from "./active-passthrough.ts";
import {
	amendLaunchedAudio,
	defaultArmedStreamMarkerDeps,
	followLiveAudio,
	launchedStreamToken,
	noteLaunchedEngineAttempt,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { NO_AUDIO_ID, resolveAudioMode } from "./audio.ts";
import {
	audioInputEngineId,
	effectiveAudioInputs,
	launchAudioPlan,
} from "./audio-inputs.ts";
import {
	type AuthorityIo,
	authorityLost,
	type BoundFlight,
	type BoundStream,
	newBoundStream,
	noteBoundStreamOwner,
	quarantineTarget,
	type StopFacts,
	StopPeerReplaced,
	type StopRequest,
	StreamReplacedDuringStop,
	StreamStopUnconfirmed,
	settleBound,
	speaksAuthority,
} from "./authority-stop.ts";
import { cameraFeedReadPipeline } from "./camera-feed-read.ts";
import {
	beginCapabilitiesEpoch,
	getCurrentCapabilities,
	getLastCapabilities,
	invalidateCapabilities,
	readSessionCapabilities,
	refreshCapabilitiesFromClient,
} from "./capabilities.ts";
import {
	clearSelectedCaptureDegraded,
	noteSelectedCaptureDegraded,
} from "./capture-degraded.ts";
import type { ResolvedCerastreamError } from "./cerastream-error-mapping.ts";
import { resolveCerastreamError } from "./cerastream-error-mapping.ts";
import {
	cancelScopedStart,
	negotiateStart,
	scopedStartRefused,
	startCancelledByEngine,
	startRefusedBeforeAdmission,
} from "./cerastream-start-attempt.ts";
import { SRTLA_LISTEN_PORT } from "./constants.ts";
import { deviceRegistry } from "./devices.ts";
import { isEmbeddedAudioPipeline } from "./embedded-audio.ts";
import {
	bitratePreferenceToken,
	noteBitratePreferenceWrite,
	validateBitrate,
} from "./encoder.ts";
import {
	closeEngineControl,
	isEngineControlLoss,
	reportEngineControlLoss,
} from "./engine-control-loss.ts";
import {
	classifyRuntimeState,
	currentRuntimeObservationOwner,
	currentRuntimeObservationSilence,
	currentRuntimeObservationUncertainty,
	reportRuntimeAdoption,
	reportRuntimeQuarantine,
} from "./engine-runtime-observation.ts";
import {
	beginEngineSchemaObservation,
	confirmEngineSchemaSession,
	noteEngineSchemaLoss,
	observeEngineHello,
	recordEngineSchemaSocket,
} from "./engine-schema-skew.ts";
import {
	createLaunchTransaction,
	type LaunchTransaction,
} from "./launch-transaction.ts";
import {
	observeLegacyRetirement,
	retiringAttempt,
} from "./legacy-stop-retirement.ts";
import { reloadAfterPlaybackProof } from "./live-delay-playback.ts";
import { touchOtaStreamMarker } from "./ota-streaming-marker.ts";
import { sourceStartResolution } from "./pipelines.ts";
import { asRawRequestClient } from "./raw-request.ts";
import {
	classifyStartFailure,
	StreamStartCancelled,
	StreamStartFailure,
	typedStartFailure,
} from "./start-failure-taxonomy.ts";
import {
	authorizeStartFeatures,
	carriesGatedStartFields,
	type DroppedStartFeature,
	featuresLeftOutAtAssembly,
} from "./start-feature-authorization.ts";
import {
	clearStartFeatureNotice,
	postStartFeatureNotice,
} from "./start-feature-notice.ts";
import {
	ENGINE_CLOSE_DEADLINE_MS,
	ENGINE_STOP_REQUEST_DEADLINE_MS,
	RECONFIGURE_DEADLINE_MS,
	START_CAPABILITY_PREFLIGHT_DEADLINE_MS,
} from "./start-lifecycle-timing.ts";
import type { StopRequestDeadline } from "./stop-request-deadline.ts";
import {
	assertStreamLaunchOwnership,
	currentStreamLaunchOwner,
	noteStartCancelledByEngine,
	noteStartMayBeWritten,
	noteStartSent,
	registerLaunchRollback,
	type StartRequestEnd,
	stopSettlesCurrentLaunch,
} from "./stream-launch-ownership.ts";
import type {
	BackendErrorListener,
	BitrateParams,
	EngineRuntimeState,
	EngineTelemetry,
	StreamingBackend,
	StreamRunOptions,
} from "./streaming-backend.ts";
import { PROCESS_ERROR_CODES } from "./streamloop/process-error-patterns.ts";

const CERASTREAM_PIPELINE_PATH = "/tmp/cerastream-pipeline.txt";
/** The engine's wire id for the silent leg of a live audio switch. */
const AUDIO_SILENCE_LEG_ID = "silence";
/**
 * How long a no-target Stop that confirms an empty session snapshot may wait
 * for its answer. An idle engine answers at once; a wedged one never does.
 */
export const LEGACY_IDLE_CONFIRM_MS = 2_000;

function engineAdvertises(feature: string): boolean {
	const capabilities = getLastCapabilities();
	return (
		capabilities?.engineUnavailable === false &&
		capabilities.features?.includes(feature) === true
	);
}

/**
 * Engine error codes a healthy session boundary PROVES are history. Membership
 * requires an engine-authored recovery signal that contradicts the error's own
 * claim — not merely that the error looks transient.
 */
const ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION: ReadonlySet<string> = new Set([
	PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR,
]);

/** The status/notification surface the backend bridges engine events onto. */
export interface CerastreamBridge {
	notify(
		name: string,
		type: "success" | "warning" | "error",
		msg: string,
		duration: number,
		isPersistent: boolean,
		isDismissable: boolean,
		authedOnly?: boolean,
		key?: string,
		params?: Record<string, unknown>,
	): void;
	notificationExists(name: string): boolean;
	removeNotification(name: string): void;
	broadcastStatus(): void;
	broadcastBuffering(payload: BufferingStatus): void;
}

/** Minimal logger surface (winston satisfies it; tests pass a silent stub). */
export interface CerastreamLogger {
	debug(message: string, meta?: unknown): void;
	info(message: string, meta?: unknown): void;
	warn(message: string, meta?: unknown): void;
	error(message: string, meta?: unknown): void;
}

/** Injected collaborators; defaults wire the real CeraUI modules. */
export interface CerastreamBackendDeps {
	connect: (options?: ConnectOptions) => Promise<CerastreamClient>;
	/**
	 * Dates the stream's OTA marker right before a Start goes to the engine
	 * that answered on this connection (`touchOtaStreamMarker`).
	 */
	touchStreamMarker: () => void;
	/** Arms frame health at dispatch and hands off to a fresh raw subscription. */
	beginFrameObservation?: (
		schemaVersion: string,
		attemptId: string | undefined,
	) => (owned: boolean) => void;
	connectOptions: ConnectOptions;
	getConfig: () => RuntimeConfig;
	saveConfig: () => void;
	bridge: CerastreamBridge;
	execPath: string;
	configPath: string;
	logger: CerastreamLogger;
	// Interim fallback for the active video input when the persisted
	// `config.selected_video_input` is absent; injected (not read from the
	// registry singleton directly) so the start assembly stays unit-testable.
	getActiveInput: () => string | undefined;
	// Task 13 embedded-audio gate: true when the pipeline routes embedded
	// (muxed) network-ingest audio AND the engine advertises it, so the start
	// assembly omits `audio.device` and the engine routes embedded audio.
	// Injected so the assembly stays unit-testable without global state.
	isEmbeddedAudioActive: (pipelineId: string | undefined) => boolean;
	/**
	 * Network camera inputs: the engine pipeline that reads the operator's
	 * source, and the size a network source is encoded at. Absent means the
	 * source id goes to the engine as it is, with no size of its own.
	 */
	cameraFeed?: {
		readPipeline: <T extends string | undefined>(pipelineId: T) => T | "srt";
		startResolution: (
			pipelineId: string | undefined,
			chosen: string | undefined,
		) => string | undefined;
	};
	scheduleTimeout: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout>;
	cancelTimeout: (timer: ReturnType<typeof setTimeout>) => void;
	// Called at most ONCE per session, when the session's control connection is
	// PROVEN dead (see the module header). `site` names the call that found it.
	onSessionConnectionLost: (site: string) => void;
	// Called once per proven loss of the session's control connection, after
	// `onSessionConnectionLost`, and when a Stop finds the engine gone, so the
	// reconnect loop keeps asking the engine until it answers again. Defaults
	// to re-arming the engine reconnect loop.
	onEngineUnreachable?: (site: string) => void;
	onConfigChangePhase?: (
		event: import("./stream-session-orchestrator.ts").ConfigChangePhaseEvent,
		current?: () => boolean,
	) => void;
	onEngineStatus?: (
		event: Extract<EventParams, { type: "status" }>,
		current: () => boolean,
	) => void;
	// Every capture error of the current session, with the cause the engine
	// names (a loss, a return, a refused renegotiation).
	onCaptureError?: (cause: string | undefined) => void;
}

function defaultBridge(): CerastreamBridge {
	return {
		notify: notificationBroadcast,
		notificationExists: (name) => Boolean(notificationExists(name)),
		removeNotification: (name) => {
			notificationRemove(name);
		},
		broadcastStatus: () => {
			// Lazy import keeps the websocket/streaming graph out of this module's
			// import cycle; the nudge fires long after boot so a dynamic import is fine.
			void (async () => {
				try {
					const [
						{ broadcastMsg },
						{ getIsStreaming },
						{ getActiveEncodeStatus },
						{ getAudioOffActive },
						{ getEngineBitrateStatus },
						{ getPreviewEncoderRealizedStatus },
					] = await Promise.all([
						import("../ui/websocket-server.ts"),
						import("./streaming.ts"),
						import("./active-encode-status.ts"),
						import("./audio-mix-status.ts"),
						import("./engine-bitrate-status.ts"),
						import("./preview-encoder-status.ts"),
					]);
					// Explicit on every nudge, never by omission: the frontend status
					// merge deliberately preserves an omitted field, so a value pushed
					// only while it exists can be raised but never retracted — which
					// left a stopped session's encode on screen under a "Live" badge.
					// `engine_bitrate` rides the same nudge because the adaptive
					// controller's own `bitrate` event is what triggers it, so this is
					// the path by which a throttled rate reaches the operator live.
					// `preview_encoder_realized` rides it for the retraction half of
					// that same reason: its fallback text is the most misleading thing
					// on screen once the session it described is over.
					broadcastMsg("status", {
						is_streaming: getIsStreaming(),
						audio_mix_active:
							cerastreamBackend.getAudioMixInputs() !== undefined,
						audio_off_active: getAudioOffActive(),
						active_encode: getActiveEncodeStatus(),
						engine_bitrate: getEngineBitrateStatus(),
						preview_encoder_realized: getPreviewEncoderRealizedStatus(),
					});
				} catch (err) {
					defaultLogger.debug("cerastream: status broadcast skipped", { err });
				}
			})();
		},
		broadcastBuffering: (payload) => {
			void (async () => {
				try {
					const { broadcastMsg } = await import("../ui/websocket-server.ts");
					broadcastMsg("status", { buffering: payload });
				} catch (err) {
					defaultLogger.debug("cerastream: buffering broadcast skipped", {
						err,
					});
				}
			})();
		},
	};
}

/**
 * Read the additive store-and-forward fields off a cerastream `status` event
 * (cerastream Task 32). Returns `null` when the engine does not advertise
 * buffering (`buffering` absent) — the capability gate the UI honors so an older
 * engine renders no indicator. Numeric counters are read defensively so a partial
 * frame can never throw.
 */
function audioOffFromStatus(launch: string | undefined): boolean | undefined {
	switch (launch) {
		case "none":
			return true;
		case "silence":
		case "single":
		case "mix":
			return false;
		default:
			return undefined;
	}
}

export function extractBufferingStatus(event: unknown): BufferingStatus | null {
	if (event === null || typeof event !== "object") return null;
	const e = event as Record<string, unknown>;
	if (typeof e.buffering !== "boolean") return null;
	const spooled = e.spooled_bytes;
	const headroom = e.data_headroom_bytes;
	return {
		active: e.buffering,
		...(typeof spooled === "number" && Number.isFinite(spooled) && spooled >= 0
			? { spooled_bytes: spooled }
			: {}),
		...(typeof headroom === "number" &&
		Number.isFinite(headroom) &&
		headroom >= 0
			? { data_headroom_bytes: headroom }
			: {}),
		...(typeof e.disk_warning === "boolean"
			? { disk_warning: e.disk_warning }
			: {}),
	};
}

/**
 * Read the additive `active_encode` field off a cerastream `status` event
 * (cerastream Todo 10 `ActiveEncode`) — the RESOLVED runtime encode, not the
 * requested StartParams. Returns `null` when the engine does not report it
 * (`active_encode` absent/partial), so an older engine surfaces no field — the
 * same capability gate `extractBufferingStatus` applies. `codec`/`resolution`/
 * `framerate` are all required for a usable payload; `active_input`/`decoder`/
 * `input_codec` are optional. `input_codec` (cerastream T3) is the incoming
 * network-leg codec (`h264`/`h265`), present only for a network-ingest session on
 * a new-enough engine — defensively copied only when a string so an older engine
 * (field absent) simply omits it. Read defensively so a malformed frame can never
 * throw.
 */
export function extractActiveEncode(event: unknown): ActiveEncode | null {
	if (event === null || typeof event !== "object") return null;
	const ae = (event as Record<string, unknown>).active_encode;
	if (ae === null || typeof ae !== "object") return null;
	const a = ae as Record<string, unknown>;
	const targets = listSwitchTargetsResultSchema.safeParse({
		switch_targets: a.switch_targets,
	});
	const capture = activeEncodeSchema.shape.capture.safeParse(a.capture);
	if (
		typeof a.codec !== "string" ||
		typeof a.resolution !== "string" ||
		typeof a.framerate !== "number" ||
		!Number.isFinite(a.framerate)
	) {
		return null;
	}
	return {
		codec: a.codec,
		...(targets.success ? { switch_targets: targets.data.switch_targets } : {}),
		...(capture.success && capture.data !== undefined
			? { capture: capture.data }
			: {}),
		resolution: a.resolution,
		framerate: a.framerate,
		...(typeof a.active_input === "string"
			? { active_input: a.active_input }
			: {}),
		...(typeof a.decoder === "string" ? { decoder: a.decoder } : {}),
		...(typeof a.input_codec === "string"
			? { input_codec: a.input_codec }
			: {}),
		...(typeof a.route_reason === "string"
			? { route_reason: a.route_reason }
			: {}),
		...(typeof a.passthrough === "boolean"
			? { passthrough: a.passthrough }
			: {}),
	};
}

/**
 * Read the additive `preview_encoder_realized` field off a cerastream `status`
 * event (cerastream 2026.7.6) — what the LIVE session's PREVIEW branch is
 * actually encoding with, a sibling of `active_encode` rather than a part of it.
 * Returns `null` when the engine does not report it, which is the normal case for
 * a session with no preview branch as well as for a pre-2026.7.6 engine — the
 * same capability gate `extractActiveEncode` applies.
 *
 * `realized_element` and `mode` are both required for a usable payload, and a
 * `mode` outside the known pair is refused outright: a half-read pair would be
 * indistinguishable from a genuine software realization, which is exactly the
 * confusion the four-readings rule exists to prevent. `fallback_reason` is copied
 * only when its discriminant is one the UI can render, and `property-failure`
 * additionally requires the refused `property` it must name.
 */
export function extractPreviewEncoderRealized(
	event: unknown,
): PreviewEncoderRealized | null {
	if (event === null || typeof event !== "object") return null;
	const raw = (event as Record<string, unknown>).preview_encoder_realized;
	if (raw === null || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.realized_element !== "string") return null;
	if (r.mode !== "software" && r.mode !== "hardware") return null;
	return {
		realized_element: r.realized_element,
		mode: r.mode,
		...(typeof r.selected_element === "string"
			? { selected_element: r.selected_element }
			: {}),
		...spreadFallbackReason(r.fallback_reason),
	};
}

function spreadFallbackReason(raw: unknown): {
	fallback_reason?: PreviewEncoderRealized["fallback_reason"];
} {
	if (raw === null || typeof raw !== "object") return {};
	const reason = raw as Record<string, unknown>;
	if (reason.code === "factory-missing") {
		return { fallback_reason: { code: "factory-missing" } };
	}
	if (
		reason.code === "property-failure" &&
		typeof reason.property === "string"
	) {
		return {
			fallback_reason: {
				code: "property-failure",
				property: reason.property,
			},
		};
	}
	return {};
}

/**
 * The engine's `reload-config` `audio.delay_ms_signed` field is a 0.4.0 addition
 * — a ≥0.4.0 engine takes the SIGNED value verbatim; an older engine only
 * understands the legacy unsigned `delay_ms`. Parses "MAJOR.MINOR[.PATCH]"; an
 * absent/unparseable version is fail-safe `false` (route to the legacy path).
 */
export function supportsSignedReloadDelay(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 4);
}

/**
 * Whether the engine understands the additive `audio.mode` discriminator
 * (schema ≥ 0.6.0). The in-repo `@ceraui/cerastream` client Zod-STRIPS the
 * unknown `mode` field, so a supporting engine must be driven through the raw
 * `start` bridge below; an older engine is sent the typed (mode-less) params and
 * falls back to its legacy device inference. Fail-safe `false` on an
 * absent/unparseable version.
 */
export function supportsAudioMode(schemaVersion: string | undefined): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 6);
}

/**
 * Whether the engine understands the additive `video_passthrough` start field
 * (schema ≥ 0.5.0, cerastream Todo 16). Like `audio.mode`, the in-repo @ceraui/cerastream client
 * strips the unknown field, so a supporting engine is driven through the raw
 * `start` bridge. Fail-safe `false` on an absent/unparseable version.
 */
export function supportsVideoPassthrough(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 5);
}

/**
 * Whether the engine understands the additive `reload-config`
 * `audio.meter_device` field (schema ≥ 0.9.0) — the operator's audio-source pick
 * threaded down to the ALWAYS-IDLE level meter. Like `audio.mode`, the published
 * client Zod-STRIPS the unknown field, so a supporting engine must be driven
 * through the raw `reload-config` bridge. Fail-safe `false` on an
 * absent/unparseable version: an older engine keeps its own auto-pick, which is
 * exactly the pre-0.9.0 behaviour.
 */
export function supportsMeterDevicePreference(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 9);
}

// Keep the compatibility export on the producer schema so additive fields survive.
export const startParamsWithAudioModeSchema = startParamsSchema;
export type StartParamsWithAudioMode = z.infer<
	typeof startParamsWithAudioModeSchema
>;

/**
 * Production reaction to a proven-dead session control connection: raise the
 * existing `engine-crashed` indicator, then retire the session through its single
 * owner (the orchestrator) so the device lands in a real `idle`.
 *
 * Order is load-bearing — `reportEngineState` is gated on `isStreaming` inside
 * the reporter, so it has to run BEFORE the stop clears that flag or the operator
 * is never told why their stream ended.
 *
 * Fire-and-forget by design: this runs from inside a rejected RPC's catch, and a
 * teardown failure must never replace the error the caller is already handling.
 * Imports are dynamic to keep the session/lifecycle graph off this module's load
 * path (same posture as `defaultBridge`).
 */
function defaultOnConfigChangePhase(
	event: import("./stream-session-orchestrator.ts").ConfigChangePhaseEvent,
	current?: () => boolean,
): void {
	void import("./stream-session-orchestrator.ts")
		.then(({ noteStreamSessionConfigChangePhase }) => {
			if (current?.() !== false) noteStreamSessionConfigChangePhase(event);
		})
		.catch((err: unknown) => {
			defaultLogger.error("cerastream: could not route a config-change phase", {
				event,
				err,
			});
		});
}

function defaultOnSessionConnectionLost(
	site: string,
	current: () => boolean,
): void {
	void (async () => {
		try {
			const [
				{ retireLostStreamSession },
				{ reportEngineState },
				{ getIsStreaming },
				{ noteAudioSourceStatus },
			] = await Promise.all([
				import("./stream-session-orchestrator.ts"),
				import("./lifecycle-indicators.ts"),
				import("./streaming.ts"),
				import("./audio-source-silence.ts"),
			]);
			if (!current()) return;
			noteAudioSourceStatus(undefined);
			reportEngineState({ isStreaming: getIsStreaming(), reachable: false });
			await retireLostStreamSession();
			defaultLogger.warn(
				"cerastream: engine session retired after a control-connection loss",
				{ site },
			);
			// The engine-loss retirement is the restoration trigger for a SIGKILLed
			// engine: the reconnect loop this loss re-arms only republishes engine
			// availability and never restores. The run polls for an authoritative
			// runtime state and is self-serialising, so a second loss cannot start
			// a second one.
			const { runStreamRestoration } = await import("./stream-restoration.ts");
			if (current()) void runStreamRestoration({}, "engine_restart");
		} catch (err) {
			defaultLogger.error(
				"cerastream: could not retire the session after a control-connection loss",
				{ site, err },
			);
		}
	})();
}

/**
 * Keep asking the engine after a proven loss, so the capability snapshot the
 * loss invalidated is refreshed (and broadcast) once systemd brings it back.
 * Resolves once the reconnect loop has been told (test seam).
 */
export function defaultOnEngineUnreachable(site: string): Promise<void> {
	return import("./engine-reconnect.ts")
		.then(({ rearmEngineReconnect }) => rearmEngineReconnect(site))
		.catch((err) => {
			defaultLogger.error("cerastream: could not re-arm the engine reconnect", {
				site,
				err,
			});
		});
}

/** The collaborators the running box wires the adapter to. */
export function defaultCerastreamBackendDeps(
	onSessionConnectionLost: CerastreamBackendDeps["onSessionConnectionLost"],
): CerastreamBackendDeps {
	return {
		connect,
		connectOptions: setup.cerastream_socket
			? { socketPath: setup.cerastream_socket }
			: {},
		getConfig,
		saveConfig,
		bridge: defaultBridge(),
		execPath: setup.cerastream_path ?? CERASTREAM_BIN,
		configPath: DEFAULT_CONFIG_PATH,
		logger: defaultLogger,
		getActiveInput: () => deviceRegistry.getActiveInput(),
		isEmbeddedAudioActive: isEmbeddedAudioPipeline,
		cameraFeed: {
			readPipeline: (pipelineId) => cameraFeedReadPipeline(pipelineId),
			startResolution: (pipelineId, chosen) =>
				sourceStartResolution(pipelineId, chosen),
		},
		scheduleTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
		cancelTimeout: (timer) => clearTimeout(timer),
		onSessionConnectionLost,
		onConfigChangePhase: defaultOnConfigChangePhase,
		touchStreamMarker: () => {
			touchOtaStreamMarker();
		},
		onEngineStatus: (event, current) => {
			void import("./stream-session-orchestrator.ts")
				.then(({ noteStreamSessionEngineStatus }) => {
					if (current()) noteStreamSessionEngineStatus(event);
				})
				.catch((error) =>
					defaultLogger.error("cerastream: could not route status", { error }),
				);
		},
		onCaptureError: (cause) => {
			void import("./capture-return-refresh.ts")
				.then(({ noteCaptureErrorForRefresh }) =>
					noteCaptureErrorForRefresh(cause),
				)
				.catch((error) =>
					defaultLogger.error("cerastream: could not route capture error", {
						error,
					}),
				);
		},
	};
}

/**
 * Outcome of a startup `hello` handshake against the engine. The protocol MAJOR
 * is the hard compatibility contract (the engine rejects a mismatched major and
 * the client's `helloResultSchema` is a literal); `schema_version` differences
 * within a major are additive-only and informational (ADR-0002 §4).
 */
export type EngineProbeStatus =
	| "compatible"
	| "protocol_incompatible"
	| "unreachable"
	| "error";

export interface EngineProbe {
	status: EngineProbeStatus;
	protocol?: string;
	engineVersion?: string;
	schemaVersion?: string;
	detail?: string;
}

function probeErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** A ZodError raised inside the bindings' own bundled Zod copy (cross-instance
 * `instanceof` is unreliable, so match by name) means the engine returned a
 * hello shape the frozen literal schema rejected — a protocol mismatch. */
function isZodLikeError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: string }).name === "ZodError"
	);
}

/**
 * Whether this binding can read every status the engine may send. An engine
 * whose schema is newer than the binding's can add a value the binding's
 * parser rejects, and the client drops such an event without a trace, so a
 * running session would look silent. Unreadable versions count as newer.
 */
export function engineStatusIsReadable(engineSchema: string): boolean {
	const parse = (version: string) => {
		const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
		return parts === null ? undefined : parts.slice(1, 4).map(Number);
	};
	const engine = parse(engineSchema);
	const binding = parse(SCHEMA_VERSION);
	if (engine === undefined || binding === undefined) return false;
	for (let at = 0; at < 3; at++) {
		const [e = 0, b = 0] = [engine[at], binding[at]];
		if (e !== b) return e < b;
	}
	return true;
}

/**
 * What one request answered on the subscription's own connection after a
 * silent window tells. "No callback" is not silence by itself: the connection
 * may have dropped (the client tells pending requests, not subscriptions), or
 * a status the engine sent in time may still sit unread behind a timer that
 * fired during an event-loop stall. The engine writes and the client reads
 * lines in order, so any reply means the connection lasted and every status
 * sent before it has already reached the handler; a timeout or a lost
 * connection is no reply.
 *
 * The answer is the engine's own snapshot of its session: a session id, an
 * active input or live switch targets each prevent an idle inference. An empty
 * snapshot still relies on the unverified assumption that every running session
 * supplies at least one of these fields. Passthrough/composition have no switch
 * targets, so absence of a session id is not independently proven idle there.
 * A typed engine error (an engine without the method) or a result the binding
 * cannot parse is a reply that says nothing about a session.
 */
export type EngineSessionReply = "none" | "session" | "no-report" | "no-reply";

export async function askEngineSession(
	client: CerastreamClient,
): Promise<EngineSessionReply> {
	try {
		const snapshot = await client.listSwitchTargets();
		return (typeof snapshot.session_id === "string" &&
			snapshot.session_id.length > 0) ||
			(typeof snapshot.active_input === "string" &&
				snapshot.active_input.length > 0) ||
			snapshot.switch_targets.length > 0
			? "session"
			: "none";
	} catch (error) {
		return error instanceof CerastreamRpcError || isZodLikeError(error)
			? "no-report"
			: "no-reply";
	}
}

/**
 * Whether an engine whose snapshot shows no session is idle. A legacy engine
 * that deadlocked while it drained its pipeline still answers that snapshot
 * at once, with no session, but never answers a Stop. A no-target Stop that
 * gets any answer proves the engine idle; one that gets none is the wedge.
 */
export async function confirmEngineIdle(
	client: CerastreamClient,
): Promise<EngineSessionReply> {
	try {
		await client.stop({});
		return "none";
	} catch (error) {
		// An error reply still came from an engine that handles a Stop.
		return error instanceof CerastreamRpcError || isZodLikeError(error)
			? "none"
			: "no-reply";
	}
}

/**
 * Whether an engine shows no session, for a check that still asks after the
 * snapshot: an empty snapshot is confirmed by `confirm`'s no-target Stop only
 * while `stillAsking` holds. A snapshot that comes after the check gave up
 * proves nothing and sends no Stop, which by then could end a successor.
 */
export async function confirmedNoSession(
	client: CerastreamClient,
	stillAsking: () => boolean,
	confirm: (client: CerastreamClient) => Promise<boolean>,
): Promise<boolean> {
	if ((await askEngineSession(client)) !== "none") return false;
	if (!stillAsking()) return false;
	return confirm(client);
}

/**
 * Whether a silent window plus that reply shows no running session. A
 * snapshot without a session is enough on any schema, which also settles an
 * engine newer than the binding. A reply that reports nothing only counts
 * where the binding reads every status the engine can send.
 */
export function silenceShowsNoSession(
	reply: EngineSessionReply,
	engineSchema: string,
): boolean {
	if (reply === "none") return true;
	if (reply === "no-report") return engineStatusIsReadable(engineSchema);
	return false;
}

export function classifyConnectHandshakePhase(
	error: unknown,
): "connect" | "hello" {
	if (
		error instanceof CerastreamTimeoutError ||
		error instanceof CerastreamRpcError ||
		isZodLikeError(error)
	) {
		return "hello";
	}
	return "connect";
}

/** Classify a failed `connect()`/handshake into an {@link EngineProbe}. */
export function classifyEngineProbeError(err: unknown): EngineProbe {
	if (err instanceof CerastreamRpcError) {
		if (
			err.dataCode === "cerastream.protocol.unsupported_version" ||
			err.code === -32000
		) {
			return { status: "protocol_incompatible", detail: err.message };
		}
		return { status: "error", detail: err.message };
	}
	if (isZodLikeError(err)) {
		return {
			status: "protocol_incompatible",
			detail: "engine returned an unexpected hello shape",
		};
	}
	if (
		err instanceof CerastreamConnectionError ||
		err instanceof CerastreamTimeoutError
	) {
		return { status: "unreachable", detail: probeErrorMessage(err) };
	}
	return { status: "error", detail: probeErrorMessage(err) };
}

/** Only the in-repo @ceraui/cerastream client's guards before socket.write prove zero Start bytes. */
function startNotWritten(error: unknown): boolean {
	return (
		error instanceof CerastreamConnectionError &&
		((error.code === "closed" &&
			error.message === "control connection is not open") ||
			(error.code === "lost" &&
				error.message === "failed to write request" &&
				error.cause instanceof Error &&
				error.cause.message === "LineSocket.send: socket is not open"))
	);
}

/** What a launch record says about the sound of the stream it names. */
type AdoptedAudio = {
	readonly attemptId: string;
	readonly off: boolean;
	readonly silenced: boolean;
};

function adoptedAudio(
	attemptId: string | undefined,
	launched:
		| {
				readonly asrc?: string | undefined;
				readonly audio_silenced?: boolean | undefined;
		  }
		| undefined,
): AdoptedAudio[] {
	return attemptId === undefined || launched === undefined
		? []
		: [
				{
					attemptId,
					off: launched.asrc === NO_AUDIO_ID,
					silenced: launched.audio_silenced === true,
				},
			];
}

export class CerastreamBackend implements StreamingBackend {
	private readonly deps: CerastreamBackendDeps;
	private readonly errorListeners: Array<BackendErrorListener> = [];

	private client: CerastreamClient | undefined;
	private subscription: Subscription | undefined;
	private active = false;
	private launchedSessionCurrent: (() => boolean) | undefined;
	/** The Start request the engine has not answered yet. */
	private startInFlight:
		| {
				readonly client: CerastreamClient;
				readonly ended: Promise<StartRequestEnd>;
				/** A device-wide Stop of this box went out before that answer. */
				stopSent?: true;
		  }
		| undefined;
	/**
	 * Set while the launch deadline's Stop for a dispatched legacy Start is in
	 * flight: true once the engine has cancelled that Start, which then owns no
	 * stream. Asked right before the Stop goes on the wire.
	 */
	private deadlineStopWithheld: (() => boolean) | undefined;

	/** Only the unchanged client that acknowledged our Start is session proof. */
	ownsLaunchedSession(): boolean {
		return this.active && this.launchedSessionCurrent?.() === true;
	}
	private audioMixInputs: Array<AudioInputConfig & { id: string }> | undefined;
	/** A limit saved while no session could take it; the next one gets it. */
	private lateCeiling: number | undefined;
	/** The delay the session runs with: one saved since is the next Start's. */
	private runningDelay: number | undefined;
	private delaySession:
		| {
				readonly epoch: number;
				readonly authority: boolean;
				readonly confirmedStart: boolean;
				/** The launch records known at adoption, each for the stream it names. */
				readonly adoptedAudio?: readonly AdoptedAudio[];
		  }
		| undefined;
	/** The last audio switch the engine acknowledged, for the stream it answered for. */
	private switchedSilence:
		| {
				readonly session: object | undefined;
				readonly stream: number;
				readonly silenced: boolean;
		  }
		| undefined;
	/** Audio switches sent, and the latest one whose answer was taken. */
	private switchRequests = 0;
	private switchAnswered = 0;
	/**
	 * Counts the engine's streams as this backend reads them: a new session
	 * number, a new stream id or the end of a stream moves it. The first number
	 * or id seen names the stream already being read.
	 */
	private engineStream = 0;
	private engineStreamOpen = false;
	private engineStreamSeq: number | undefined;
	private engineStreamId: string | undefined;
	/** The launch whose pinned audio speaks for stream `stream`, and only for it. */
	private pinnedStream:
		| { readonly token: number; readonly stream: number }
		| undefined;
	/** The stream an adopted launch record was matched to by id, and only it. */
	private adoptedStream:
		| {
				readonly session: object;
				readonly stream: number;
				readonly audio: AdoptedAudio;
		  }
		| undefined;
	private clientEpoch = 0;
	private probeEpoch = 0;
	private refusalEvidenceFence: (() => boolean) | undefined;
	private telemetry: EngineTelemetry | null = null;
	private runtimeEvidence:
		| {
				readonly state: EngineRuntimeState;
				readonly current: () => boolean;
				readonly pipelinePlaying: boolean | undefined;
				readonly attemptId: string | undefined;
				readonly audioOff: boolean | undefined;
		  }
		| undefined;
	// The engine error currently occupying the shared `cerastream` notification
	// slot. Tracked because that slot is shared by every non-srtla engine error,
	// so a blind remove-by-name would retract whichever error happens to be
	// standing rather than the one the recovery signal actually falsifies.
	private standingEngineError: ResolvedCerastreamError | undefined;
	// Whether the standing error concerns the OPERATOR'S SELECTED leg — the
	// SAME `event.selected` signal `noteDegradedSelectedCapture` already gates
	// on. A composition SECONDARY (or any non-selected) leg degrading carries
	// `selected` absent, and a healthy `streaming` status frame proves nothing
	// about it: the primary can stream perfectly while the secondary never
	// joined, which is exactly the shape a degraded composition start takes.
	// See `clearRecoveredEngineError` for why this gates ONLY that one signal.
	private standingEngineErrorSelected = false;
	// Serializes non-stop IPC ops; stop uses a fresh client so this queue cannot hide it.
	private queue: Promise<void> = Promise.resolve();
	private interrupt: Promise<void> = Promise.resolve();
	private boundStream: BoundStream | undefined;
	private receiptStream: BoundStream | undefined;
	private boundFlight: BoundFlight | undefined;
	/** What the last negotiation learned: the peer speaks lifecycle authority. */
	private peerAuthority: boolean | undefined;
	/** The instance id of the engine's most recent hello on any connection. */
	private helloInstance: string | undefined;
	/** How many hellos arrived, to tell which connections overlapped. */
	private hellos = 0;
	/** Status frames in which the engine reported a session. */
	private sessionSightings = 0;
	/** `hellos` as each connection's own arrived, counting it. */
	private readonly helloOrder = new WeakMap<CerastreamClient, number>();
	/** The hello of the connection the last Start was written on. */
	private startHello = 0;
	private lastPolicyReloadRequested: string | undefined;

	constructor(deps: Partial<CerastreamBackendDeps> = {}) {
		const merged: CerastreamBackendDeps = {
			...defaultCerastreamBackendDeps((site) => {
				const lostEpoch = this.clientEpoch;
				defaultOnSessionConnectionLost(
					site,
					() => lostEpoch === this.clientEpoch,
				);
			}),
			...deps,
		};
		const connect = merged.connect;
		this.deps = {
			...merged,
			connect: async (options) => {
				const hellosBefore = this.hellos;
				const client = await connect(options);
				// Test doubles may omit the hello; it names nothing then.
				this.noteHelloInstance(hellosBefore, client?.hello?.instance_id);
				this.countSessionSightings(client, hellosBefore);
				return client;
			},
		};
	}

	/**
	 * Of two engines named by overlapping connections, either may be the one
	 * that is gone, whichever was dialled or answered first. Neither counts as
	 * the latest until a connection begun later names it.
	 */
	private noteHelloInstance(
		hellosBefore: number,
		instance: string | undefined,
	): void {
		const overlapped = this.hellos !== hellosBefore;
		this.hellos++;
		this.helloInstance =
			overlapped && instance !== this.helloInstance ? undefined : instance;
	}

	/**
	 * The engine process the box last connected to, when its hello named it and
	 * no overlapping connection named another.
	 * An engine cannot gain an id or change it without a new process.
	 */
	latestEngineInstance(): string | undefined {
		return this.helloInstance;
	}

	/**
	 * How many status frames so far reported a session, whichever reader asked:
	 * the runtime query, a Stop's own check or the live subscription. A later
	 * count than the one taken when a Start was written means the engine that
	 * took it, or one after it, reported a session since then.
	 */
	engineSessionsSeen(): number {
		return this.sessionSightings;
	}

	private countSessionSightings(
		client: CerastreamClient | undefined,
		hellosBefore: number,
	): void {
		if (client === undefined) return;
		const order = this.hellos;
		this.helloOrder.set(client, order);
		const subscribe = client.subscribeEvents?.bind(client);
		if (subscribe === undefined) return;
		// A connection dialled before the Start's own had answered may belong to
		// an engine that was gone when the Start was written, and its frames can
		// still arrive afterwards. They say nothing about that Start.
		const bearsOnLastStart = () =>
			order === this.startHello || hellosBefore >= this.startHello;
		client.subscribeEvents = (params, handler, options) =>
			subscribe(
				params,
				(event) => {
					// Only a frame that reads as a session counts; one that
					// contradicts itself is unknown, not a sighting.
					if (
						event.type === "status" &&
						classifyRuntimeState(event.state, event.streaming) ===
							"streaming" &&
						bearsOnLastStart()
					)
						this.sessionSightings += 1;
					handler(event);
				},
				options,
			);
	}

	get execPath(): string {
		return this.deps.execPath;
	}

	get tempPipelinePath(): string {
		return CERASTREAM_PIPELINE_PATH;
	}

	get configPath(): string {
		return this.deps.configPath;
	}

	configExists(): boolean {
		return existsSync(this.deps.configPath);
	}

	writeConfig(config: RuntimeConfig): string {
		const path = this.deps.configPath;
		try {
			writeCerastreamConfig(this.toEngineConfig(config), path);
		} catch (err) {
			// The engine owns its on-device config dir; CeraUI persists best-effort.
			this.deps.logger.debug("cerastream: writeConfig best-effort failed", {
				err,
			});
		}
		return path;
	}

	buildRunArgs(config: RuntimeConfig, _opts: StreamRunOptions): Array<string> {
		// Vestigial on this engine: cerastream is systemd-owned and driven over IPC,
		// never by argv. Persist the config for parity and return a nominal argv.
		this.writeConfig(config);
		return ["--config", this.deps.configPath];
	}

	async start(
		config: RuntimeConfig,
		opts: StreamRunOptions,
		transaction?: LaunchTransaction,
	): Promise<void> {
		this.runtimeEvidence = undefined;
		this.audioMixInputs = undefined;
		this.runningDelay = config.delay;
		this.delaySession = undefined;
		this.active = true;
		this.boundStream = undefined;
		this.clearRecoveredEngineError();
		const ownsLaunch = currentStreamLaunchOwner();
		const stopSettlesLaunch = stopSettlesCurrentLaunch();
		let dispatched = false;
		let refusedBeforeAdmission = false;
		let engineCancelled = false;
		let scoped = false;
		let authority = false;
		let negotiatingCapabilities = false;
		let attempt: CancelStart | undefined;
		let startConfirmed = false;
		let observeFrames: (() => void) | undefined;
		let confirmedIdle = false;
		let clientReleased = false;
		// The launch deadline's Stop for this attempt, when it sent one.
		let timeoutStop: Promise<void> | undefined;
		// What that Stop's cleanup has left; a rollback Stop gets no more.
		let timeoutStopDeadline: StopRequestDeadline | undefined;
		// Settles with the dispatched legacy Start request, whatever its outcome.
		let startRequest: Promise<StartRequestEnd> | undefined;
		let startAnswerLost = false;
		let startRefused = false;
		// The engine answered the rollback's targeted cancel of this attempt.
		let attemptCancelled = false;
		let stoppedByBox = () => false;
		let acquiredClient: CerastreamClient | undefined;
		let acquiredSubscription: Subscription | undefined;
		const launchTransaction =
			transaction ?? createLaunchTransaction("backend-start");
		try {
			let params = this.buildStartParams(config, opts);
			let audioMixInputs: CerastreamBackend["audioMixInputs"];
			let droppedFeatures: DroppedStartFeature[] = [];
			// "Unsupported" is said only on the receiving engine's own answer; an
			// assembly omission rests on the shared snapshot (possibly a cold cache).
			let capabilitiesAnswered = false;
			await this.enqueue(async () => {
				assertStreamLaunchOwnership();
				let confirmStreaming: (() => void) | undefined;
				const streamingStatus = new Promise<void>((resolve) => {
					confirmStreaming = resolve;
				});
				beginCapabilitiesEpoch();
				const schemaAttempt = beginEngineSchemaObservation();
				const client = await launchTransaction.acquirePhase(
					"connect",
					() =>
						this.deps.connect({
							...this.deps.connectOptions,
							autoReconnect: false,
						}),
					(client) =>
						clientReleased ? undefined : this.closeWithinDeadline(client),
					(error) => {
						if (ownsLaunch() && this.active)
							noteEngineSchemaLoss(schemaAttempt, error);
						return classifyConnectHandshakePhase(error);
					},
				);
				acquiredClient = client;
				assertStreamLaunchOwnership();
				beginCapabilitiesEpoch();
				recordEngineSchemaSocket(client, schemaAttempt, this.deps.logger);
				this.client = client;
				const clientEpoch = ++this.clientEpoch;
				const ownsClient = () =>
					this.client === client && this.clientEpoch === clientEpoch;
				const observeLaunchLoss = (error: unknown) => {
					if (ownsClient() && this.active && ownsLaunch())
						noteEngineSchemaLoss(client, error);
				};
				this.runtimeEvidence = undefined;
				this.telemetry = {};
				this.lastPolicyReloadRequested = undefined;
				// A negotiation failure gives us no evidence about device liveness.
				negotiatingCapabilities = true;
				const negotiated = await launchTransaction.runPhase("start-rpc", () =>
					negotiateStart(client, observeLaunchLoss),
				);
				scoped = negotiated.scoped;
				authority = negotiated.authority;
				this.peerAuthority = authority;
				negotiatingCapabilities = false;
				assertStreamLaunchOwnership();
				const onEvent = (event: EventParams) => {
					if (
						!ownsClient() ||
						!ownsLaunch() ||
						(scoped &&
							!startConfirmed &&
							event.type === "status" &&
							(attempt === undefined ||
								event.attempt_id !== attempt.attempt_id))
					)
						return;
					if (this.active && event.type === "status")
						this.confirmSchemaSocketContinuity(client);
					this.handleEvent(event, () => ownsClient() && ownsLaunch());
					if (
						event.type === "status" &&
						classifyRuntimeState(event.state, event.streaming) === "streaming"
					) {
						confirmStreaming?.();
					}
				};
				const subscription = await launchTransaction.acquirePhase(
					"subscribe",
					() =>
						client.subscribeEvents({}, onEvent, {
							onDisconnect: (error) => {
								if (ownsClient() && this.active)
									noteEngineSchemaLoss(client, error);
							},
						}),
					(subscription) => subscription.close(),
					(error) => {
						observeLaunchLoss(error);
						return "subscribe";
					},
				);
				acquiredSubscription = subscription;
				assertStreamLaunchOwnership();
				this.subscription = subscription;
				launchTransaction.register(async () => {
					// A Start refused before admission opened nothing; a Stop here would
					// end the session that caused the refusal, which may not be ours.
					// An engine-cancelled Start owns no stream; a device-wide Stop could end a successor.
					if (refusedBeforeAdmission || engineCancelled) return;
					if (scoped) {
						// A targeted Stop already written for this attempt owns its cancellation.
						if (
							attempt !== undefined &&
							!this.stopOwnsAttempt(attempt.attempt_id)
						) {
							await cancelScopedStart(
								() =>
									this.deps.connect({
										...this.deps.connectOptions,
										autoReconnect: false,
										requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
									}),
								attempt,
							);
							attemptCancelled = true;
						}
						return;
					}
					if (!dispatched) return;
					if (stopSettlesLaunch()) {
						// The phase deadline can end this launch while the Start request
						// is in flight. Keep its socket open until the request settles,
						// then the Stop that waits for it owns the cleanup.
						await startRequest;
						return;
					}
					// The launch deadline already Stopped this attempt; a second
					// global Stop could only end a later session.
					if (
						timeoutStop !== undefined &&
						(await timeoutStop.then(
							() => true,
							() => false,
						))
					) {
						confirmedIdle = true;
						return;
					}
					// That cleanup already answered: a Stop sent now could only end
					// whatever runs by then.
					if (timeoutStopDeadline?.expired() === true) return;
					try {
						const stop = () =>
							this.stopOnFreshConnection(
								client,
								undefined,
								undefined,
								timeoutStopDeadline,
							);
						// A session request can still occupy the engine connection.
						const preceded = await stop();
						// An engine that has not answered the Start can call itself idle
						// and still open the session, so its answer settles this too. The
						// request's own timeout bounds that wait.
						const end = await startRequest;
						if (end === "opened" && preceded) await stop();
						confirmedIdle = end !== "lost";
					} catch (error) {
						this.deps.logger.debug(
							"cerastream: rollback stop best-effort failed",
							{
								error,
							},
						);
					} finally {
						clientReleased = true;
					}
				});
				const startEvidenceAttempt = beginEngineSchemaObservation();
				// Gated fields are checked against this engine's own answer, not the
				// shared snapshot the params were assembled from, which may predate
				// this connection.
				// Audio settled at dispatch (upstream defers it from assembly) may
				// carry a mix, so such a Start reads the answer as well. A gated field
				// that appears at dispatch without an answer is still left out.
				let startCaps: GetCapabilitiesResult | undefined;
				if (
					carriesGatedStartFields(params) ||
					opts.audioAtDispatch !== undefined
				) {
					startCaps = await this.readStartCapabilities(client);
					assertStreamLaunchOwnership();
				}
				let startParams = params;
				let startMixInputs: CerastreamBackend["audioMixInputs"];
				const result = await launchTransaction.runPhase(
					"start-rpc",
					async () => {
						assertStreamLaunchOwnership();
						if (scoped) {
							attempt = await client.prepareStart();
							assertStreamLaunchOwnership();
							if (authority) {
								this.bindStream(client, attempt.attempt_id, false);
								this.receiptStream = negotiated.changeReceipts
									? this.boundStream
									: undefined;
							}
						}
						if (opts.latencyAtDispatch !== undefined)
							params = {
								...params,
								srt: startParamsWithAudioModeSchema.shape.srt.parse({
									...params.srt,
									latency_ms: opts.latencyAtDispatch(),
								}),
							};
						const launchConfig =
							opts.audioAtDispatch === undefined
								? config
								: { ...config, ...opts.audioAtDispatch() };
						if (launchConfig !== config) {
							const audio = startParamsWithAudioModeSchema.shape.audio.parse(
								this.encodeStartAudio(
									launchConfig,
									config.pipeline ?? opts.pipeline,
									opts.audioOff,
								),
							);
							const { audio: _previous, ...rest } = params;
							params = audio === undefined ? rest : { ...rest, audio };
						}
						const effective =
							params.audio?.inputs === undefined
								? undefined
								: effectiveAudioInputs(launchConfig);
						audioMixInputs = params.audio?.inputs?.map((input) => ({
							...structuredClone(input),
							id:
								effective?.find(
									(saved) =>
										audioInputEngineId(saved.id, launchConfig) ===
										input.input_id,
								)?.id ?? input.input_id,
						}));
						// Assembly already leaves out what the shared snapshot says the
						// engine lacks (a saved mix after boot or a downgrade); that is a
						// loss too. "No audio" leaves a saved mix out on purpose.
						const audioOff = opts.audioOff ?? launchConfig.asrc === NO_AUDIO_ID;
						droppedFeatures = featuresLeftOutAtAssembly(
							audioOff
								? { ...launchConfig, audio_inputs: undefined }
								: launchConfig,
							params,
						);
						startParams = params;
						startMixInputs = audioMixInputs;
						if (carriesGatedStartFields(params)) {
							const singleAudio = this.singleInputAudio(
								launchConfig,
								config.pipeline ?? opts.pipeline,
							);
							const authorized = authorizeStartFeatures(
								params,
								startCaps,
								Object.keys(singleAudio).length > 0 ? singleAudio : undefined,
								this.deps.logger,
							);
							startParams = authorized.params;
							if (startParams.audio?.inputs === undefined)
								startMixInputs = undefined;
							const omittedAtAssembly = droppedFeatures.length > 0;
							droppedFeatures = [
								...new Set([...droppedFeatures, ...authorized.dropped]),
							];
							capabilitiesAnswered =
								startCaps !== undefined && !omittedAtAssembly;
						}
						// A restoration brings back the audio this Start sends, not a saved
						// mix that assembly or this engine's answer left out.
						const pinned = pinnedLaunchedAudio();
						if (
							opts.audioAtDispatch !== undefined &&
							!audioOff &&
							startParams.audio?.inputs === undefined &&
							pinned?.audio_inputs !== undefined
						)
							pinLaunchedAudio({ ...pinned, audio_inputs: undefined });
						// This engine answered on this connection, so it runs now: the
						// stream's marker must not look older than it, even if this Start
						// is never committed (a lost reply, a failed rollback, a backend
						// that dies first).
						this.deps.touchStreamMarker();
						noteStartMayBeWritten();
						const recorded = (reply: unknown) => {
							opts.onStartWritten?.();
							return reply;
						};
						const failed = (error: unknown) => {
							if (startNotWritten(error)) dispatched = false;
							else if (error instanceof CerastreamRpcError)
								opts.onStartWritten?.();
							throw error;
						};
						opts.assertRelaySelection?.();
						const settleFrameObservation = this.deps.beginFrameObservation?.(
							client.hello.schema_version,
							attempt?.attempt_id,
						);
						if (settleFrameObservation !== undefined) {
							observeFrames = () =>
								settleFrameObservation(
									startConfirmed &&
										this.client === client &&
										this.clientEpoch === clientEpoch &&
										ownsLaunch(),
								);
						}
						const sent = (request: Promise<unknown>) => {
							// Only the engine's own error or proof that nothing was written
							// answers the request; a dropped connection after the write
							// leaves the answer as unknown as a timeout does.
							startRequest = request.then(
								() => "opened" as const,
								(error: unknown) =>
									error instanceof CerastreamRpcError || startNotWritten(error)
										? "refused"
										: "lost",
							);
							const inFlight: NonNullable<CerastreamBackend["startInFlight"]> =
								{
									client,
									ended: startRequest,
								};
							stoppedByBox = () => inFlight.stopSent === true;
							this.startInFlight = inFlight;
							void startRequest.then((end) => {
								startAnswerLost = end === "lost";
								startRefused = end === "refused";
								if (this.startInFlight === inFlight)
									this.startInFlight = undefined;
							});
							this.startHello = this.helloOrder.get(client) ?? this.startHello;
							noteStartSent(startRequest, stoppedByBox, {
								instance: client.hello.instance_id,
								authority,
								scoped,
							});
							return request;
						};
						if (attempt !== undefined) {
							dispatched = true;
							const bound =
								this.boundStream?.id === attempt.attempt_id
									? this.boundStream
									: undefined;
							if (bound !== undefined) bound.dispatched = true;
							// Only the engine's own answer fences the launch, never a local close.
							return sent(
								client.start({
									...startParams,
									attempt_id: attempt.attempt_id,
								}),
							).then(
								(reply) => {
									if (bound !== undefined) bound.launchAnswered = true;
									return recorded(reply);
								},
								(error: unknown) => {
									if (
										bound !== undefined &&
										error instanceof CerastreamRpcError
									)
										bound.launchAnswered = true;
									if (bound !== undefined && startNotWritten(error))
										bound.dispatched = false;
									return failed(error);
								},
							);
						}
						dispatched = true;
						registerLaunchRollback({
							kind: "legacy-dispatched",
							timeoutStop: (stop, own, deadline) => {
								timeoutStop = stop;
								timeoutStopDeadline = deadline;
								if (!own) return;
								// The engine's cancellation may still arrive before this Stop
								// is sent; a device-wide Stop then could only end a successor.
								const withheld = () => engineCancelled;
								this.deadlineStopWithheld = withheld;
								const release = () => {
									if (this.deadlineStopWithheld === withheld)
										this.deadlineStopWithheld = undefined;
								};
								void stop.then(release, release);
							},
						});
						return sent(this.dispatchStart(client, startParams)).then(
							recorded,
							failed,
						);
					},
					(error) => {
						// runPhase only classifies the error that wins the phase deadline.
						// After this box's own Stop, that is the Stop's doing.
						engineCancelled = startCancelledByEngine(error) && !stoppedByBox();
						// The launch deadline may answer before this launch settles (a
						// rollback past the cleanup bound): it must know the engine's
						// cancellation now, not when the rollback ends.
						if (engineCancelled) noteStartCancelledByEngine();
						// The launch deadline would Stop a dispatched legacy Start while the
						// local rollback drains. After the engine's cancellation it owns no
						// stream, so the deadline waits for that rollback instead.
						if (engineCancelled && !scoped)
							registerLaunchRollback({
								kind: "transaction",
								run: launchTransaction.rollback,
							});
						refusedBeforeAdmission =
							startRefusedBeforeAdmission(
								error,
								startParams,
								client.hello.schema_version,
							) ||
							(scoped && scopedStartRefused(error));
						return opts.onStartWritten !== undefined && startNotWritten(error)
							? "connect"
							: "start-rpc";
					},
				);
				// A Stop that waited owns settlement as soon as the Start RPC answers.
				if (stopSettlesLaunch() || timeoutStop !== undefined)
					assertStreamLaunchOwnership();
				await launchTransaction.runPhase("playing-wait", async () => {
					const parsed = startResultSchema.parse(result);
					if (ownsClient() && this.active && ownsLaunch())
						confirmEngineSchemaSession(
							client,
							startEvidenceAttempt,
							this.deps.logger,
						);
					if (parsed.state !== "streaming") await streamingStatus;
				});
				if (scoped) {
					assertStreamLaunchOwnership();
					startConfirmed = true;
				}
				// Subscription replay predates this Start acknowledgement.
				if (this.client === client && this.clientEpoch === clientEpoch) {
					if (attempt !== undefined)
						noteLaunchedEngineAttempt(attempt.attempt_id);
					this.delaySession = {
						epoch: clientEpoch,
						authority,
						confirmedStart: true,
					};
					this.noteDroppedStartFeatures(droppedFeatures, capabilitiesAnswered);
					// A layout this Start left out is not part of the stream that runs, so
					// its commit records none and a restoration brings none back. Only the
					// pin: a marker on disk stays as it is until the commit.
					if (
						droppedFeatures.includes("composition") ||
						droppedFeatures.includes("custom-layout")
					)
						amendLaunchedAudio({ composition: undefined });
					this.audioMixInputs = startMixInputs;
					this.launchedSessionCurrent = () =>
						this.client === client && this.clientEpoch === clientEpoch;
					this.runtimeEvidence = undefined;
				}
			}, "start");
		} catch (error) {
			await launchTransaction.rollback();
			if (this.client === acquiredClient) {
				this.active = false;
				this.client = undefined;
			}
			if (this.subscription === acquiredSubscription)
				this.subscription = undefined;
			const failure =
				error instanceof StreamStartFailure
					? error.failure
					: classifyStartFailure(
							dispatched ? "start-rpc" : "params",
							error,
							"backend-start",
						);
			if (engineCancelled)
				throw new StreamStartCancelled(failure, "unknown", true);
			throw new StreamStartFailure(
				failure,
				negotiatingCapabilities || scoped || (dispatched && !confirmedIdle)
					? "unknown"
					: "idle",
				negotiatingCapabilities ||
					scoped ||
					refusedBeforeAdmission ||
					startAnswerLost,
				startRefused && attemptCancelled,
			);
		} finally {
			observeFrames?.();
		}
		this.sendLateCeiling(config.max_br);
	}

	/**
	 * The receiving engine's capabilities for authorizing a start, read on the
	 * start's own connection and kept local: nothing is published to the shared
	 * snapshot. Bounded well below the bindings' request timeout; no answer in
	 * time, or a failed read, is `undefined`, and the start goes out without the
	 * gated fields.
	 */
	private async readStartCapabilities(
		client: CerastreamClient,
	): Promise<GetCapabilitiesResult | undefined> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<undefined>((resolve) => {
			timer = this.deps.scheduleTimeout(() => {
				this.deps.logger.warn(
					"start: the engine did not answer get-capabilities within the bound",
					{
						module: "streaming",
						deadlineMs: START_CAPABILITY_PREFLIGHT_DEADLINE_MS,
					},
				);
				resolve(undefined);
			}, START_CAPABILITY_PREFLIGHT_DEADLINE_MS);
		});
		const read = readSessionCapabilities(client).catch((error: unknown) => {
			this.deps.logger.warn("start: get-capabilities failed", {
				module: "streaming",
				error,
			});
			return undefined;
		});
		try {
			return await Promise.race([read, deadline]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
		}
	}

	/** Tell the operator which configured start features the engine did not get. */
	private noteDroppedStartFeatures(
		dropped: readonly DroppedStartFeature[],
		answered: boolean,
	): void {
		postStartFeatureNotice(this.deps.bridge, dropped, answered);
	}

	// Send `start` so `audio.mode` / `video_passthrough` survive: an engine that
	// understands either is driven through the raw JSON-RPC primitive (the typed
	// client Zod-strips both unknown fields); an older engine gets the typed call
	// and its legacy inference.
	private async dispatchStart(
		client: CerastreamClient,
		params: StartParamsWithAudioMode,
	): Promise<unknown> {
		const version = client.hello.schema_version;
		if (supportsAudioMode(version) || supportsVideoPassthrough(version)) {
			return asRawRequestClient(client, "start").rawRequest("start", params);
		}
		return client.start(params as StartParams);
	}

	// A close that never answers is no more informative than one that rejects —
	// which this path already treats as "proceed" — so bound it and let the stop
	// complete either way rather than stranding the session.
	private async closeWithinDeadline(
		client: CerastreamClient | undefined,
	): Promise<void> {
		if (client === undefined) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bound = new Promise<void>((resolve) => {
			timer = this.deps.scheduleTimeout(() => {
				this.deps.logger.warn(
					"cerastream: the engine did not close its control socket within the bound; completing the stop anyway",
					{ deadlineMs: ENGINE_CLOSE_DEADLINE_MS },
				);
				resolve();
			}, ENGINE_CLOSE_DEADLINE_MS);
		});
		try {
			await Promise.race([
				Promise.resolve()
					.then(() => closeEngineControl(client))
					.catch((error: unknown) => {
						this.deps.logger.debug(
							"cerastream: control socket already closing",
							{ error },
						);
					}),
				bound,
			]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
		}
	}

	/**
	 * A Start without its answer keeps its socket: that answer is the only proof
	 * that its session will not open after the Stop. The Stop does not wait here.
	 */
	private closeSessionAfterStart(
		client: CerastreamClient | undefined,
	): Promise<void> {
		const inFlight = this.startInFlight;
		if (inFlight === undefined || inFlight.client !== client)
			return this.closeWithinDeadline(client);
		void inFlight.ended.then(() => this.closeWithinDeadline(client));
		return Promise.resolve();
	}

	/** Resolves to whether the Stop was written before the Start's answer came. */
	private async stopOnFreshConnection(
		sessionClient: CerastreamClient | undefined,
		noteRetiring?: () => void,
		facts?: StopFacts,
		caller?: StopRequestDeadline,
	): Promise<boolean> {
		let precededAnswer = false;
		let deadlineExpired = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopClient: CerastreamClient | undefined;
		let sessionClose: Promise<void> | undefined;
		// A Stop that waited for other cleanup gets what is left of its caller's
		// deadline, not a fresh request budget.
		const requestDeadlineMs = Math.min(
			ENGINE_STOP_REQUEST_DEADLINE_MS,
			caller?.remainingMs() ?? ENGINE_STOP_REQUEST_DEADLINE_MS,
		);
		const schemaAttempt = beginEngineSchemaObservation();
		const request = (async () => {
			const candidate = await this.authorityIo().connect();
			const expired = () => deadlineExpired || caller?.expired() === true;
			// This socket decides, never a cached decision: an engine that settles its
			// own Stop gets no device-wide one. An old engine's hello settles it locally.
			let lost: unknown;
			const authority = expired()
				? undefined
				: await speaksAuthority(candidate).catch((error: unknown) => {
						// An engine that went away has no protocol left to read.
						if (isEngineControlLoss(error, candidate)) lost = error;
						return undefined;
					});
			if (expired()) {
				await this.closeWithinDeadline(candidate);
				throw new Error("stop_timeout");
			}
			stopClient = candidate;
			if (lost !== undefined) throw lost;
			if (authority === true) this.peerAuthority = true;
			// Asked once, by the deadline's own Stop: an explicit Stop never waits
			// on that flight, so it never reaches this with the question pending.
			const withheld = this.deadlineStopWithheld;
			this.deadlineStopWithheld = undefined;
			if (withheld?.() === true) {
				// Only the local cleanup remains: the engine already ended the Start.
				this.deps.logger.info(
					"cerastream: no deadline stop after the engine cancelled the start",
					{ module: "streaming" },
				);
				return;
			}
			if (authority !== false) {
				throw new StreamStopUnconfirmed(
					authority === true ? "authority_negotiated" : "authority_unreadable",
				);
			}
			const legacy: NonNullable<StopFacts["legacy"]> = {
				instance: candidate.hello.instance_id,
				settleAdmission: (request, sweep) =>
					this.settleBoundStop(request, sweep, facts),
			};
			if (facts !== undefined) facts.legacy = legacy;
			const confirmation = candidate.stop();
			if (this.startInFlight?.client === sessionClient && this.startInFlight) {
				this.startInFlight.stopSent = true;
				precededAnswer = true;
			}
			sessionClose = this.closeSessionAfterStart(sessionClient);
			try {
				const reply = await confirmation;
				if (deadlineExpired) throw new StreamStopUnconfirmed("stop_timeout");
				if (reply.state !== "idle")
					throw new StreamStopUnconfirmed("engine_stop_unknown");
			} catch (error) {
				const attempt = retiringAttempt(error);
				if (attempt === undefined || deadlineExpired) throw error;
				if (timer !== undefined) this.deps.cancelTimeout(timer);
				noteRetiring?.();
				const proof = {
					attempt,
					instance: candidate.hello.instance_id,
				};
				legacy.retirement = proof;
				try {
					await observeLegacyRetirement(this.authorityIo(), proof, candidate);
					legacy.settlement = "released";
				} catch (loss) {
					if (facts !== undefined && loss instanceof StopPeerReplaced)
						facts.replacement = true;
					throw loss;
				}
			}
		})();
		const deadline = new Promise<never>((_resolve, reject) => {
			timer = this.deps.scheduleTimeout(() => {
				deadlineExpired = true;
				reject(new Error("stop_timeout"));
			}, requestDeadlineMs);
		});

		try {
			await Promise.race([request, deadline]);
			return precededAnswer;
		} catch (error) {
			// The engine is gone: it dropped this Stop's connection (most likely
			// a crash while it stopped) or never took it. Nothing else reports
			// that here, as the session's connection is no longer active, so the
			// reconnect loop would only learn it at its next liveness probe; it
			// learns it now and reads the engine again as soon as it answers.
			if (!deadlineExpired && isEngineControlLoss(error, stopClient)) {
				noteEngineSchemaLoss(schemaAttempt, error);
				if (this.deps.onEngineUnreachable !== undefined)
					this.deps.onEngineUnreachable("stop");
				else reportEngineControlLoss(error, { site: "stop" });
			}
			throw error;
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
			const closeSession =
				sessionClose ?? this.closeSessionAfterStart(sessionClient);
			await Promise.all([
				closeSession,
				stopClient === sessionClient
					? Promise.resolve()
					: this.closeWithinDeadline(stopClient),
			]);
		}
	}

	stop(
		onStopped: () => void,
		onFailed?: (error: unknown) => void,
		noteRetiring?: () => void,
		facts?: StopFacts,
		deadline?: StopRequestDeadline,
	): boolean {
		if (!this.active) return false;
		this.active = false;
		// A crashed or already-gone engine sends no final idle status, so the
		// stop itself has to be the clearing signal.
		this.clearSessionScopedTelemetry();
		// Same rule, same reason: a `capture_video_error` is a claim about ONE
		// session, and this ends it. Routed through the one clearing seam so the
		// snapshot and the notification can never disagree about whether the
		// session's failure is still current.
		this.clearRecoveredEngineError();
		const client = this.client;
		const subscription = this.subscription;
		const operation = (async () => {
			subscription?.close();
			try {
				await this.stopOnFreshConnection(client, noteRetiring, facts, deadline);
			} finally {
				if (this.client === client) this.client = undefined;
				if (this.subscription === subscription) this.subscription = undefined;
			}
			onStopped();
		})();
		this.interrupt = operation.catch((error: unknown) => {
			this.handleOpFailure("stop", error);
			onFailed?.(error);
		});
		return true;
	}

	/** The peer speaks lifecycle authority, or a stream bound under it is still settling. */
	authorityPeer(): boolean {
		return this.boundStream !== undefined || this.peerAuthority === true;
	}

	/** The stream a Stop admitted now may write to: the one this backend bound. */
	stopTarget(): BoundStream | undefined {
		return this.boundStream;
	}

	/**
	 * One question on a fresh control connection: does the engine still report
	 * a session? No session is confirmed with a no-target Stop (only a wedged
	 * Stop's probe asks this). Bounded by `boundMs`: a connect or reply that
	 * does not arrive in time is `no-reply`. Never binds, adopts or subscribes.
	 * The confirming Stop goes out only while the bound holds and `current`
	 * still says the wedged Stop is the one to end; otherwise an empty snapshot
	 * proves nothing (`no-report`, or nothing late), since a no-target Stop
	 * then could end a successor admitted meanwhile.
	 */
	async askEngineSessionOnce(
		boundMs: number,
		onLateReply?: (reply: EngineSessionReply) => void,
		current: () => boolean = () => true,
	): Promise<EngineSessionReply> {
		let client: CerastreamClient | undefined;
		let expired = false;
		const asked = (async (): Promise<EngineSessionReply | undefined> => {
			try {
				client = await this.deps.connect({
					...this.deps.connectOptions,
					autoReconnect: false,
				});
			} catch {
				return "no-reply";
			}
			// A connection that arrives after the bound asks nothing more.
			if (expired) return undefined;
			const reply = await askEngineSession(client);
			if (reply !== "none") return reply;
			if (expired) return undefined;
			if (!current()) return "no-report";
			return confirmEngineIdle(client);
		})();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				asked.then((reply) => reply ?? "no-reply"),
				new Promise<EngineSessionReply>((resolve) => {
					timer = this.deps.scheduleTimeout(() => {
						expired = true;
						resolve("no-reply");
					}, boundMs);
				}),
			]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
			void asked
				.then((reply) => {
					// An answer already out when the bound passed still counts.
					if (expired && reply !== undefined) onLateReply?.(reply);
					return client?.close();
				})
				.catch(() => {
					// Closing a late client is best effort.
				});
		}
	}

	getAudioOffActive(): boolean | undefined {
		const session = this.delaySession;
		const launched = pinnedLaunchedAudio();
		if (session?.confirmedStart !== false)
			return launched === undefined ? undefined : launched.asrc === NO_AUDIO_ID;
		const evidence = this.runtimeEvidence;
		if (evidence?.current() !== true || evidence.state !== "streaming")
			return undefined;
		// A frame without an id is of the stream the frames before it named.
		const streamId = evidence.attemptId ?? this.engineStreamId;
		if (session.authority && streamId !== this.boundStream?.id)
			return undefined;
		return evidence.audioOff ?? this.adoptedStreamAudio()?.off;
	}

	/**
	 * The launch record adopted for the running stream. Once a frame named that
	 * stream, a later frame of it may leave the id out.
	 */
	private adoptedStreamAudio() {
		const session = this.delaySession;
		const adopted = this.adoptedStream;
		return session !== undefined &&
			adopted?.session === session &&
			adopted.stream === this.engineStream
			? adopted.audio
			: undefined;
	}

	/**
	 * Whether the operator switched the running stream to silence. Only a record
	 * of this very stream counts: a marker another stream left behind does not.
	 */
	private silenceChosen(): boolean {
		const session = this.delaySession;
		const switched = this.switchedSilence;
		if (
			switched !== undefined &&
			switched.session === session &&
			switched.stream === this.engineStream
		)
			return switched.silenced;
		if (session?.confirmedStart !== false)
			return (
				this.pinnedStream?.token === launchedStreamToken() &&
				this.pinnedStream.stream === this.engineStream &&
				pinnedLaunchedAudio()?.audio_silenced === true
			);
		return this.adoptedStreamAudio()?.silenced === true;
	}

	/** Follow which engine stream a status frame of the current connection describes. */
	private noteEngineStream(
		event: Extract<EventParams, { type: "status" }>,
	): void {
		const id = event.stream_id ?? event.attempt_id;
		const replaced =
			(event.session_seq !== undefined &&
				this.engineStreamSeq !== undefined &&
				event.session_seq !== this.engineStreamSeq) ||
			(id !== undefined &&
				this.engineStreamId !== undefined &&
				id !== this.engineStreamId);
		const ended = event.state === "idle" && !event.streaming;
		if (replaced || (ended && this.engineStreamOpen)) {
			this.engineStream += 1;
			this.engineStreamOpen = false;
		}
		// What a replacement's frame leaves out is unknown, not the old stream's:
		// its id or number may follow later without being another stream.
		if (replaced || ended) {
			this.engineStreamSeq = undefined;
			this.engineStreamId = undefined;
		}
		if (!ended) {
			this.engineStreamSeq = event.session_seq ?? this.engineStreamSeq;
			this.engineStreamId = id ?? this.engineStreamId;
		}
		if (!event.streaming) return;
		const session = this.delaySession;
		const audio =
			id === undefined
				? undefined
				: session?.adoptedAudio?.find((record) => record.attemptId === id);
		if (session !== undefined && audio !== undefined)
			this.adoptedStream = { session, stream: this.engineStream, audio };
		if (this.engineStreamOpen) return;
		this.engineStreamOpen = true;
		// Only the first stream after a launch is the one it sent; a later one
		// on the same launch was started by something else.
		const token = launchedStreamToken();
		if (this.pinnedStream?.token !== token)
			this.pinnedStream = { token, stream: this.engineStream };
	}

	/** A person's press joining the running Stop. */
	upgradeBoundStop(deadline?: StopRequestDeadline): void {
		this.boundFlight?.upgrade(deadline);
	}

	/**
	 * Settle a Stop admitted on a peer that speaks lifecycle authority, from the
	 * facts fixed at its press. Undefined for a Stop admitted without it: the
	 * legacy route, whose own socket refuses a device-wide write to such a peer.
	 */
	settleStop(
		request: StopRequest,
		sweep: (released: boolean) => Promise<void>,
		deadline?: StopRequestDeadline,
	): Promise<void> | undefined {
		const { facts } = request;
		if (facts === undefined) return undefined;
		if (!facts.authority && !request.recoverAdmission) {
			if (!request.requireRelease) return undefined;
			return Promise.reject(new StreamStopUnconfirmed("release_unproven"));
		}
		// Read through the transport that dispatched the legacy Stop.
		if (request.recoverAdmission && facts.legacy?.settleAdmission)
			return facts.legacy.settleAdmission(request, sweep);
		return this.settleBoundStop(request, sweep, facts, deadline);
	}

	private settleBoundStop(
		request: StopRequest,
		sweep: (released: boolean) => Promise<void>,
		facts: StopFacts | undefined,
		deadline?: StopRequestDeadline,
	): Promise<void> | undefined {
		if (facts === undefined) return undefined;
		if (this.boundFlight !== undefined) return this.boundFlight.settled;
		const session = this.client;
		const observeOnly = request.observeOnly === true;
		if (!observeOnly) this.retireSessionObservers();
		const target = facts.target;
		const flight = settleBound(
			this.authorityIo(),
			facts,
			observeOnly,
			sweep,
			request,
			deadline,
		);
		const settled: Promise<void> = flight.settled
			.then(
				() => this.endFlight(target, undefined, observeOnly, session),
				(error: unknown) => {
					this.endFlight(target, error, observeOnly, session);
					throw error;
				},
			)
			.finally(() => {
				if (this.boundFlight?.settled === settled) this.boundFlight = undefined;
			});
		this.boundFlight = { settled, upgrade: flight.upgrade };
		return settled;
	}

	/** A Stop reply authorizes the local sweep, not vacancy after it. */
	async verifyLegacyStopAdmission(
		facts: StopFacts,
	): Promise<"confirmed" | "handback"> {
		if (facts.legacy === undefined) return "confirmed";
		let handback = false;
		await this.settleStop(
			{
				facts,
				observeOnly: true,
				recoverAdmission: true,
				noteAdmissionHandback: () => {
					handback = true;
				},
			},
			() => Promise.reject(new StreamStopUnconfirmed("local_cleanup_failed")),
		);
		return handback ? "handback" : "confirmed";
	}

	private endFlight(
		bound: BoundStream | undefined,
		error: unknown,
		observeOnly: boolean,
		session: CerastreamClient | undefined,
	): void {
		const lost = authorityLost(error);
		const over =
			error === undefined || error instanceof StreamReplacedDuringStop || lost;
		// Loss is not a new binding: an explicit retry may reconnect to the
		// original instance. Only release or a confirmed successor retires it.
		if (lost) this.peerAuthority = false;
		if (over && !lost && bound !== undefined && this.boundStream === bound)
			this.boundStream = undefined;
		if (over && observeOnly) this.retireSessionObservers();
		if (over || !observeOnly) this.closeSessionClient(session);
	}

	private authorityIo(): AuthorityIo {
		return {
			ownsTarget: (target) => this.boundStream === target,
			connect: () =>
				this.deps.connect({
					...this.deps.connectOptions,
					autoReconnect: false,
				}),
			schedule: this.deps.scheduleTimeout,
			cancel: this.deps.cancelTimeout,
			warn: (message, meta) => this.deps.logger.warn(message, meta),
			showsNoSession: (client, stillAsking) =>
				confirmedNoSession(client, stillAsking, (asked) =>
					this.confirmEngineIdleWithin(asked),
				),
		};
	}

	/**
	 * A wedged legacy engine shows the same empty snapshot as an idle one, so
	 * a handback check also needs a no-target Stop answered within
	 * LEGACY_IDLE_CONFIRM_MS. No answer leaves the Stop unproven.
	 */
	private async confirmEngineIdleWithin(
		client: CerastreamClient,
	): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				confirmEngineIdle(client).then((reply) => reply === "none"),
				new Promise<boolean>((resolve) => {
					timer = this.deps.scheduleTimeout(
						() => resolve(false),
						LEGACY_IDLE_CONFIRM_MS,
					);
				}),
			]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
		}
	}

	private stopOwnsAttempt(attemptId: string): boolean {
		return this.boundStream?.id === attemptId && this.boundStream.stopWritten;
	}

	private bindStream(
		client: CerastreamClient,
		id: string,
		adopted: boolean,
	): void {
		const instance = client.hello.instance_id;
		this.boundStream =
			instance === undefined
				? undefined
				: newBoundStream(instance, id, adopted);
	}

	private retireSessionObservers(): void {
		this.active = false;
		this.clearSessionScopedTelemetry();
		this.clearRecoveredEngineError();
		const subscription = this.subscription;
		subscription?.close();
		if (this.subscription === subscription) this.subscription = undefined;
	}

	private closeSessionClient(client: CerastreamClient | undefined): void {
		if (client !== undefined && this.client === client) this.client = undefined;
		void this.closeWithinDeadline(client);
	}

	async confirmStop(
		noteRetiring?: () => void,
		facts?: StopFacts,
		deadline?: StopRequestDeadline,
	): Promise<void> {
		const client = this.client;
		const subscription = this.subscription;
		this.delaySession = undefined;
		await this.stopOnFreshConnection(client, noteRetiring, facts, deadline);
		if (this.client === client) {
			this.client = undefined;
			this.active = false;
		}
		if (this.subscription === subscription) this.subscription = undefined;
		subscription?.close();
		this.clearSessionScopedTelemetry();
	}

	setBitrate(
		params: BitrateParams,
		mode: "live" | "preference" = this.client === undefined
			? "preference"
			: "live",
	): number | undefined | Promise<number | undefined> {
		const maxBr = validateBitrate(params);
		if (maxBr === undefined) return undefined;

		const config = this.deps.getConfig();
		if (mode === "preference") {
			this.persistBitrate(config, maxBr);
			noteBitratePreferenceWrite(config);
			this.lateCeiling = maxBr;
			if (this.ownsLaunchedSession()) this.sendLateCeiling();
			return maxBr;
		}
		const client = this.client;
		if (client === undefined) return undefined;
		const launch = launchedStreamToken();
		const preference = bitratePreferenceToken(config);
		const current = () =>
			this.client === client && launchedStreamToken() === launch;
		return this.enqueue(
			async () => {
				if (!current()) return undefined;
				let reply: Awaited<ReturnType<CerastreamClient["setBitrate"]>>;
				try {
					reply = await client.setBitrate({ max_bitrate: maxBr });
					this.confirmSchemaSocketContinuity(client);
				} catch (error) {
					this.handleOpFailure("set-bitrate", error, client);
					return undefined;
				}
				if (!current() || reply.bitrate_control === "source-fixed")
					return undefined;

				const applied = reply.applied.max_bitrate;
				followLiveAudio({ max_br: applied });
				if (
					this.deps.getConfig() !== config ||
					bitratePreferenceToken(config) !== preference
				)
					return undefined;
				this.persistBitrate(config, applied);
				return applied;
			},
			"save-bitrate",
			client,
		);
	}

	/** Sends it live, unless this session launched with it or a later save replaced it. */
	private sendLateCeiling(launched?: number): void {
		const ceiling = this.lateCeiling;
		this.lateCeiling = undefined;
		if (
			ceiling === undefined ||
			ceiling === launched ||
			ceiling !== this.deps.getConfig().max_br
		)
			return;
		// A failed request is the queue's to report; the limit stays saved.
		void Promise.resolve(this.setBitrate({ max_br: ceiling }, "live")).catch(
			() => undefined,
		);
	}

	private persistBitrate(config: RuntimeConfig, maxBr: number): void {
		const previous = config.max_br;
		try {
			config.max_br = maxBr;
			this.deps.saveConfig();
		} catch (err) {
			config.max_br = previous;
			this.deps.logger.error("cerastream: failed to set bitrate", { err });
			throw err;
		}
	}

	reloadConfig(): void {
		const client = this.client;
		if (!client) return;
		const launch = launchedStreamToken();
		const current = () =>
			this.client === client && launchedStreamToken() === launch;
		void this.enqueue(
			async () => {
				if (!current()) return;
				// A queued live bitrate write may have committed since reload was requested.
				const params = this.toReloadParams(
					{ ...this.deps.getConfig(), delay: this.runningDelay },
					client.hello.schema_version,
				);
				const { applied, bitrate_control } = await client.reloadConfig(params);
				this.confirmSchemaSocketContinuity(client);
				if (!current()) return;
				// cerastream applies the encoder ceiling and the failover policy; it
				// echoes balancer and SRT latency unapplied, and `applies` speaks only
				// for the audio backend.
				followLiveAudio({
					...(bitrate_control !== "encoder" ||
					applied.bitrate?.max_bitrate === undefined
						? {}
						: { max_br: applied.bitrate.max_bitrate }),
					...(applied.failover_rate_policy === undefined
						? {}
						: { failover_rate_policy: applied.failover_rate_policy }),
				});
			},
			"reload-config",
			client,
		);
	}

	onError(listener: BackendErrorListener): void {
		this.errorListeners.push(listener);
	}

	getTelemetry(): EngineTelemetry | null {
		return this.telemetry;
	}

	// `active_encode`, `bitrate` and `preview_encoder_realized` all describe a LIVE
	// session — what the engine is encoding, the rate its adaptive controller
	// settled on, and what the preview branch realized. None may outlive the
	// session: a retained `bitrate` renders a stopped stream under a live-looking
	// rate exactly as a retained `active_encode` renders it under a "Live" badge,
	// and a retained realized pair leaves a fallback reason on screen explaining a
	// stream that is no longer running. The store-and-forward report
	// (`buffering`, dated by `buffering_at`) is the session's too: a backlog of a
	// stream that stopped must not explain the next one's stall.
	private clearSessionScopedTelemetry(): void {
		this.audioMixInputs = undefined;
		// Which configured features the session went without is session news too.
		clearStartFeatureNotice(this.deps.bridge);
		this.runtimeEvidence = undefined;
		const previous = this.telemetry;
		if (previous === null) return;
		if (
			previous.active_encode === undefined &&
			previous.bitrate === undefined &&
			previous.preview_encoder_realized === undefined &&
			previous.buffering === undefined &&
			previous.buffering_at === undefined
		)
			return;
		const next = { ...previous };
		delete next.active_encode;
		delete next.bitrate;
		delete next.preview_encoder_realized;
		delete next.buffering;
		delete next.buffering_at;
		this.telemetry = next;
		this.deps.bridge.broadcastStatus();
	}

	async reconcileRuntimeState(): Promise<EngineRuntimeState> {
		const clientEpoch = this.clientEpoch;
		const session = this.client;
		const target = this.boundStream;
		const refusal = this.refusalEvidenceFence;
		const afterRefusal = refusal?.() === true;
		const existing = this.runtimeEvidence;
		// After refusal only qualified current-socket legacy Idle can use the cache.
		if (
			existing !== undefined &&
			this.client !== undefined &&
			existing.current() &&
			(existing.state !== "streaming" ||
				target === undefined ||
				existing.attemptId === undefined ||
				existing.attemptId === target.id) &&
			(!afterRefusal || (target === undefined && existing.state === "idle"))
		) {
			return existing.state;
		}
		if (afterRefusal && target === undefined) return "unknown";

		let client: CerastreamClient | undefined;
		let subscription: Subscription | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let resampleTimer: ReturnType<typeof setTimeout> | undefined;
		let acceptingEvents = true;
		let adopted = false;
		let disconnected: CerastreamConnectionError | undefined;
		const probeEpoch = ++this.probeEpoch;
		let adoptedEpoch = clientEpoch;
		const ownsSession = () =>
			client !== undefined &&
			this.client === client &&
			this.clientEpoch === adoptedEpoch;
		const observationOwner = currentRuntimeObservationOwner();
		const uncertainStatus = currentRuntimeObservationUncertainty();
		const silent = currentRuntimeObservationSilence();
		// Anything the engine sends on this subscription, owned or not, means it
		// was not silent.
		let heard = false;
		let timedOut = false;
		const ownsProbe = () =>
			observationOwner() &&
			this.probeEpoch === probeEpoch &&
			this.clientEpoch === clientEpoch &&
			(!afterRefusal ||
				(this.refusalEvidenceFence === refusal && refusal?.() === true));
		const targetLive = (status: Extract<EventParams, { type: "status" }>) =>
			status.stream_id === target?.id &&
			status.vacant === false &&
			status.state === "streaming" &&
			status.streaming &&
			status.snapshot === true &&
			status.capture_transition_active !== true &&
			status.active_encode?.pipeline_playing === true;
		const schemaAttempt = beginEngineSchemaObservation();
		try {
			client = await this.deps.connect({
				...this.deps.connectOptions,
				autoReconnect: false,
				requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
			});
			if (!ownsProbe()) {
				await client.close();
				return "unknown";
			}
			recordEngineSchemaSocket(client, schemaAttempt, this.deps.logger);
			const capabilities = await client.getCapabilities();
			if (!ownsProbe()) {
				await client.close();
				return "unknown";
			}
			const authority =
				capabilities.features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true;
			if (
				afterRefusal &&
				(!authority || client.hello.instance_id !== target?.instance)
			) {
				await client.close();
				return "unknown";
			}
			this.peerAuthority = authority && client.hello.instance_id !== undefined;
			// The first status subscription fixes this socket's mode.
			const snapshot = capabilities.features?.includes(STATUS_SNAPSHOT_FEATURE);
			let latestStatus: Extract<EventParams, { type: "status" }> | undefined;
			let openTransition: Extract<EventParams, { type: "status" }> | undefined;
			// Every frame read before adoption: an early one may be the only one
			// that names the stream.
			const probed: Array<Extract<EventParams, { type: "status" }>> = [];
			const observed = Promise.withResolvers<void>();
			const observe = (event: EventParams): void => {
				// Anything the engine sends here, owned or not, means it was not silent.
				heard = true;
				if (adopted) {
					if (ownsSession()) {
						if (this.active && event.type === "status")
							this.confirmSchemaSocketContinuity(probeClient);
						this.handleEvent(event, ownsSession);
					}
					return;
				}
				if (!ownsProbe() || event.type !== "status") return;
				if (!acceptingEvents) {
					// Too late to answer this read, but still another session's status.
					if (
						!authority &&
						latestStatus === undefined &&
						(event.state !== "idle" || event.streaming)
					)
						uncertainStatus();
					return;
				}
				if (authority && this.boundStream === target)
					noteBoundStreamOwner(target, event);
				// A later frame in the same read can withdraw the first proof.
				latestStatus = event;
				if (!afterRefusal) probed.push(event);
				if (afterRefusal && event.vacant !== true && !targetLive(event)) return;
				// A socket read can deliver several frames before the waiter resumes.
				// The temporary subscription observes; only settlement can publish.
				// Only Idle or a reported encode decides whether a capture transition is open.
				if (event.state === "idle" || event.active_encode !== undefined)
					openTransition =
						event.active_encode?.capture?.transition === undefined
							? undefined
							: event;
				observed.resolve();
			};
			const authorityStatus = {
				topics: ["status"],
				snapshot: true,
				authority: true,
			} satisfies Parameters<CerastreamClient["subscribeEvents"]>[0];
			const probeClient = client;
			const statusEvidenceAttempt = beginEngineSchemaObservation();
			const ask = () => probeClient.subscribeEvents(authorityStatus, observe);
			subscription = await (afterRefusal
				? ask()
				: client.subscribeEvents(
						{
							topics: ["status", "config-change"],
							...(snapshot ? { snapshot: true } : {}),
						},
						observe,
						{
							onDisconnect: (error) => {
								disconnected = error;
								// This session's answers came over the lost connection.
								if (adopted && ownsSession()) this.runtimeEvidence = undefined;
								if (
									(adopted && ownsSession() && this.active) ||
									(!adopted && acceptingEvents && ownsProbe())
								)
									noteEngineSchemaLoss(probeClient, error);
							},
						},
					));
			if (!ownsProbe()) {
				subscription.close();
				await client.close();
				return "unknown";
			}
			timer = this.deps.scheduleTimeout(() => {
				timedOut = true;
				acceptingEvents = false;
				observed.resolve();
			}, ENGINE_STATE_RECONCILE_TIMEOUT);
			// A producing sample can change without an authority edge. Same-mode
			// subscribe asks for a new sampled cut on this one read-only connection.
			const resample = () => {
				resampleTimer = this.deps.scheduleTimeout(() => {
					if (!acceptingEvents || !ownsProbe()) return;
					subscription?.close();
					void ask().then(
						(next) => {
							if (!acceptingEvents || !ownsProbe()) next.close();
							else {
								subscription = next;
								resample();
							}
						},
						() => observed.resolve(),
					);
				}, ENGINE_STATE_RECONCILE_TIMEOUT / 5);
			};
			if (afterRefusal) resample();
			await observed.promise;
			acceptingEvents = false;
			const status = latestStatus;
			if (afterRefusal) {
				// A refusal probe is read-only. Vacancy goes to the usual release
				// owner; a different stream cannot satisfy this owner's live fence.
				await client.close();
				if (!ownsProbe() || status === undefined || !targetLive(status))
					return "unknown";
				this.refusalEvidenceFence = undefined;
				this.runtimeEvidence = {
					state: "streaming",
					pipelinePlaying: true,
					attemptId: status.stream_id,
					audioOff: audioOffFromStatus(status.audio_launch),
					current: () =>
						this.clientEpoch === clientEpoch &&
						this.client === session &&
						this.boundStream === target,
				};
				return "streaming";
			}
			const classified =
				status === undefined
					? "unknown"
					: classifyRuntimeState(status.state, status.streaming);
			// On an authority peer only a vacant frame is Idle evidence.
			const runtimeState =
				authority && classified === "idle" && status?.vacant !== true
					? "unknown"
					: classified;
			if (ownsProbe() && status !== undefined && runtimeState === "unknown")
				uncertainStatus();
			const stillSilent = () => !heard && ownsProbe();
			// On an authority peer silence is never vacancy: only the release
			// observer's vacant frame may settle the slot.
			if (!authority && status === undefined && timedOut && stillSilent()) {
				const reply = await askEngineSession(client);
				if (
					silenceShowsNoSession(reply, client.hello.schema_version) &&
					stillSilent()
				)
					silent(reply === "none" ? "empty_snapshot" : "no_report");
				else if (reply === "session" && ownsProbe()) uncertainStatus();
			}
			// A Stop settling a binding keeps it: a probe never adopts over it.
			const settling = this.boundFlight !== undefined;
			if (
				ownsProbe() &&
				!settling &&
				authority &&
				status?.state === "stopping"
			) {
				const instance = client.hello.instance_id;
				const quarantined =
					quarantineTarget(instance, status) ??
					(await this.readQuarantinedOwner(instance));
				if (quarantined !== undefined && ownsProbe()) {
					uncertainStatus();
					reportRuntimeQuarantine(quarantined);
					subscription?.close();
					await client.close();
					return "unknown";
				}
			}
			if (
				ownsProbe() &&
				!settling &&
				status !== undefined &&
				runtimeState === "streaming"
			) {
				// Lost since it answered: no session to adopt and no current answer,
				// but the engine may still run the stream it reported.
				if (disconnected !== undefined) {
					uncertainStatus();
					throw disconnected;
				}
				beginCapabilitiesEpoch();
				confirmEngineSchemaSession(
					client,
					statusEvidenceAttempt,
					this.deps.logger,
				);
				this.client = client;
				adoptedEpoch = ++this.clientEpoch;
				const marker = readArmedStreamMarker();
				const launched = pinnedLaunchedAudio();
				this.delaySession = {
					epoch: adoptedEpoch,
					authority,
					confirmedStart: false,
					adoptedAudio: [
						...adoptedAudio(launched?.engineAttemptId, launched),
						...(marker !== undefined &&
						marker.bootId === defaultArmedStreamMarkerDeps.readBootId()
							? adoptedAudio(marker.engineAttemptId, marker.config)
							: []),
					],
				};
				this.subscription = subscription;
				this.active = true;
				this.runningDelay = (
					launched ??
					marker?.config ??
					this.deps.getConfig()
				).delay;
				adopted = true;
				this.boundStream = undefined;
				if (authority && status.stream_id !== undefined) {
					this.bindStream(client, status.stream_id, true);
					this.receiptStream = capabilities.features?.includes(
						CHANGE_RECEIPT_FEATURE,
					)
						? this.boundStream
						: undefined;
				}
				reportRuntimeAdoption(this.boundStream);
				// In the order read. A later bare heartbeat must not erase an open
				// transition edge; any other earlier frame only says which stream it is of.
				for (const frame of probed) {
					if (frame === status || frame === openTransition)
						this.handleEvent(frame, ownsSession);
					else this.noteEngineStream(frame);
				}
				return runtimeState;
			}
			if (ownsProbe() && !settling && authority && status !== undefined) {
				if (runtimeState === "idle") this.boundStream = undefined;
				else if (
					status.stream_id !== undefined &&
					this.boundStream?.id !== status.stream_id
				)
					this.bindStream(client, status.stream_id, true);
			}
			subscription?.close();
			await client.close();
			if (!ownsProbe()) return "unknown";
			if (runtimeState === "idle") this.clearSessionScopedTelemetry();
			return runtimeState;
		} catch (error) {
			acceptingEvents = false;
			if (ownsProbe()) noteEngineSchemaLoss(client ?? schemaAttempt, error);
			reportEngineControlLoss(error, {
				site: "runtime-state",
				current: ownsProbe,
			});
			subscription?.close();
			await client?.close();
			this.deps.logger.debug("cerastream: runtime-state query unresolved", {
				error,
			});
			return "unknown";
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
			if (resampleTimer !== undefined) this.deps.cancelTimeout(resampleTimer);
		}
	}

	private async readQuarantinedOwner(
		instance: string | undefined,
	): Promise<BoundStream | undefined> {
		if (instance === undefined) return;
		const observed = Promise.withResolvers<BoundStream | undefined>();
		const timeout = this.deps.scheduleTimeout(
			() => observed.resolve(undefined),
			ENGINE_STATE_RECONCILE_TIMEOUT,
		);
		let client: CerastreamClient | undefined;
		let subscription: Subscription | undefined;
		try {
			client = await this.deps.connect({
				...this.deps.connectOptions,
				autoReconnect: false,
				requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
			});
			if (
				client.hello.instance_id !== instance ||
				!(await speaksAuthority(client))
			)
				return;
			subscription = await client.subscribeEvents(
				{ topics: ["status"], snapshot: true, authority: true },
				(frame) => {
					if (frame.type === "status" && frame.snapshot === true)
						observed.resolve(quarantineTarget(instance, frame));
				},
				{ onDisconnect: () => observed.resolve(undefined) },
			);
			return await observed.promise;
		} catch {
			return undefined;
		} finally {
			this.deps.cancelTimeout(timeout);
			subscription?.close();
			await client?.close().catch(() => undefined);
		}
	}

	/**
	 * Connect, run the `hello` handshake, and disconnect — a cheap startup probe
	 * of engine compatibility independent of any stream. The engine is a
	 * systemd-owned service, so `close()` only drops our connection; it never
	 * spawns or stops the engine. A protocol-major mismatch surfaces here as
	 * `protocol_incompatible` instead of waiting for the first stream to fail.
	 */
	async probeEngine(transportOnly = false): Promise<EngineProbe> {
		let client: CerastreamClient | undefined;
		const schemaAttempt = beginEngineSchemaObservation();
		try {
			client = await this.deps.connect(this.deps.connectOptions);
			const hello = client.hello;
			observeEngineHello(this.deps.logger, hello, schemaAttempt);
			return {
				status: "compatible",
				protocol: hello.protocol,
				engineVersion: hello.engine_version,
				schemaVersion: hello.schema_version,
			};
		} catch (err) {
			const probe: EngineProbe =
				transportOnly && !isEngineControlLoss(err)
					? { status: "error", detail: probeErrorMessage(err) }
					: classifyEngineProbeError(err);
			// Only a probe that found no engine re-arms the skew warning; an
			// inconclusive one (the monitor treats it as reachable) keeps it.
			if (probe.status === "unreachable")
				noteEngineSchemaLoss(client ?? schemaAttempt, err);
			return probe;
		} finally {
			try {
				await client?.close();
			} catch {
				// Best-effort disconnect of a probe connection; never respawns the engine.
			}
		}
	}

	// ---- additive cerastream-only RPC passthroughs (NOT on the frozen seam) ----

	async switchInput(params: SwitchInputParams): Promise<SwitchInputResult> {
		return this.withSessionClient("switch-input", (client) =>
			client.switchInput(params),
		);
	}

	async listDevices(params?: ListDevicesParams): Promise<ListDevicesResult> {
		return this.withSessionClient("list-devices", (client) =>
			client.listDevices(params),
		);
	}

	async listSwitchTargets(): Promise<ListSwitchTargetsResult | undefined> {
		try {
			return await this.withSessionClient("list-switch-targets", (client) =>
				client.listSwitchTargets(),
			);
		} catch (error) {
			if (error instanceof CerastreamRpcError && error.code === -32601)
				return undefined;
			throw error;
		}
	}

	/** Refresh unknown clear authorization through the current session client only. */
	async refreshCapabilities(): Promise<void> {
		const client = this.client;
		if (client === undefined || getCurrentCapabilities() !== undefined) return;
		await refreshCapabilitiesFromClient(
			client,
			(error) => this.noteConnectionLoss(client, error, "get-capabilities"),
			() => this.confirmSchemaSocketContinuity(client),
		);
	}

	changeReceiptKey(attemptId: string): ChangeReceiptKey | undefined {
		const bound = this.boundStream;
		if (bound === undefined || bound !== this.receiptStream) return undefined;
		return {
			instance_id: bound.instance,
			stream_id: bound.id,
			attempt_id: attemptId,
		};
	}

	async changeConfig(
		requested: ChangeConfigParams,
		clearComposition = false,
		attemptId?: string,
		/** False once CeraUI gave the attempt up; checked right before the write. */
		current?: () => boolean,
		dispatchReceipt?: (key: ChangeReceiptKey) => void,
	): Promise<(ChangeConfigResult & { legacyReply?: true }) | undefined> {
		const params =
			requested.pipeline === undefined
				? requested
				: this.toEngineSource(requested, requested.pipeline);
		const bound = this.boundStream;
		const receipt =
			dispatchReceipt === undefined || attemptId === undefined
				? undefined
				: this.changeReceiptKey(attemptId);
		if (dispatchReceipt !== undefined && receipt === undefined)
			throw new CerastreamConnectionError(
				"prepared Apply lost its stream binding",
				undefined,
				"lost",
			);
		const session = this.client;
		const epoch = this.clientEpoch;
		const ownsSession = () =>
			this.client === session &&
			this.clientEpoch === epoch &&
			this.boundStream === bound;
		// Preserve composition-only raw dispatch; nullable capture selectors need client validation.
		const send = async (
			client: CerastreamClient,
			sent: ChangeConfigParams,
		): Promise<ChangeConfigResult> => {
			const beforeDispatch = this.runtimeEvidence;
			try {
				if (
					!clearComposition ||
					sent.input_mode === null ||
					sent.input_id === null
				)
					return await client.changeConfig(
						clearComposition ? { ...sent, composition: null } : sent,
					);
				return changeConfigResultSchema.parse(
					await asRawRequestClient(client, "change-config").rawRequest(
						"change-config",
						{ ...sent, composition: null },
					),
				);
			} catch (error) {
				// Invalidate the refused request's evidence before handing it back,
				// not a replacement session or a timed-out attempt.
				if (
					error instanceof CerastreamRpcError &&
					error.dataCode === "cerastream.state.not_streaming" &&
					current?.() !== false &&
					ownsSession()
				) {
					const observed = this.runtimeEvidence;
					// Status can be delivered before the reply's rejection resumes.
					// Keep only a new legacy Idle witnessed on this session.
					if (
						bound !== undefined ||
						client !== session ||
						this.authorityPeer() ||
						observed === beforeDispatch ||
						observed?.state !== "idle" ||
						!observed.current()
					) {
						this.runtimeEvidence = undefined;
					}
					this.refusalEvidenceFence = ownsSession;
				}
				throw error;
			}
		};
		if (bound === undefined)
			return this.withSessionClient("change-config", async (client) => {
				const result = await send(client, params);
				if (result.phase === "applying") return undefined;
				if (!this.authorityPeer()) {
					this.deps.onConfigChangePhase?.(
						{
							attemptId: result.attempt_id,
							phase: result.phase,
							...(result.reason === undefined ? {} : { reason: result.reason }),
							legacyEpoch: epoch,
						},
						ownsSession,
					);
				}
				return { ...result, legacyReply: true };
			});
		// A change to a stream bound under lifecycle authority names that stream and
		// its attempt, and is answered on its own connection bounded by the change's
		// own deadline: neither the SDK's default request timer nor a Stop that
		// closes the session socket ends its receipt.
		const client = await this.deps.connect({
			...this.deps.connectOptions,
			autoReconnect: false,
			requestTimeoutMs: RECONFIGURE_DEADLINE_MS,
		});
		try {
			if (client.hello.instance_id !== bound.instance)
				throw new CerastreamConnectionError(
					"engine instance changed",
					undefined,
					"lost",
				);
			// Opening this connection can outlast the change's own deadline.
			if (current?.() === false) throw new Error("change_attempt_abandoned");
			if (receipt !== undefined) dispatchReceipt?.(receipt);
			const result = await send(client, {
				...params,
				stream_id: bound.id,
				...(attemptId === undefined ? {} : { attempt_id: attemptId }),
				...(receipt === undefined ? {} : { receipt: true }),
			});
			// JSON-RPC's exchange ID is not the nested producer transaction ID.
			if (result.attempt_id !== attemptId || result.phase === "applying")
				return undefined;
			return result;
		} finally {
			void this.closeWithinDeadline(client);
		}
	}

	/**
	 * Device snapshot for the device registry (Todo 17). Returns the engine's
	 * `list-devices` result ONLY while a control client is live (a stream session
	 * holds the connection); returns `null` when idle so the registry falls back
	 * to its local v4l2 scan. Never opens a connection of its own — no per-poll
	 * connect churn — and never throws (a failed call degrades to `null`).
	 */
	async listDevicesIfActive(): Promise<ListDevicesResult | null> {
		const client = this.client;
		if (!client) return null;
		try {
			const devices = await client.listDevices();
			this.confirmSchemaSocketContinuity(client);
			return devices;
		} catch (err) {
			this.deps.logger.debug("cerastream: registry listDevices failed", {
				err,
			});
			// `devices.ts` re-polls this every couple of seconds for the whole
			// session, so it is the first call to touch a dead control connection —
			// which makes detection proactive with no watchdog timer to mis-fire.
			this.noteConnectionLoss(client, err, "list-devices-poll");
			return null;
		}
	}

	// `switch-audio` is an additive Phase-1.5 method kept OUT of the binding's
	// frozen V1 `requestSchemas`, so the typed client exposes no `switchAudio()`.
	// Dispatch it through the client's raw JSON-RPC primitive, validating both
	// ends with the bindings' exported schemas so the call stays contract-safe.
	async switchAudio(params: SwitchAudioParams): Promise<SwitchAudioResult> {
		const parsed = switchAudioParamsSchema.parse(params);
		const client = this.client;
		const session = this.delaySession;
		const stream = this.engineStream;
		const request = ++this.switchRequests;
		const raw = await this.withSessionClient("switch-audio", (client) =>
			asRawRequestClient(client, "switch-audio").rawRequest(
				"switch-audio",
				parsed,
			),
		);
		const result = switchAudioResultSchema.parse(raw);
		// An answer for a stream that has since ended, or one overtaken by a
		// later switch, describes nothing that runs now.
		if (
			this.client === client &&
			this.delaySession === session &&
			this.engineStream === stream &&
			request > this.switchAnswered
		) {
			this.switchAnswered = request;
			const silenced = result.active_audio_input === AUDIO_SILENCE_LEG_ID;
			this.switchedSilence = { session, stream, silenced };
			followLiveAudio({ audio_silenced: silenced });
		}
		return result;
	}

	getAudioMixInputs():
		| readonly (AudioInputConfig & { id: string })[]
		| undefined {
		return this.active && this.client && this.telemetry?.streaming !== false
			? this.audioMixInputs
			: undefined;
	}

	async setAudioMix(params: SetAudioMixParams): Promise<SetAudioMixResult> {
		const inputs = this.audioMixInputs;
		const result = await this.withSessionClient("set-audio-mix", (client) =>
			client.setAudioMix(params),
		);
		if (inputs !== undefined && this.audioMixInputs === inputs) {
			for (const applied of result.inputs) {
				const input = inputs.find(
					(input) => input.input_id === applied.input_id,
				);
				if (input) Object.assign(input, applied);
			}
			followLiveAudio({
				audio_inputs: inputs.map(
					({ id, tracks, gain_db = 0, mute = false, delay_ms = 0 }) => ({
						id,
						tracks,
						gain_db,
						mute,
						delay_ms,
					}),
				),
			});
		}
		return result;
	}

	/**
	 * Apply a live audio delay and answer what the engine applied to the running
	 * stream. An unsigned reply may be an echo from a peer without a graph.
	 * Only the signed applied value from the still-owned scoped graph counts.
	 */
	async reloadAudioDelay(
		delayMs: number,
		ownsLifecycle: () => boolean = () => true,
	): Promise<{ delay_ms: number } | { error: ReloadAudioDelayError }> {
		const client = this.client;
		const session = this.delaySession;
		const bound = this.boundStream;
		const launch = launchedStreamToken();
		const current = () =>
			ownsLifecycle() &&
			this.active &&
			this.boundFlight === undefined &&
			this.delaySession === session &&
			this.client === client &&
			this.boundStream === bound &&
			launchedStreamToken() === launch;
		// A binding must agree with what this session's own peer negotiated.
		if (
			client === undefined ||
			session?.epoch !== this.clientEpoch ||
			session.authority !== (bound !== undefined) ||
			!current()
		)
			return { error: RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED };
		if (bound === undefined) {
			if (delayMs < 0) {
				this.deps.logger.info(
					"cerastream: engine applies no negative live audio delay; nothing sent",
					{ requested: delayMs },
				);
				return { error: RELOAD_AUDIO_DELAY_ERRORS.NEGATIVE_NEXT_START_ONLY };
			}
			return { error: RELOAD_AUDIO_DELAY_ERRORS.LIVE_NEXT_START_ONLY };
		}
		const reply = await this.reloadScopedAudioDelay({
			bound,
			delayMs,
			current,
		});
		const applied =
			reply?.live === "applied"
				? reply.applied.audio?.delay_ms_signed
				: undefined;
		if (applied === undefined || !current())
			return { error: RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED };
		this.runningDelay = applied;
		followLiveAudio({ delay: applied });
		return { delay_ms: applied };
	}

	private async reloadScopedAudioDelay(target: {
		readonly bound: BoundStream;
		readonly delayMs: number;
		readonly current: () => boolean;
	}) {
		const client = await this.deps.connect({
			...this.deps.connectOptions,
			autoReconnect: false,
			requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
		});
		try {
			if (
				client.hello.instance_id !== target.bound.instance ||
				!target.current()
			)
				return undefined;
			return await reloadAfterPlaybackProof(
				client,
				{ streamId: target.bound.id, delayMs: target.delayMs },
				target.current,
			);
		} finally {
			await client.close();
		}
	}

	/** Test seam: resolve once every queued IPC op has settled. */
	async settle(): Promise<void> {
		await Promise.all([this.queue, this.interrupt]);
	}

	/** Bridge one engine event onto notifications / telemetry / status. */
	handleEvent(event: EventParams, current: () => boolean = () => true): void {
		switch (event.type) {
			case "error":
				this.handleErrorEvent(event, current);
				break;
			case "srt-stats":
				this.telemetry = {
					...this.telemetry,
					srt: {
						rtt_ms: event.rtt_ms,
						send_buffer: event.send_buffer,
						pkt_loss: event.pkt_loss,
					},
				};
				this.deps.bridge.broadcastStatus();
				break;
			case "bitrate":
				this.telemetry = {
					...this.telemetry,
					bitrate: { current: event.current_bitrate, max: event.max_bitrate },
				};
				this.deps.bridge.broadcastStatus();
				break;
			case "status": {
				if (event.state === "idle" && event.streaming === false)
					this.launchedSessionCurrent = undefined;
				const classified = classifyRuntimeState(event.state, event.streaming);
				const authority = this.authorityPeer();
				if (authority && current())
					noteBoundStreamOwner(this.boundStream, event);
				const previous = this.runtimeEvidence;
				if (current()) this.noteEngineStream(event);
				const legacyUnproven =
					!authority &&
					this.refusalEvidenceFence?.() === true &&
					classified !== "idle";
				// A cached lifecycle snapshot is not an encode sample. A bare frame
				// does not renew positive proof or erase a recent explicit refusal.
				const pipelinePlaying =
					(event.snapshot === true
						? undefined
						: event.active_encode?.pipeline_playing) ??
					(event.streaming &&
					previous?.current() &&
					previous.pipelinePlaying === false
						? false
						: undefined);
				this.runtimeEvidence = {
					// On an authority peer an ordinary Idle (EOS) is not evidence the device is free.
					state:
						legacyUnproven ||
						(authority && classified === "idle" && event.vacant !== true)
							? "unknown"
							: classified,
					pipelinePlaying,
					attemptId: event.stream_id ?? event.attempt_id,
					audioOff: audioOffFromStatus(event.audio_launch),
					current,
				};
				if (!legacyUnproven) this.deps.onEngineStatus?.(event, current);
				const capture = event.active_encode?.capture;
				const activeInput = event.active_encode?.active_input;
				if (engineAdvertises("capture-standby")) {
					void import("./capture-resilience.ts").then(
						({ noteCaptureStatus }) => {
							if (current())
								noteCaptureStatus(capture, event.state !== "idle", activeInput);
						},
					);
				}
				// setConfig persists the policy without a transaction. The next engine
				// heartbeat is the read-side commit point for a live, feature-gated reload.
				if (
					event.streaming &&
					engineAdvertises("failover-rate-policy") &&
					capture !== undefined
				) {
					const selected = this.deps.getConfig().failover_rate_policy;
					if (selected === capture.failover_rate_policy)
						this.lastPolicyReloadRequested = undefined;
					else if (
						selected !== undefined &&
						selected !== this.lastPolicyReloadRequested
					) {
						this.lastPolicyReloadRequested = selected;
						this.reloadConfig();
					}
				}
				if (
					classifyRuntimeState(event.state, event.streaming) === "streaming"
				) {
					this.clearRecoveredEngineErrorIfSelected();
				}
				const buffering = extractBufferingStatus(event);
				const activeEncode = extractActiveEncode(event);
				// A partial mid-stream frame keeps the last known encode, but an
				// engine reporting it is NOT streaming cannot have a live one — so
				// that retention stops at the session boundary instead of outliving it.
				const retainedEncode = event.streaming
					? this.telemetry?.active_encode
					: undefined;
				const nextEncode = activeEncode ?? retainedEncode;
				// The adaptive bitrate reading is session-scoped for the same reason:
				// the engine sends no farewell `bitrate` event, so an idle status frame
				// is the only signal that the last applied rate is now history.
				const nextBitrate = event.streaming
					? this.telemetry?.bitrate
					: undefined;
				// The realized preview encoder follows `active_encode` exactly: kept
				// across a partial mid-stream frame, retired the moment the engine says
				// it is not streaming — so a fallback reason never explains a stream
				// that has already stopped.
				const realizedPreview = extractPreviewEncoderRealized(event);
				const retainedPreview = event.streaming
					? this.telemetry?.preview_encoder_realized
					: undefined;
				const nextPreview = realizedPreview ?? retainedPreview;
				const carried = { ...this.telemetry };
				delete carried.active_encode;
				delete carried.bitrate;
				delete carried.preview_encoder_realized;
				// Store and forward describes this session's output: it ends with
				// the session, and `buffering_at` dates the report it came in, so
				// health can tell a current backlog from an old one.
				if (!event.streaming) {
					delete carried.buffering;
					delete carried.buffering_at;
				}
				this.telemetry = {
					...carried,
					state: event.state,
					streaming: event.streaming,
					...(event.active_input ? { active_input: event.active_input } : {}),
					// Monotonic, so a wall-clock step cannot make an old report
					// look current.
					...(buffering && event.streaming
						? { buffering, buffering_at: performance.now() }
						: {}),
					...(nextEncode ? { active_encode: nextEncode } : {}),
					...(nextBitrate ? { bitrate: nextBitrate } : {}),
					...(nextPreview ? { preview_encoder_realized: nextPreview } : {}),
				};
				void import("./audio-source-silence.ts").then(
					({ noteAudioSourceStatus }) => {
						if (current())
							noteAudioSourceStatus(
								classified === "streaming" ? event : undefined,
								{
									capture: capture?.state,
									silenceChosen: this.silenceChosen(),
									stream: this.engineStream,
								},
							);
					},
				);
				this.deps.bridge.broadcastStatus();
				if (buffering) this.deps.bridge.broadcastBuffering(buffering);
				break;
			}
			case "switch":
				this.telemetry = {
					...this.telemetry,
					active_input: event.active_input,
				};
				this.deps.bridge.broadcastStatus();
				break;
			case "device":
				this.deps.bridge.broadcastStatus();
				break;
			case "config-change": {
				// The BUS, not the RPC reply, is what settles a transaction whose
				// engine escalates and exits: the reply then rejects on a dead socket
				// and would otherwise leave the UI stuck in `applying`.
				const phase = {
					attemptId: event.attempt_id,
					phase: event.phase,
					...(event.reason === undefined ? {} : { reason: event.reason }),
				};
				if (!this.authorityPeer())
					this.deps.onConfigChangePhase?.(
						{ ...phase, legacyEpoch: this.clientEpoch },
						current,
					);
				else this.deps.onConfigChangePhase?.(phase);
				break;
			}
			case "preview":
				break;
		}
	}

	private handleErrorEvent(
		event: RuntimeErrorEvent,
		current: () => boolean = () => true,
	): void {
		if (event.code === PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR && current())
			this.deps.onCaptureError?.(event.capture_cause);
		const structuredCaptureError =
			event.code === PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR &&
			engineAdvertises("capture-standby");
		if (!structuredCaptureError) this.noteDegradedSelectedCapture(event);
		const resolved = resolveCerastreamError(
			event.code,
			event.source,
			event.reason,
		);
		const suppressed =
			resolved.suppressIfSrtlaNotified &&
			this.deps.bridge.notificationExists("srtla");
		if (!suppressed && !structuredCaptureError) {
			const pageText: [authedOnly?: boolean, key?: string] =
				resolved.key === undefined ? [] : [true, resolved.key];
			this.deps.bridge.notify(
				resolved.channel,
				"error",
				resolved.message,
				5,
				true,
				true,
				...pageText,
			);
			this.standingEngineError = resolved;
			this.standingEngineErrorSelected = event.selected === true;
		}

		const raw = `cerastream ${event.source} error [${event.code}]${
			event.reason ? `: ${event.reason}` : ""
		}`;
		for (const listener of this.errorListeners) listener(raw);
	}

	/**
	 * Retract a standing engine error the current session boundary falsifies.
	 *
	 * `capture_video_error` claims the capture card failed and that no restart is
	 * scheduled — a claim about ONE session. Two engine-authored events prove it is
	 * history, and neither is a timer: a concordant `streaming` status frame (the
	 * engine is delivering video right now), and the start of a NEW session (which
	 * must not inherit the previous one's failure — the same session-boundary rule
	 * `active_encode` follows). Codes whose recovery signal has not been
	 * established are deliberately absent from the table and stay latched.
	 */
	private clearRecoveredEngineError(): void {
		// The degraded-selected snapshot describes the SAME session this boundary
		// falsifies, so it retracts HERE and nowhere else — it deliberately has no
		// clearing path of its own to drift from this one. It is dropped ahead of
		// the standing-error gate rather than behind it because the `cerastream`
		// notification slot is SHARED: a later unrelated error occupying it would
		// otherwise return early and latch a capture claim the boundary disproved.
		clearSelectedCaptureDegraded();
		const standing = this.standingEngineError;
		if (standing === undefined) return;
		if (!ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION.has(standing.code)) return;
		this.standingEngineError = undefined;
		this.standingEngineErrorSelected = false;
		this.deps.bridge.removeNotification(standing.channel);
	}

	/**
	 * The narrow half of the boundary above: called on every `streaming`
	 * status heartbeat rather than only at start/stop, so it must NOT clear a
	 * standing error the heartbeat cannot falsify. A composition SECONDARY (or
	 * any other non-selected) leg's `capture_video_error` carries no `selected`
	 * flag, and the primary streaming healthily is not evidence about it — the
	 * secondary can be permanently missing from a session that is, by every
	 * other measure, healthy. `start()` and `stop()` keep calling the
	 * unconditional `clearRecoveredEngineError` directly: a new attempt or an
	 * explicit stop ends ANY standing claim, selected or not, which is a
	 * session-boundary reset, not a recovery proof.
	 *
	 * The gate is deliberately NOT "was the LATEST error selected" — that
	 * conflates two different questions. `standingEngineErrorSelected` only
	 * tracks the CURRENT standing error's own flag, so once a later, unrelated
	 * error (e.g. `srt_connection_lost`) takes the shared `cerastream`
	 * notification slot, that new error is (correctly) unselected too, and the
	 * naive check would block the clear for a claim that no longer describes
	 * anything the snapshot latched on. The real question is "is the standing
	 * error STILL the SAME capture claim the snapshot latched for" — i.e. does
	 * the slot still name `capture_video_error` at all. Only THAT case (still
	 * capture_video_error, still not selected — a composition secondary that
	 * has not recovered) blocks the clear; a slot that has moved on to any
	 * other code falls through to `clearRecoveredEngineError()`, whose own
	 * first line unconditionally drops the stale capture-degraded snapshot
	 * ahead of the (unrelated) standing-error membership check.
	 */
	private clearRecoveredEngineErrorIfSelected(): void {
		const standing = this.standingEngineError;
		const standingIsUnrecoveredCaptureLeg =
			standing?.code === PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR &&
			!this.standingEngineErrorSelected;
		if (standingIsUnrecoveredCaptureLeg) return;
		this.clearRecoveredEngineError();
	}

	/**
	 * Record that the OPERATOR'S OWN selected capture leg came up degraded.
	 *
	 * `capture_degraded` is not a wire event: cerastream reports this as the
	 * EXISTING `capture_video_error` additionally carrying `selected: true`, so
	 * that pair is the whole signal and no other code may raise it. Scoping it to
	 * the one code in {@link ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION} is what
	 * makes the retraction above sufficient — a code with no established recovery
	 * signal would latch forever.
	 */
	private noteDegradedSelectedCapture(event: RuntimeErrorEvent): void {
		if (event.code !== PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR) return;
		if (event.selected !== true) return;
		const config = this.deps.getConfig();
		noteSelectedCaptureDegraded({
			sourceId: config.selected_video_input ?? config.source,
			stableId: config.source_stable_id,
			state: {
				code: event.code,
				...(event.reason === undefined ? {} : { reason: event.reason }),
			},
		});
	}

	private enqueue<T>(
		op: () => Promise<T>,
		label: string,
		client?: CerastreamClient,
	): Promise<T> {
		const operation = this.queue.then(op);
		this.queue = operation.then(
			() => undefined,
			(err) => this.handleOpFailure(label, err, client),
		);
		return operation;
	}

	private handleOpFailure(
		label: string,
		err: unknown,
		client: CerastreamClient | undefined = this.client,
	): void {
		this.deps.logger.error(`cerastream: ${label} failed`, { err });
		if (label === "start") {
			this.active = false;
			this.client = undefined;
			this.subscription = undefined;
			return;
		}
		this.noteConnectionLoss(client, err, label);
	}

	/**
	 * Run one session-scoped RPC and, when it fails because the control
	 * connection is gone, retire the session before re-throwing. The caller still
	 * sees its original error — this only adds the state change that was missing.
	 */
	private async withSessionClient<Result>(
		site: string,
		op: (client: CerastreamClient) => Promise<Result>,
	): Promise<Result> {
		const client = this.requireClient();
		try {
			const result = await op(client);
			this.confirmSchemaSocketContinuity(client);
			return result;
		} catch (error) {
			this.noteConnectionLoss(client, error, site);
			throw error;
		}
	}

	private confirmSchemaSocketContinuity(client: CerastreamClient): void {
		if (!this.active || this.client !== client) return;
		confirmEngineSchemaSession(client);
	}

	/**
	 * Act on PROOF that the session's control connection is dead — a
	 * `CerastreamConnectionError` raised by the client we are still holding for a
	 * session we still believe is active. Anything else (an engine RPC error, a
	 * request timeout, a rejection from an already-superseded client, a rejection
	 * during our own `stop()`) is deliberately NOT proof and is ignored.
	 *
	 * The dead client is dropped FIRST: `this.client !== undefined` is what
	 * `reconcileRuntimeState()` trusts as evidence of a live session, so leaving
	 * it in place is exactly how a phantom "streaming" state kept re-affirming
	 * itself from stale telemetry. Dropping it also makes the next reconcile do a
	 * real probe, and makes every later session call fail fast and loudly instead
	 * of re-dispatching onto a socket that will never answer.
	 *
	 * No fresh connection has proved it controls the lost engine session.
	 */
	private noteConnectionLoss(
		client: CerastreamClient | undefined,
		error: unknown,
		site: string,
	): void {
		if (!isEngineControlLoss(error, client)) return;
		if (client === undefined || client !== this.client) return;
		if (!this.active) return;
		noteEngineSchemaLoss(client, error);
		invalidateCapabilities();
		// The engine may come back as another build: learn it again.
		this.peerAuthority = undefined;

		this.deps.logger.error(
			"cerastream: session control connection lost; retiring the engine session",
			{ site, code: error.code, message: error.message },
		);

		const subscription = this.subscription;
		this.active = false;
		this.subscription = undefined;
		this.client = undefined;
		this.clientEpoch++;
		this.audioMixInputs = undefined;
		this.runtimeEvidence = undefined;
		this.telemetry = null;
		subscription?.close();
		this.clearRecoveredEngineError();
		void this.closeWithinDeadline(client);
		this.deps.bridge.broadcastStatus();
		this.deps.onSessionConnectionLost(site);
		if (this.deps.onEngineUnreachable !== undefined)
			this.deps.onEngineUnreachable(site);
		else reportEngineControlLoss(error, { site });
	}

	/**
	 * The single-input `audio` section: the operator's pick, backend, codec and
	 * delay, without mixer inputs. Also the fallback a start sends when the
	 * receiving engine turns out not to take a configured mix.
	 */
	private singleInputAudio(
		config: RuntimeConfig,
		pipelineId: string | undefined,
	) {
		// The operator's audio pick maps onto the engine's `audio.mode`
		// discriminator (never a pseudo-source string leaked into `audio.device`):
		// "No audio" ⇒ none, "Pipeline default" / a network-embedded source ⇒
		// default, a real device ⇒ device + its ALSA id. An absent `asrc` omits the
		// section entirely (the engine's legacy inference, compat-preserved).
		const selection =
			config.asrc !== undefined
				? resolveAudioMode(
						config.asrc,
						this.deps.isEmbeddedAudioActive(pipelineId),
					)
				: undefined;
		const audio = {
			// Absent means the operator stated no backend, so NO key is serialized
			// and the engine's own persisted default governs. Substituting a value
			// here would silently move every unconfigured device onto whichever arm
			// this file names.
			...(config.audio_backend !== undefined
				? { backend: config.audio_backend }
				: {}),
			...(selection !== undefined ? { mode: selection.mode } : {}),
			...(selection?.device !== undefined ? { device: selection.device } : {}),
			...(config.acodec !== undefined ? { codec: config.acodec } : {}),
			...(config.delay !== undefined ? { delay_ms: config.delay } : {}),
		};
		return audio;
	}

	/**
	 * Encode/input/audio fields forwarded identically to `start` and the
	 * persisted engine config. The spread idiom OMITS absent fields (never sends
	 * `{ key: undefined }`); resolution is mapped to the engine's "WxH" pixel
	 * form (a UI token is never sent); `config.delay` rides `audio.delay_ms`
	 * signed-verbatim (clamping is engine-side only, never on this path).
	 */
	private encodeInputAudioFields(
		config: RuntimeConfig,
		pipelineId: string | undefined,
		audioOff?: boolean,
		deferAudio = false,
		pinVideoInput = false,
	): {
		input_id?: string;
		codec?: "h264" | "h265";
		resolution?: string;
		framerate?: number;
		video_passthrough?: StartParams["video_passthrough"];
		audio?: StartParams["audio"];
	} {
		const inputId = pinVideoInput
			? config.selected_video_input
			: (config.selected_video_input ?? this.deps.getActiveInput());
		const resolution = this.startResolution(
			pipelineId,
			config.resolution === undefined
				? undefined
				: toEngineResolution(config.resolution),
		);
		const audio = deferAudio
			? undefined
			: this.encodeStartAudio(config, pipelineId, audioOff);
		return {
			...(inputId !== undefined ? { input_id: inputId } : {}),
			...(config.video_codec !== undefined
				? { codec: config.video_codec }
				: {}),
			// Only the operator's saved `on` sends the camera's own stream, and only to an
			// engine that honors it. Anything else, a legacy `force` included, starts as
			// `auto` or `off`, which re-encode at the operator's bitrate.
			...(config.video_passthrough !== undefined
				? {
						video_passthrough:
							config.video_passthrough === "on" &&
							engineAdvertises("video-passthrough-on")
								? "on"
								: config.video_passthrough === "off"
									? "off"
									: "auto",
					}
				: {}),
			...(resolution !== undefined ? { resolution } : {}),
			...(config.framerate !== undefined
				? { framerate: config.framerate }
				: {}),
			// Absent hands the format choice back to the engine's own precedence,
			// which is H.264 first — byte-identical to every start before modes
			// existed. Only an operator who explicitly picked a mode sends one.
			...(config.input_mode !== undefined
				? { input_mode: config.input_mode }
				: {}),
			// The feature gate is `validateConfig`'s, not this seam's — an
			// unsupported board arrives with the field already dropped.
			...(config.composition !== undefined
				? { composition: config.composition }
				: {}),
			...(audio !== undefined ? { audio } : {}),
		};
	}

	private encodeStartAudio(
		config: RuntimeConfig,
		pipelineId: string | undefined,
		audioOff?: boolean,
	): StartParams["audio"] {
		// The operator's audio pick maps onto the engine's `audio.mode`
		// discriminator (never a pseudo-source string leaked into `audio.device`):
		// "No audio" ⇒ none with no inputs whatever mix is saved, a saved mix ⇒
		// default + its inputs, "Pipeline default" / a network-embedded source ⇒
		// default, a real device ⇒ device + its ALSA id. An absent `asrc` with no
		// mix omits the section entirely (the engine's legacy inference).
		const plan = launchAudioPlan(config, {
			audioOff,
			embeddedAudioActive: this.deps.isEmbeddedAudioActive(pipelineId),
		});
		const audio = {
			// Absent means the operator stated no backend, so NO key is serialized
			// and the engine's own persisted default governs. Substituting a value
			// here would silently move every unconfigured device onto whichever arm
			// this file names.
			...(config.audio_backend !== undefined
				? { backend: config.audio_backend }
				: {}),
			...(plan !== undefined ? { mode: plan.mode } : {}),
			...(plan?.device !== undefined ? { device: plan.device } : {}),
			...(config.acodec !== undefined ? { codec: config.acodec } : {}),
			...(config.delay !== undefined ? { delay_ms: config.delay } : {}),
		};
		const inputs = plan?.inputs;
		return Object.keys(audio).length > 0 || inputs !== undefined
			? { ...audio, ...(inputs === undefined ? {} : { inputs }) }
			: undefined;
	}

	private buildStartParams(
		config: RuntimeConfig,
		opts: StreamRunOptions,
	): StartParamsWithAudioMode {
		if (srtEncryptionUnavailable(config)) {
			throw new StreamStartFailure(
				typedStartFailure(
					"backend-start",
					"params",
					"start_invalid",
					"srt_encryption_unavailable",
				),
			);
		}
		const srt: {
			host: string;
			port: number;
			latency_ms: number;
			streamid?: string;
		} = {
			host: opts.host,
			port: opts.port,
			latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY,
		};
		if (opts.streamid) srt.streamid = opts.streamid;

		return startParamsWithAudioModeSchema.parse({
			pipeline: this.enginePipeline(config.pipeline ?? opts.pipeline),
			...(engineAdvertises("failover-rate-policy") &&
			config.failover_rate_policy !== undefined
				? { failover_rate_policy: config.failover_rate_policy }
				: {}),
			srt,
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEVICE_DEFAULT_BALANCER,
			},
			...this.encodeInputAudioFields(
				config,
				config.pipeline ?? opts.pipeline,
				opts.audioOff,
				opts.audioAtDispatch !== undefined,
				opts.pinVideoInput,
			),
		});
	}

	/** The operator's source as the engine reads it (see `camera-feed-read.ts`). */
	private enginePipeline<T extends string | undefined>(
		pipelineId: T,
	): T | "srt" {
		return this.deps.cameraFeed?.readPipeline(pipelineId) ?? pipelineId;
	}

	/** The size to name for a source: the operator's, or a network source's own. */
	private startResolution(
		pipelineId: string | undefined,
		chosen: string | undefined,
	): string | undefined {
		return this.deps.cameraFeed === undefined
			? chosen
			: this.deps.cameraFeed.startResolution(pipelineId, chosen);
	}

	/** A change of source, named the way a start names it: its read and its size. */
	private toEngineSource(
		requested: ChangeConfigParams,
		pipelineId: string,
	): ChangeConfigParams {
		const { resolution: chosen, ...rest } = requested;
		const resolution = this.startResolution(pipelineId, chosen);
		return {
			...rest,
			pipeline: this.enginePipeline(pipelineId),
			...(resolution !== undefined ? { resolution } : {}),
		};
	}

	private toEngineConfig(config: RuntimeConfig): PartialCerastreamConfig {
		return {
			pipeline: this.enginePipeline(config.pipeline) ?? "default",
			srt: {
				host: config.srtla_addr ?? "127.0.0.1",
				port: config.srtla_port ?? SRTLA_LISTEN_PORT,
				latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY,
			},
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEVICE_DEFAULT_BALANCER,
			},
			...this.encodeInputAudioFields(config, config.pipeline),
		};
	}

	private toReloadParams(
		config: RuntimeConfig,
		schemaVersion: string | undefined,
	): ReloadConfigParams {
		const params: ReloadConfigParams = {
			...(engineAdvertises("failover-rate-policy") &&
			config.failover_rate_policy !== undefined
				? { failover_rate_policy: config.failover_rate_policy }
				: {}),
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEVICE_DEFAULT_BALANCER,
			},
			srt: { latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY },
		};
		const delay =
			config.delay === undefined
				? {}
				: supportsSignedReloadDelay(schemaVersion)
					? { delay_ms_signed: config.delay }
					: { delay_ms: Math.max(0, config.delay) };
		// The engine answers a backend reload with `applies: "next-session"` — it
		// fixes the backend when it builds the graph — so this re-states the
		// operator's choice rather than switching a live session. Absent still
		// sends no key, so an unconfigured device's reload is byte-unchanged.
		const audio = {
			...(config.audio_backend !== undefined
				? { backend: config.audio_backend }
				: {}),
			...delay,
		};
		if (Object.keys(audio).length > 0) params.audio = audio;
		return params;
	}

	private requireClient(): CerastreamClient {
		if (!this.client) {
			throw new Error("cerastream: no active control connection");
		}
		return this.client;
	}
}

// Process-wide singleton; the engine registry (streaming-engine.ts) hands this
// out to every streaming call site.
export const cerastreamBackend = new CerastreamBackend({
	beginFrameObservation: beginActiveEncodeLiveness,
});

/** The persistent notification name for an engine-protocol incompatibility. */
export const ENGINE_COMPAT_NOTIFICATION = "cerastream-engine-compat";

/** Injectable surface for {@link checkEngineCompatibilityOnStartup} (tests). */
export interface EngineCompatDeps {
	probe: () => Promise<EngineProbe>;
	notify: CerastreamBridge["notify"];
	logger: CerastreamLogger;
}

/**
 * Run a startup engine probe and surface a protocol incompatibility as a
 * persistent, non-dismissable notification (the UI already renders these), so a
 * new-engine/old-bindings skew is visible immediately rather than only when a
 * stream is first attempted. Unreachable/transient failures only log — the
 * engine may simply not be up yet at boot. Returns the probe for the caller.
 */
export async function checkEngineCompatibilityOnStartup(
	deps: Partial<EngineCompatDeps> = {},
): Promise<EngineProbe> {
	const probe = deps.probe ?? (() => cerastreamBackend.probeEngine());
	const notify = deps.notify ?? notificationBroadcast;
	const logger = deps.logger ?? defaultLogger;

	const result = await probe();
	switch (result.status) {
		case "protocol_incompatible":
			logger.error("cerastream: engine protocol incompatible at startup", {
				probe: result,
			});
			notify(
				ENGINE_COMPAT_NOTIFICATION,
				"error",
				"The streaming engine speaks an incompatible protocol version. A system update is required before streaming will work.",
				0,
				true,
				false,
			);
			break;
		case "unreachable":
			logger.warn("cerastream: engine unreachable at startup", {
				probe: result,
			});
			break;
		case "error":
			logger.warn("cerastream: engine probe failed at startup", {
				probe: result,
			});
			break;
		case "compatible":
			logger.info("cerastream: engine compatible", {
				engine: result.engineVersion,
				protocol: result.protocol,
			});
			break;
	}
	return result;
}
