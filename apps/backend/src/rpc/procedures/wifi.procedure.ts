/**
 * WiFi Procedures
 * Wraps existing WiFi logic from modules/wifi/
 *
 * THE LOCK CONTRACT (and it is one lock, not two).
 *
 * Every mutating procedure here is serialized on the canonical per-adapter lock
 * keyed by `modules/wifi/wifi-adapter-lock.ts` — the module that owns the ONLY
 * key derivation in the codebase (the adapter's PERMANENT hardware address). The
 * hotspot transactions under `modules/wifi/` acquire the identical key from the
 * identical function, so an NM activation in flight really does refuse a
 * concurrent station mutation on the same radio, in both directions. A refused
 * call returns `{ success: false, error: 'DEVICE_BUSY' }` having touched no
 * state and dispatched nothing.
 *
 * WHICH LAYER TAKES THE LOCK DIFFERS BY PROCEDURE, and it has to:
 *
 *  - The STATION procedures take it here. Connect, connectNew and forget use
 *    `runGuardedDetached`: the lock of every radio the operation changes is
 *    held while the handler's NetworkManager work runs, the reply is sent as
 *    soon as the locks are taken, and the refresh and terminal frame follow
 *    after release. Disconnect locks inside `wifiDisconnect`; scan holds it
 *    across dispatch only (`runGuarded`).
 *  - The HOTSPOT procedures do NOT wrap their dispatch in `runGuarded`. The
 *    transaction acquires this same key itself and holds it for the full NM
 *    activation, so wrapping it here made it refuse ITSELF: the outer lock was
 *    still held when the transaction reached `withDeviceLock`, every start/stop
 *    answered DEVICE_BUSY internally, and the procedure reported the fabricated
 *    `{ success: true }` over the top of it. `hotspotStart`/`hotspotStop` now
 *    AWAIT the transaction and return its typed outcome; `hotspotConfigure`
 *    keeps a dispatch ack and uses `adapterBusy` as an admission probe.
 *
 * ONE THING THIS CONTRACT STILL DOES NOT CLAIM: an adapter that does not RESOLVE
 * is not serialized. Both guards run `op` unguarded when the device id or
 * connection uuid names no known radio — there is no adapter to contend for, and
 * refusing would be a lie in the other direction.
 *
 * EVERY hotspot exit path ends in a terminal `wifi` frame
 * (`modules/wifi/wifi-hotspot-outcome.ts`), including the ones that resolve long
 * after the reply — so `accepted: true` is a promise of a later frame, never a
 * claim that the access point is up.
 *
 * Guarded requests prove their binding under the admission probe, then again
 * at transaction lock entry. Stop and station never require a token.
 */

import {
	type HotspotPrepareOutput,
	type HotspotToggleOutput,
	hotspotConfigInputSchema,
	hotspotConfigOutputSchema,
	hotspotPrepareInputSchema,
	hotspotPrepareOutputSchema,
	hotspotStartInputSchema,
	hotspotToggleInputSchema,
	hotspotToggleOutputSchema,
	type SetWifiAdapterModeOutput,
	setWifiAdapterModeInputSchema,
	setWifiAdapterModeOutputSchema,
	setWifiCountryInputSchema,
	setWifiCountryOutputSchema,
	successResponseSchema,
	type WifiAdapterModeStatus,
	wifiAdapterModeStatusSchema,
	wifiConnectInputSchema,
	wifiDisconnectInputSchema,
	wifiForgetInputSchema,
	wifiNewInputSchema,
	wifiOperationOutputSchema,
	wifiScanInputSchema,
	wifiStatusSchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import { logger } from "../../helpers/logger.ts";
import {
	getMockState,
	mockWifiRadios,
	mockWifiSsidForUuid,
	publishMockWifiStatus,
	setMockWifiConnection,
	shouldUseMocks,
} from "../../mocks/mock-service.ts";
import {
	getMockHotspotConfig,
	getMockWifiFaults,
	setMockHotspotConfig,
} from "../../mocks/providers/wifi.ts";
import { resolveMockWifiDevice } from "../../mocks/providers/wifi-incarnation.ts";
import { hasCapability } from "../../modules/system/board-capabilities.ts";
import { describePrivateCliError } from "../../modules/system/cli-parse.ts";
import {
	handleWifi,
	wifiBuildMsg,
	wifiConnectRadio,
	wifiDisconnect,
	wifiForgetRadios,
} from "../../modules/wifi/wifi.ts";
import {
	type WifiAdapterLockKey,
	wifiAdapterLockKey,
	wifiAdapterLockKeyForDeviceId,
	withWifiAdapterLock,
	withWifiAdapterLocks,
} from "../../modules/wifi/wifi-adapter-lock.ts";
import {
	buildWifiAdapterModeStatus,
	wifiAdapterModeOptions,
} from "../../modules/wifi/wifi-adapter-mode.ts";
import {
	type AdapterModeRefusalPublisher,
	buildAdapterModeOutcome,
	publishAdapterModeOutcome,
} from "../../modules/wifi/wifi-adapter-mode-outcome.ts";
import { setWifiAdapterMode } from "../../modules/wifi/wifi-adapter-mode-transition.ts";
import { withoutWifiRequestBinding } from "../../modules/wifi/wifi-binding.ts";
import { getWifiInterfacesByMacAddress } from "../../modules/wifi/wifi-connections.ts";
import {
	persistWifiCountry,
	setWifiCountry,
} from "../../modules/wifi/wifi-country.ts";
import {
	wifiHotspotPrepare,
	wifiHotspotStart,
} from "../../modules/wifi/wifi-hotspot-activation.ts";
import { wifiHotspotStop } from "../../modules/wifi/wifi-hotspot-config.ts";
import { publishHotspotOutcome } from "../../modules/wifi/wifi-hotspot-outcome.ts";
import { getMacAddressForWifiInterface } from "../../modules/wifi/wifi-interfaces.ts";
import { refuseLegacyOpenJoin } from "../../modules/wifi/wifi-join-admission.ts";
import { withWifiModeRequestRefusal } from "../../modules/wifi/wifi-mode-request.ts";
import {
	noteWifiMutationUntil,
	type WifiMutationSource,
} from "../../modules/wifi/wifi-mutation-tokens.ts";
import { broadcast } from "../events.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import { wifiRequestAdmission } from "../middleware/wifi-admission.middleware.ts";
import { wifiMutation } from "../middleware/wifi-mutation.middleware.ts";
import type { RPCContext } from "../types.ts";

const MOCK_WIFI_DEVICE = "wlan0";

// The WifiStatus key (radio index) the frontend op store keys `wifi:<id>` on for
// the mock wlan0 — used as the `device` field of the injected fault frames so a
// forced failure resolves the SAME keyed operation the dialog dispatched.
const MOCK_WIFI_DEVICE_INDEX = String(
	Math.max(
		0,
		mockWifiRadios.findIndex((radio) => radio.device === MOCK_WIFI_DEVICE),
	),
);

type MutationResult = {
	success: boolean;
	error?: "auth" | "generic" | "DEVICE_BUSY";
};

// Mock-seam DEVICE_BUSY knob: in mock mode a forced-busy fault makes every
// mutating WiFi op return the same contention signal the device-lock would, so
// the dialog's calm busy toast + re-enable path is exercisable without a real
// concurrent operation.
function mockWifiBusy(): boolean {
	return shouldUseMocks() && getMockWifiFaults().deviceBusy;
}

// Run `op` under the canonical per-adapter lock when the adapter resolves;
// returns true when the lock rejected the call (busy). When the adapter cannot
// be resolved there is no radio to serialize against, so `op` runs unguarded.
async function runGuarded(
	lockKey: WifiAdapterLockKey | undefined,
	op: () => void | Promise<void>,
): Promise<boolean> {
	if (!lockKey) {
		await op();
		return false;
	}
	const result = await withWifiAdapterLock(lockKey, async () => {
		await op();
	});
	return !result.success;
}

/*
  Hold the adapter locks of every radio a station operation changes while its
  handler's NetworkManager work runs, and answer as soon as they are taken. The
  handlers run nmcli for seconds, up to the 30 s process deadline, so awaiting
  them here would hold the reply past the client's own call timeout. Releasing
  the lock once they were merely started let a hotspot start or a mode restore
  take the same radio while NetworkManager was still activating the station,
  and NetworkManager applies whichever activation came last: the operator's
  join was undone with no refusal. The handler's promise resolves when the
  radio no longer needs the lock; its scan refresh and terminal frame follow
  after release. Returns true when a lock rejected the call (busy).

  The handler's work holds a Wi-Fi mutation token (`source`) until it settles,
  taken in the same step that starts it, so the request's own token (released
  when this procedure answers) hands over without a gap.
*/
async function runGuardedDetached(
	lockKeys: readonly WifiAdapterLockKey[],
	label: string,
	source: WifiMutationSource,
	op: () => Promise<void> | undefined,
): Promise<boolean> {
	const failed = (err: unknown) =>
		logger.error(`wifi ${label} failed: ${describePrivateCliError(err)}`);
	const start = () => {
		const work = op();
		noteWifiMutationUntil(source, work);
		return work;
	};
	if (lockKeys.length === 0) {
		void start()?.catch(failed);
		return false;
	}
	const admitted = Promise.withResolvers<boolean>();
	let started = false;
	void withWifiAdapterLocks(lockKeys, async () => {
		started = true;
		admitted.resolve(true);
		await start();
	}).then(
		(result) => {
			if (!result.success) admitted.resolve(false);
		},
		(err: unknown) => {
			if (!started) admitted.reject(err);
			else failed(err);
		},
	);
	return !(await admitted.promise);
}

// Was the adapter busy at this instant? Acquires and releases immediately, so it
// never becomes the lock a later transaction has to contend with.
async function adapterBusy(
	lockKey: WifiAdapterLockKey | undefined,
): Promise<boolean> {
	if (!lockKey) return false;
	const probe = await withWifiAdapterLock(lockKey, async () => true);
	return !probe.success;
}

// A refusal decided before the transaction is reached still owes the terminal
// frame every other hotspot outcome publishes. `device` is the NUMERIC adapter
// id the transaction publishes, so every hotspot frame is keyed identically.
function refuseHotspot(
	kind: "start" | "stop",
	device: string,
): HotspotToggleOutput {
	publishHotspotOutcome(kind, Number(device), {
		success: false,
		error: "DEVICE_BUSY",
	});
	return { success: false, error: "DEVICE_BUSY" };
}

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure
const authedProcedure = baseProcedure.use(authMiddleware);

/**
 * Get WiFi status procedure
 */
export const getWifiStatusProcedure = authedProcedure
	.output(wifiStatusSchema)
	.handler(() => {
		return wifiStatusSchema.parse(wifiBuildMsg());
	});

/**
 * Connect to saved WiFi procedure
 */
export const wifiConnectProcedure = authedProcedure
	.input(wifiConnectInputSchema)
	.output(wifiOperationOutputSchema)
	.use(wifiMutation("wifi-connect"))
	.handler(async ({ input, context }): Promise<MutationResult> => {
		if (mockWifiBusy()) return { success: false, error: "DEVICE_BUSY" };
		const ws = context.ws;
		const radio = wifiConnectRadio(input.uuid, input.device);
		// That adapter cannot take the network: gone, or it runs the hotspot now.
		if (!radio && input.device !== undefined && !shouldUseMocks())
			return { success: false, error: "generic" };
		const lockKeys = radio ? [wifiAdapterLockKey(radio.macAddress)] : [];
		const busy = await runGuardedDetached(
			lockKeys,
			"connect",
			"wifi-connect",
			() => {
				// The handler activates on the radio locked here.
				const work = handleWifi(ws, {
					connect: radio
						? { uuid: input.uuid, device: radio.deviceId }
						: input.uuid,
				});
				if (shouldUseMocks()) {
					const faults = getMockWifiFaults();
					if (faults.savedConnectFails) {
						// Emit the failing result frame the WifiSelectorDialog routes into
						// the keyed op store → failed (calm re-enable, no snapshot mutation).
						broadcast("wifi", {
							connect: false,
							device: MOCK_WIFI_DEVICE_INDEX,
						});
					} else if (!faults.suppressConfirm) {
						const ssid = mockWifiSsidForUuid(input.uuid);
						if (ssid) {
							setMockWifiConnection(MOCK_WIFI_DEVICE, { activeNetwork: ssid });
						}
					}
					// suppressConfirm: accept but never mark active → op stays pending →
					// the frontend TTL valve flips it to timed_out.
				}
				broadcast("wifi", { connect: [input.uuid] });
				return work;
			},
		);
		if (busy) return { success: false, error: "DEVICE_BUSY" };
		return { success: true };
	});

/**
 * Disconnect WiFi procedure
 */
export const wifiDisconnectProcedure = authedProcedure
	.input(wifiDisconnectInputSchema)
	.output(wifiOperationOutputSchema)
	.use(wifiMutation("wifi-disconnect"))
	.handler(async ({ input }): Promise<MutationResult> => {
		if (mockWifiBusy()) return { success: false, error: "DEVICE_BUSY" };
		if (!shouldUseMocks()) return wifiDisconnect(input.uuid);
		if (!getMockWifiFaults().suppressConfirm)
			setMockWifiConnection(MOCK_WIFI_DEVICE, { activeNetwork: undefined });
		return { success: true };
	});

/**
 * Connect to new WiFi procedure
 */
export const wifiConnectNewProcedure = authedProcedure
	.input(wifiNewInputSchema)
	.output(wifiOperationOutputSchema)
	.use(wifiMutation("wifi-connect-new"))
	.handler(async ({ input, context: { ws } }): Promise<MutationResult> => {
		if (mockWifiBusy()) return { success: false, error: "DEVICE_BUSY" };
		const lockKey = wifiAdapterLockKeyForDeviceId(input.device);
		const busy = await runGuardedDetached(
			lockKey ? [lockKey] : [],
			"join",
			"wifi-connect-new",
			async () => {
				if (refuseLegacyOpenJoin(ws, input)) return;
				if (!shouldUseMocks())
					return handleWifi(ws, {
						new: {
							device: Number(input.device),
							ssid: input.ssid,
							password: input.password,
							...(input.security !== undefined
								? { security: input.security }
								: {}),
							...(input.bssid !== undefined ? { bssid: input.bssid } : {}),
						},
					});
				if (
					input.password === "" &&
					!wifiBuildMsg()[input.device]?.available?.some(
						(row) =>
							row.ssid === input.ssid &&
							row.bssid !== undefined &&
							row.bssid === input.bssid?.toLowerCase(),
					)
				) {
					broadcast("wifi", {
						new: { error: "open-target-unverified", device: input.device },
					});
					return;
				}
				const faults = getMockWifiFaults();
				if (faults.connectNewAuthFails) {
					// Wrong-password result: route into the keyed op store as a failure on
					// the SAME device key the dialog dispatched (calm re-enable).
					broadcast("wifi", {
						new: { error: "auth", device: input.device },
					});
				} else if (!faults.suppressConfirm) {
					const current = getMockState().wifiConnections.get(MOCK_WIFI_DEVICE);
					const savedNetworks = current?.savedNetworks ?? [];
					setMockWifiConnection(MOCK_WIFI_DEVICE, {
						activeNetwork: input.ssid,
						savedNetworks: savedNetworks.includes(input.ssid)
							? savedNetworks
							: [...savedNetworks, input.ssid],
					});
				}
			},
		);
		if (busy) return { success: false, error: "DEVICE_BUSY" };
		return { success: true };
	});

/**
 * Forget WiFi procedure
 */
export const wifiForgetProcedure = authedProcedure
	.input(wifiForgetInputSchema)
	.output(successResponseSchema)
	.use(wifiMutation("wifi-forget"))
	.handler(async ({ input, context }): Promise<MutationResult> => {
		if (mockWifiBusy()) return { success: false, error: "DEVICE_BUSY" };
		const ws = context.ws;
		const lockKeys = [
			...new Set(wifiForgetRadios(input.uuid).map(wifiAdapterLockKey)),
		];
		const busy = await runGuardedDetached(
			lockKeys,
			"forget",
			"wifi-forget",
			() => {
				const work = handleWifi(ws, { forget: input.uuid });
				if (shouldUseMocks()) {
					const ssid = mockWifiSsidForUuid(input.uuid);
					if (ssid) {
						const current =
							getMockState().wifiConnections.get(MOCK_WIFI_DEVICE);
						setMockWifiConnection(MOCK_WIFI_DEVICE, {
							savedNetworks: (current?.savedNetworks ?? []).filter(
								(s) => s !== ssid,
							),
							activeNetwork:
								current?.activeNetwork === ssid
									? undefined
									: current?.activeNetwork,
						});
					}
				}
				return work;
			},
		);
		if (busy) return { success: false, error: "DEVICE_BUSY" };
		return { success: true };
	});

/**
 * Scan WiFi procedure
 */
export const wifiScanProcedure = authedProcedure
	.input(wifiScanInputSchema)
	.output(successResponseSchema)
	.handler(async ({ input, context }): Promise<MutationResult> => {
		if (mockWifiBusy()) return { success: false, error: "DEVICE_BUSY" };
		const ws = context.ws;
		const lockKey = wifiAdapterLockKeyForDeviceId(input.device);
		const busy = await runGuarded(lockKey, () => {
			void handleWifi(ws, { scan: Number(input.device) });
		});
		if (busy) return { success: false, error: "DEVICE_BUSY" };
		return { success: true };
	});

/**
 * Start hotspot procedure
 */
export const hotspotStartProcedure = authedProcedure
	.input(hotspotStartInputSchema)
	.output(hotspotToggleOutputSchema)
	.use(wifiMutation("hotspot-start"))
	.use(wifiRequestAdmission("start"))
	.handler(async ({ input }): Promise<HotspotToggleOutput> => {
		if (shouldUseMocks()) {
			if (!getMockWifiFaults().suppressConfirm) {
				const device = resolveMockWifiDevice(input.device);
				if (device) {
					getMockState().wifiModes[device] = "hotspot";
					setMockWifiConnection(device, { activeNetwork: undefined });
				}
			}
			publishHotspotOutcome(
				"start",
				Number(input.device),
				{ success: true },
				input.attempt,
			);
			return { success: true, accepted: true };
		}
		const result = await wifiHotspotStart({
			device: Number(input.device),
			attempt: input.attempt,
		});
		if (!result.success) return result;
		return { success: true, accepted: true };
	});

/**
 * Prepare hotspot credentials procedure (#413): what the next start will
 * broadcast, resolved - or set to the operator's own choice - before activating.
 */
export const hotspotPrepareProcedure = authedProcedure
	.input(hotspotPrepareInputSchema)
	.output(hotspotPrepareOutputSchema)
	.use(wifiMutation("hotspot-prepare"))
	.use(wifiRequestAdmission("prepare"))
	.handler(async ({ input }): Promise<HotspotPrepareOutput> => {
		const chosen =
			input.name !== undefined && input.password !== undefined
				? { name: input.name, password: input.password }
				: undefined;
		if (shouldUseMocks()) {
			const device = resolveMockWifiDevice(input.device);
			if (!device) return { success: false, error: "no-device" };
			if (chosen) setMockHotspotConfig(device, chosen);
			const { name, password } = getMockHotspotConfig(device);
			return { success: true, name, password };
		}
		return wifiHotspotPrepare({ device: Number(input.device), ...chosen });
	});

/**
 * Stop hotspot procedure
 */
export const hotspotStopProcedure = authedProcedure
	.input(hotspotToggleInputSchema)
	.output(hotspotToggleOutputSchema)
	.use(wifiMutation("hotspot-stop"))
	.handler(async ({ input }): Promise<HotspotToggleOutput> => {
		if (mockWifiBusy()) return refuseHotspot("stop", input.device);
		// For a published row Stop owns the handoff wait and lock. Only probe
		// here if the id map cannot resolve the row but the registry still can.
		if (
			!getMacAddressForWifiInterface(Number(input.device)) &&
			(await adapterBusy(wifiAdapterLockKeyForDeviceId(input.device)))
		) {
			return refuseHotspot("stop", input.device);
		}
		if (shouldUseMocks()) {
			if (!getMockWifiFaults().suppressConfirm) {
				const device = resolveMockWifiDevice(input.device);
				const modes = getMockState().wifiModes;
				if (device && modes[device] !== "station") {
					modes[device] = "station";
					publishMockWifiStatus(wifiBuildMsg());
				}
			}
			publishHotspotOutcome("stop", Number(input.device), { success: true });
			return { success: true };
		}

		const result = await wifiHotspotStop({ device: Number(input.device) });
		if (!result.success) return { success: false, error: result.error };
		return { success: true };
	});

/**
 * Configure hotspot procedure
 */
export const hotspotConfigureProcedure = authedProcedure
	.input(hotspotConfigInputSchema)
	.output(hotspotConfigOutputSchema)
	.use(wifiMutation("hotspot-configure"))
	.use(wifiRequestAdmission("configure"))
	.handler(({ input, context }) => {
		// The transaction finishes after this acknowledgement; its token
		// follows it to the end.
		noteWifiMutationUntil(
			"hotspot-configure",
			handleWifi(context.ws, {
				hotspot: {
					config: {
						device: Number(input.device),
						name: input.name,
						password: input.password,
						channel: input.channel,
						...(input.security !== undefined
							? { security: input.security }
							: {}),
					},
				},
			}),
		);
		if (shouldUseMocks()) {
			const device = resolveMockWifiDevice(input.device);
			if (device)
				setMockHotspotConfig(device, {
					name: input.name,
					password: input.password,
					channel: input.channel,
				});
		}
		return { success: true } as const;
	});

/*
  A dev host has no wiphy, so nothing can PROVE an AP+STA combination on it. The
  mock therefore offers exactly what the real derivation offers for an unprovable
  radio — `hybrid` disabled with `capability-unknown` — rather than a fabricated
  capability, which is the same rule the mock hotspot-security map already
  follows.
*/
function mockAdapterModeStatus(): WifiAdapterModeStatus {
	const state = getMockState();
	const status: WifiAdapterModeStatus = {};
	mockWifiRadios.forEach((radio, index) => {
		const mode =
			state.wifiModes[radio.device] === "hotspot" ? "hotspot" : "station";
		status[String(index)] = {
			ifname: radio.ifname,
			mode,
			desired: mode,
			options: wifiAdapterModeOptions({
				supportsHotspot: radio.supports_hotspot === true,
				staApComboSupported: undefined,
			}),
		};
	});
	return status;
}

/**
 * The observed mode, the persisted preference and the TOTAL offered set for
 * every adapter.
 *
 * It is its own pull rather than a field on `getStatus` so the offered set and
 * the refusal reasons that qualify it always travel together with the mode.
 */
export const getWifiAdapterModesProcedure = authedProcedure
	.output(wifiAdapterModeStatusSchema)
	.handler(() => {
		if (shouldUseMocks()) return mockAdapterModeStatus();
		return buildWifiAdapterModeStatus(getWifiInterfacesByMacAddress());
	});

/**
 * Switch one adapter between `station`, `hotspot` and `hybrid`.
 *
 * It takes NO `runGuarded` here, for the reason the hotspot toggles take none:
 * the transition acquires the canonical permanent-MAC key itself and holds it
 * across the NetworkManager work, and `withDeviceLock` is not re-entrant — so a
 * guard at this layer would make every mode change refuse ITSELF. The
 * transition's own admission probe answers a genuinely busy adapter.
 */
export const setWifiAdapterModeProcedure = authedProcedure
	.input(setWifiAdapterModeInputSchema)
	.output(setWifiAdapterModeOutputSchema)
	.use(wifiMutation("adapter-mode"))
	.use(wifiRequestAdmission("mode"))
	.handler(async ({ input, context }): Promise<SetWifiAdapterModeOutput> => {
		const publishRefusal: AdapterModeRefusalPublisher = (device, outcome) =>
			withoutWifiRequestBinding(() =>
				context.ws.send(
					JSON.stringify({
						wifi: { adapter_mode: buildAdapterModeOutcome(device, outcome) },
					}),
				),
			);
		if (input.mode === "station" && mockWifiBusy()) {
			publishRefusal(input.device, {
				success: false,
				error: "DEVICE_BUSY",
			});
			return { success: false, error: "DEVICE_BUSY" };
		}
		if (shouldUseMocks()) {
			const device = resolveMockWifiDevice(input.device);
			if (!device) {
				publishRefusal(input.device, {
					success: false,
					error: "no-device",
				});
				return { success: false, error: "no-device" };
			}
			if (input.mode === "hybrid") {
				publishRefusal(input.device, {
					success: false,
					error: "capability-unproven",
				});
				return { success: false, error: "capability-unproven" };
			}
			getMockState().wifiModes[device] = input.mode;
			if (input.mode === "hotspot")
				setMockWifiConnection(device, { activeNetwork: undefined });
			publishAdapterModeOutcome(input.device, {
				success: true,
				mode: input.mode,
			});
			return { success: true, applied: input.mode };
		}
		return withWifiModeRequestRefusal(publishRefusal, () =>
			setWifiAdapterMode(input.device, input.mode),
		);
	});

/**
 * Set the device regulatory country. Mirrors `network.setIngestEnabled`: the
 * mock branch persists so dev/e2e exercise the real selection path, but NEVER
 * reaches `iw reg set` — a dev host's own regulatory domain is not ours to move.
 */
export const setWifiCountryProcedure = authedProcedure
	.input(setWifiCountryInputSchema)
	.output(setWifiCountryOutputSchema)
	.use(wifiMutation("wifi-country"))
	.handler(async ({ input }) => {
		if (shouldUseMocks()) return persistWifiCountry(input.country);

		if (!(await hasCapability("wifi-country"))) {
			return {
				success: false,
				error: "unavailable_in_emulated_mode" as const,
			};
		}

		return setWifiCountry(input.country);
	});
