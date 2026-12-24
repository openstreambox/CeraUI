/**
 * HUD data contract — Task 8
 *
 * Pure type definitions for the live-telemetry HUD. These shapes are derived
 * from the non-deprecated `subscriptions.svelte.ts` getter surface (modems,
 * wifi, sensors, streaming, connection state) by `hud.svelte.ts`.
 *
 * Keep this file rune-free and dependency-light so it can be imported by both
 * the runes store and plain unit tests.
 */
import type {
	ConfigMessage,
	EngineBitrate,
	LinkTelemetryMessage,
	ModemList,
	NetifMessage,
	SensorsStatus,
	UpdatingStatus,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import type { ModemSignalTier } from "$main/network/cellular-row";

/**
 * WebSocket connection lifecycle (mirrors `ConnectionState` in rpc/client.ts).
 * Re-declared locally to keep this module free of runtime imports.
 */
export type HudConnectionState =
	| "connecting"
	| "connected"
	| "disconnected"
	| "error";

/**
 * A single bonded uplink (modem or wifi) as the HUD wants to render it.
 *
 * `signal` is `null` — never `0` — when the link cannot report a value
 * (no-SIM modem, unavailable status, negative/sentinel reading). A `null`
 * signal is a distinct "no data" state, not "0% signal".
 */
export interface LinkSignal {
	/** Stable identifier — modem `ifname`/key or wifi interface name. */
	id: string;
	type: "modem" | "wifi" | "ethernet";
	/** 0–5, maps to the `--link-1`..`--link-6` CSS color variables. */
	linkIndex: number;
	/** 0–100, or `null` when unavailable (no-SIM / null / sentinel). */
	signal: number | null;
	/**
	 * Qualitative strength for a link whose DEVICE publishes no percentage.
	 *
	 * Today that is exactly one class: a router-mode dongle, which has no
	 * ModemManager `status` block and never will, and whose only radio reading
	 * is its own admin API's — normalized onto `router_admin.signal` and already
	 * rendered on the Cellular card. Carrying the TIER rather than a synthesised
	 * percentage is the point: the bond's indicator quantizes to three bars
	 * anyway, so a tier renders honestly there while no fabricated number ever
	 * reaches a numeric readout.
	 *
	 * `undefined` for every link that reports a percentage (which wins) and for
	 * every link that reports nothing at all.
	 */
	signalTier?: ModemSignalTier;
	/** Shared operator-facing link label. */
	label: string;
	/** Ifname for correlation with a twin's hardware row. */
	identity?: string | undefined;
	isConnected: boolean;
	isStale: boolean;
	/**
	 * The sender counts the link as connected but keeps it in reserve: it sends
	 * almost none of the stream while other links carry it
	 * (`$lib/streaming/link-standby`). Only while streaming.
	 */
	isStandby?: boolean;
	/**
	 * The stream's own measured rate on this link in kbps, from the sender's
	 * fresh rows (`$lib/streaming/link-traffic`). Only while streaming; absent
	 * when the sender reports no rate for the link. `rateTxKbps` below counts
	 * everything the interface sends, the stream included.
	 */
	streamKbps?: number;
	/**
	 * Stream-gated throughput in kbps — zeroed while idle so the HUD never
	 * persists a bitrate from the last session (Live-Data Discipline, T6).
	 */
	throughputKbps: number | null;
	/**
	 * Measured interface throughput in kbps, independent of the stream state.
	 * Re-derived from kernel byte counters every netif tick, so an idle link
	 * self-zeroes rather than going stale — which is why it is NOT stream-gated.
	 * `null` when the backend does not report per-second rates.
	 */
	rateTxKbps: number | null;
	rateRxKbps: number | null;
	/** Whether this link is enabled/active. */
	enabled: boolean;
	/** Modem connection state: connected, scanning, disconnected, or no_sim. */
	connectionState: "connected" | "scanning" | "disconnected" | "no_sim";
	/**
	 * The modem is on the network but no data gets through it. The link then
	 * reads `disconnected`, and its card names why.
	 */
	noData?: true;
}

/**
 * The complete, render-ready HUD snapshot.
 *
 * Last-known values are preserved across disconnects; consumers use the
 * `*Stale` / `isFullyStale` flags to visually de-emphasise aged data rather
 * than clearing it to `null`.
 */
export interface HudState {
	// Streaming ---------------------------------------------------------------
	isStreaming: boolean;
	isStreamingStale: boolean;
	/**
	 * The engine's TARGET bitrate, kbps: the adaptive controller's applied rate
	 * (`status.engine_bitrate.applied_kbps`) when it reports one, else the
	 * configured ceiling as the pre-`engine_bitrate` fallback.
	 *
	 * A setpoint, NOT a measurement — it holds steady even when nothing is
	 * flowing. Render it labelled "Target"; `measuredBitrateKbps` is the figure
	 * that answers "what am I actually sending".
	 */
	bitrateKbps: number | null;
	/**
	 * The bond's MEASURED wire throughput, kbps, summed across srtla_send's
	 * per-link `bitrate_bps`. `null` when unknown (no telemetry, or every link
	 * stale) — never a fabricated zero, because zero is itself a real reading.
	 */
	measuredBitrateKbps: number | null;
	/** The operator's configured ceiling (`config.max_br`), kbps, or `null`. */
	bitrateCeilingKbps: number | null;
	/**
	 * True only when the engine PROVED it is running below the ceiling — i.e. it
	 * reported an applied rate and that rate is under `bitrateCeilingKbps`. Never
	 * inferred from the ceiling alone, so an engine that reports nothing (or one
	 * running at the ceiling) is never accused of throttling.
	 */
	isBitrateBelowCeiling: boolean;
	isBitrateStale: boolean;

	// Network links (up to 6 bonded links) -----------------------------------
	/** ONLY the interfaces carrying bonded traffic — never a non-carrying link. */
	links: LinkSignal[];
	/** How many known interfaces are NOT in the bond, so their absence is stated. */
	unbondedLinkCount: number;

	/** ifnames whose own data aged past the global threshold while siblings stayed fresh. */
	staleInterfaces: Set<string>;

	// SoC sensors -------------------------------------------------------------
	/** °C */
	temperature: number | null;
	/** V */
	voltage: number | null;
	/** A (mA inputs are converted to A) */
	current: number | null;
	/** V at the board's DC input (ROCK 5B+ only; null elsewhere). */
	inputVoltage: number | null;
	isSensorsStale: boolean;

	// Connection --------------------------------------------------------------
	isConnected: boolean;
	/**
	 * True from the moment the page shows that it has lost the device
	 * (`connectionLost`), at the latest once the WS has been down for
	 * `STALE_THRESHOLD_MS`, until the device has reported its stream over the
	 * next one.
	 */
	isFullyStale: boolean;

	// Update status -----------------------------------------------------------
	isUpdating: boolean;

	/**
	 * Per data source, epoch ms or null if never. `streaming` is when the device
	 * was last heard at all: it reports a change of its stream at once, so what
	 * is shown of the stream is as fresh as its last message. `sensors` and
	 * `modems` are when their last report arrived.
	 */
	lastUpdatedAt: {
		streaming: number | null;
		sensors: number | null;
		modems: number | null;
	};
}

/**
 * Raw, point-in-time inputs the derivation needs. Mirrors the relevant
 * `subscriptions.svelte.ts` getters; passed explicitly so `deriveHudState`
 * stays a pure, unit-testable function.
 */
export interface HudSources {
	isStreaming: boolean;
	isConnected: boolean;
	connectionState: HudConnectionState;
	/**
	 * What the Live header and the bands go by (`getConnectionLost()`). It only
	 * counts for a socket that was down: a browser that calls itself offline may
	 * still hear the device.
	 */
	connectionLost?: boolean;
	config: ConfigMessage | undefined;
	modems: ModemList | undefined;
	wifi: WifiStatus | undefined;
	netif: NetifMessage | undefined;
	sensors: SensorsStatus | undefined;
	updating: UpdatingStatus | undefined;
	/**
	 * The engine's applied-vs-ceiling bitrate pair (`status.engine_bitrate`).
	 * Optional so an omitted value is indistinguishable from an engine that never
	 * reports one — both fall back to the configured ceiling.
	 */
	engineBitrate?: EngineBitrate | null;
	/**
	 * Per-link srtla_send telemetry (`status.linkTelemetry`) — the source of the
	 * measured bitrate. Tri-state upstream: `undefined` pre-first-status, `null`
	 * delivered-empty/stopped; both mean "unknown" here.
	 */
	linkTelemetry?: LinkTelemetryMessage | null;
}

/**
 * Per-source "last fresh data" timestamps (epoch ms, see
 * {@link HudState.lastUpdatedAt}) plus the moment the WS connection was lost.
 * Drives all staleness computation against a clock.
 */
export interface HudTimestamps {
	streaming: number | null;
	sensors: number | null;
	modems: number | null;
	wifi: number | null;
	/**
	 * Epoch ms when `isConnected` flipped to `false`; null while up. After a loss
	 * the page has shown it is kept until the device has answered.
	 */
	connectionLostAt: number | null;
}
