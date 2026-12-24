import { uplinkFlowsResetEventSchema } from "@ceraui/rpc/schemas";
import { logger } from "../../../helpers/logger.ts";
import { run } from "../../../helpers/run.ts";
import { hasCapability } from "../../system/board-capabilities.ts";
import { broadcastMsg } from "../../ui/websocket-server.ts";
import { broadcastWifiState } from "../../wifi/wifi.ts";
import {
	getNetworkInterfaceIncarnation,
	getNetworkInterfaces,
	onNetworkInterfacesChange,
} from "../network-interfaces.ts";
import { onUsbNetScanCommitted } from "../router-cellular-scan.ts";
import { onUplinkHealthChange } from "../uplink-health/state.ts";
import {
	applyNftablesRules,
	deactivateUplinkSharing,
	flushConntrack,
	setIpForwarding,
} from "../uplink-sharing.ts";
import {
	type PreparedSteeringState,
	UplinkSteeringApplier,
} from "./applier.ts";
import { UplinkSteeringCoordinator } from "./coordinator.ts";
import {
	beginSteeringVerification,
	enableSteeringReadiness,
	publishSteeringReadiness,
	type SteeringVerificationEntry,
} from "./readiness.ts";
import {
	discoverOwnedUplinkRoutes,
	ensureOwnNetworksRules,
	ensureUplinkRoute,
	removeUplinkRoute,
	rollbackUplinkRoute,
} from "./route-manager.ts";
import {
	isDesiredSteeringStateCurrent,
	readDesiredSteeringState,
} from "./state-builder.ts";
import {
	publishUplinkSteeringAvailability,
	UPLINK_FLOWS_RESET_EVENT,
} from "./status.ts";
import { verifySteeringState } from "./verify.ts";

const applier = new UplinkSteeringApplier({
	discoverRoutes: discoverOwnedUplinkRoutes,
	ensureRoute: (route, current) => ensureUplinkRoute(route, { run, current }),
	rollbackRoute: (receipt, current) =>
		rollbackUplinkRoute(receipt, { run, current }),
	removeRoute: (route, current) => removeUplinkRoute(route, { run, current }),
	applyRuleset: (ruleset, mode, current, restore) =>
		applyNftablesRules(ruleset, undefined, mode, { current, restore }),
	deactivateSharing: deactivateUplinkSharing,
	flushConntrack,
	setIpForwarding,
	publishFlowsReset: (event) =>
		broadcastMsg(
			UPLINK_FLOWS_RESET_EVENT,
			uplinkFlowsResetEventSchema.parse(event),
		),
});

// Each plan carries the AP lifetimes it was built for, taken before any await.
const verificationEntries = new WeakMap<
	PreparedSteeringState,
	SteeringVerificationEntry
>();

const coordinator = new UplinkSteeringCoordinator({
	readDesiredState: async (context) => {
		// The builder collects client zones from this snapshot before it awaits.
		const entry = beginSteeringVerification(
			Object.keys(getNetworkInterfaces()),
			getNetworkInterfaceIncarnation,
		);
		const desired = await readDesiredSteeringState(undefined, context);
		if (!("pending" in desired)) verificationEntries.set(desired, entry);
		return desired;
	},
	apply: async (previous, next) => {
		publishSteeringReadiness([]);
		await applier.apply(previous, next);
	},
	verifyApplied: async (next) => {
		// Runs on every pass, so a rule that something else removed comes back.
		if (next.routes.length > 0) await ensureOwnNetworksRules({ run });
		await verifySteeringState(next);
	},
	publishReady: (next) => {
		publishSteeringReadiness(
			next.clientZones,
			verificationEntries.get(next),
			getNetworkInterfaceIncarnation,
		);
	},
	publishAvailability: (availability) => {
		if (!availability.available) publishSteeringReadiness([]);
		publishUplinkSteeringAvailability(availability);
		broadcastWifiState();
	},
	retryCleanup: () => applier.retryPendingCleanup(),
	retryWithdrawal: () => applier.retryPendingWithdrawal(),
	isCurrent: isDesiredSteeringStateCurrent,
});

let unsubscribeNetif: (() => void) | undefined;
let unsubscribeHealth: (() => void) | undefined;
let unsubscribeScan: (() => void) | undefined;

export async function initUplinkSteering(): Promise<void> {
	if (
		unsubscribeNetif !== undefined ||
		!(await hasCapability("client-internet"))
	)
		return;
	enableSteeringReadiness();
	const reconcile = () => {
		void coordinator.requestReconcile().catch((error: unknown) => {
			logger.warn("uplink steering reconcile failed", { err: error });
		});
	};
	unsubscribeNetif = onNetworkInterfacesChange(reconcile);
	unsubscribeHealth = onUplinkHealthChange(reconcile);
	unsubscribeScan = onUsbNetScanCommitted(reconcile);
	await coordinator.requestReconcile();
}

export function requestUplinkSteeringReconcile(): Promise<void> {
	return coordinator.requestReconcile();
}

export function stopUplinkSteeringForTest(): void {
	unsubscribeNetif?.();
	unsubscribeHealth?.();
	unsubscribeScan?.();
	coordinator.stop();
	unsubscribeNetif = undefined;
	unsubscribeHealth = undefined;
	unsubscribeScan = undefined;
}
