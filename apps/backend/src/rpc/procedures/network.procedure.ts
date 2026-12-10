/**
 * Network Interface Procedures
 * Wraps existing network logic from modules/network/
 */

import { existsSync } from "node:fs";
import {
	type ChangeSafetyStatus,
	changeSafetyActionOutputSchema,
	changeSafetyIdInputSchema,
	changeSafetyNoticeInputSchema,
	changeSafetyStatusSchema,
	hotspotExtraNamesStatusSchema,
	NETWORK_INGEST_UNAVAILABLE_ERROR,
	netifConfigInputSchema,
	netifConfigOutputSchema,
	netifMessageSchema,
	savedIngestStatusSchema,
	setEthernetRoleInputSchema,
	setEthernetRoleOutputSchema,
	setHotspotExtraNamesInputSchema,
	setHotspotExtraNamesOutputSchema,
	setIngestEnabledInputSchema,
	setIngestEnabledOutputSchema,
	setSavedIngestInputSchema,
	setSavedIngestOutputSchema,
	sharingPolicySchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import {
	setMockNetifConfig,
	shouldUseMocks,
} from "../../mocks/mock-service.ts";
import { mockHotspotExtraNamesCapabilities } from "../../mocks/providers/hotspot-extra-names.ts";
import { setMockNetworkIngestActive } from "../../mocks/providers/network-ingest.ts";
import { setMockGatewayActive } from "../../mocks/providers/streaming.ts";
import { getConfig } from "../../modules/config.ts";
import {
	ethernetRolePortOfSummary,
	networkChangeSafetyEnabled,
} from "../../modules/network/ethernet-role-safety.ts";
import {
	setEthernetRole,
	withEthernetRolePort,
} from "../../modules/network/ethernet-role-transition.ts";
import {
	getNetworkChangeOwner,
	networkChangeJournalPath,
	networkChangeSession,
} from "../../modules/network/network-change-runtime.ts";
import { refreshAndBroadcastNetworkIngest } from "../../modules/network/network-ingest.ts";
import {
	cleanSavedIngestUrls,
	getSavedIngestStatus,
	persistSavedIngestUrls,
	previewSavedIngestStatus,
	requestIngestAliasReconcile,
	setSavedIngestUrls,
	unusableSavedIngestUrls,
} from "../../modules/network/network-ingest-alias.ts";
import {
	persistIngestDesired,
	setIngestEnabled,
} from "../../modules/network/network-ingest-control.ts";
import {
	getNetworkInterfaces,
	handleNetif,
	netIfBuildMsg,
	readAppliedNetifConfig,
} from "../../modules/network/network-interfaces.ts";
import { sharingPolicyOwner } from "../../modules/network/uplink-steering/policy.ts";
import { requestUplinkSteeringReconcile } from "../../modules/network/uplink-steering/runtime.ts";
import { broadcastSources } from "../../modules/streaming/sources.ts";
import { hasCapability } from "../../modules/system/board-capabilities.ts";
import {
	defaultHotspotExtraNamesDeps,
	getHotspotExtraNamesStatus,
	previewHotspotExtraNamesStatus,
	setHotspotExtraNames,
} from "../../modules/wifi/hotspot-extra-names.ts";
import { broadcastMsg } from "../compat.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure
const authedProcedure = baseProcedure.use(authMiddleware);

/**
 * Get network interfaces procedure
 */
export const getNetworkInterfacesProcedure = authedProcedure
	.output(netifMessageSchema)
	.handler(() => {
		return netIfBuildMsg();
	});

/**
 * Configure network interface procedure
 */
export const configureNetworkInterfaceProcedure = authedProcedure
	.input(netifConfigInputSchema)
	.output(netifConfigOutputSchema)
	.handler(({ input, context }) => {
		// Order is load-bearing: persist the mock overlay BEFORE handleNetif,
		// whose synchronous netif broadcasts overlay `enabled`/`ip` from it via
		// netIfBuildMsg. Writing first makes those broadcasts carry the new
		// value, not the stale prior one. (undefined IP === DHCP.)
		if (shouldUseMocks()) {
			setMockNetifConfig(input.name, {
				enabled: input.enabled,
				dhcp: input.ip === undefined,
				ip: input.ip,
			});
			// Publish the overlay before the raw-map mutation so bonded-link cards
			// react immediately instead of waiting for the next 5 s poll.
			broadcastMsg("netif", netIfBuildMsg());
		}

		const observedIp = shouldUseMocks()
			? getNetworkInterfaces()[input.name]?.ip
			: input.ip;
		const outcome = handleNetif(context.ws as unknown as import("ws").default, {
			name: input.name,
			ip: observedIp ?? "",
			enabled: input.enabled,
		});

		// Under mocks the overlay is authoritative; the raw-map mutation remains a
		// best effort so dev/e2e reflects the same immediate applied readback.
		if (!shouldUseMocks() && !outcome.ok) {
			return { success: false, error: outcome.reason };
		}

		const applied = shouldUseMocks()
			? readAppliedNetifConfig(input.name)
			: outcome.ok
				? outcome.applied
				: undefined;
		if (applied === undefined) {
			return { success: false, error: "unknown_interface" as const };
		}
		return {
			success: true,
			applied,
		};
	});

/**
 * Declare an Ethernet port's role.
 *
 * Emulated hosts are refused BEFORE anything is persisted: there is no
 * NetworkManager profile to rewrite, so persisting a role the device could never
 * apply would leave the boot reconciler chasing it forever.
 */
export const setEthernetRoleProcedure = authedProcedure
	.input(setEthernetRoleInputSchema)
	.output(setEthernetRoleOutputSchema)
	.handler(async ({ input, context }) => {
		if (!shouldUseMocks() && !(await hasCapability("client-internet"))) {
			return { success: false, error: "unavailable_in_emulated_mode" as const };
		}

		// Behind the off-by-default flag, a real role change runs through the
		// network-change owner: checkpoint, candidate, confirm or automatic undo.
		const safety =
			!shouldUseMocks() && networkChangeSafetyEnabled()
				? {
						owner: getNetworkChangeOwner(),
						session: networkChangeSession(context.ws),
						answer: input.changeAnswer,
					}
				: undefined;
		return setEthernetRole(input.name, input.role, undefined, input.op, safety);
	});

/** Whether the owner may be consulted at all: flag on, or a journal to recover. */
function changeSafetyActive(): boolean {
	return (
		!shouldUseMocks() &&
		(networkChangeSafetyEnabled() || existsSync(networkChangeJournalPath()))
	);
}

const NO_CHANGE: Omit<ChangeSafetyStatus, "enabled"> = {
	pending: null,
	kept: null,
	undoIncomplete: false,
	commitIncomplete: false,
	notice: null,
};

/** The pending change, kept change and stored notice; reads the journal only. */
export const getChangeSafetyStatusProcedure = authedProcedure
	.output(changeSafetyStatusSchema)
	.handler(async () => {
		const enabled = !shouldUseMocks() && networkChangeSafetyEnabled();
		if (!changeSafetyActive()) return { enabled, ...NO_CHANGE };
		return { enabled, ...(await getNetworkChangeOwner().status()) };
	});

function refusal(error: unknown) {
	return { success: false, error: (error as Error).message };
}

/** Confirm a pending change. Only a new session over the changed path qualifies. */
export const confirmNetworkChangeProcedure = authedProcedure
	.input(changeSafetyIdInputSchema)
	.output(changeSafetyActionOutputSchema)
	.handler(async ({ input, context }) => {
		if (!changeSafetyActive()) return { success: false, error: "unavailable" };
		try {
			await getNetworkChangeOwner().confirm(
				input.id,
				networkChangeSession(context.ws),
			);
			return { success: true };
		} catch (error) {
			return refusal(error);
		}
	});

/** Undo a change someone kept with "don't undo it", from any signed-in session. */
export const undoKeptNetworkChangeProcedure = authedProcedure
	.input(changeSafetyIdInputSchema)
	.output(changeSafetyActionOutputSchema)
	.handler(async ({ input, context }) => {
		if (!changeSafetyActive()) return { success: false, error: "unavailable" };
		try {
			await getNetworkChangeOwner().undoKept(
				input.id,
				networkChangeSession(context.ws),
			);
			return { success: true };
		} catch (error) {
			return refusal(error);
		}
	});

/** Answer the stored "the box undid it" notice: make the change again, or leave it. */
export const answerNetworkChangeNoticeProcedure = authedProcedure
	.input(changeSafetyNoticeInputSchema)
	.output(changeSafetyActionOutputSchema)
	.handler(async ({ input, context }) => {
		if (!changeSafetyActive()) return { success: false, error: "unavailable" };
		const owner = getNetworkChangeOwner();
		const session = networkChangeSession(context.ws);
		try {
			if (input.answer === "leave-undone") {
				await owner.leaveUndone(input.id, session);
				return { success: true };
			}
			// Re-applying is deliberate: the owner always asks before again.
			if (!networkChangeSafetyEnabled())
				return { success: false, error: "unavailable" };
			// A stored role change re-applies inside that port's role queue, so
			// it cannot interleave with a role write on the same port.
			const notice = (await owner.status()).notice;
			const port =
				notice?.id === input.id
					? ethernetRolePortOfSummary(notice.summary)
					: undefined;
			const reapply = () =>
				owner.reapply(input.id, session, input.changeAnswer);
			const changeSafety = port
				? await withEthernetRolePort(port, reapply)
				: await reapply();
			return { success: changeSafety.kind !== "ask-before", changeSafety };
		} catch (error) {
			return refusal(error);
		}
	});

/**
 * Enable/disable a LAN RTMP/SRT network-ingest gateway (operator desired state).
 *
 * Branch order is normative:
 *   1. mocks — persist the desired state + flip BOTH mock signals (status +
 *      start-gate), rebroadcast, ZERO process spawns (dev/e2e parity);
 *   2. emulated non-mock — the systemd units do not exist → UNAVAILABLE, no spawns;
 *   3. real device — persist → reconcile units → refresh (in setIngestEnabled).
 */
export const setNetworkIngestEnabledProcedure = authedProcedure
	.input(setIngestEnabledInputSchema)
	.output(setIngestEnabledOutputSchema)
	.handler(async ({ input }) => {
		const { protocol, enabled } = input;

		if (shouldUseMocks()) {
			persistIngestDesired(protocol, enabled);
			setMockNetworkIngestActive(protocol, enabled);
			setMockGatewayActive(protocol, enabled);
			await refreshAndBroadcastNetworkIngest();
			broadcastSources();
			return { success: true, applied: { protocol, enabled } };
		}

		if (!(await hasCapability("network-ingest"))) {
			return { success: false, error: NETWORK_INGEST_UNAVAILABLE_ERROR };
		}

		const result = await setIngestEnabled(protocol, enabled);
		// A saved ingest URL is only served while its protocol is on.
		void requestIngestAliasReconcile();
		return result;
	});

/**
 * Saved ingest URLs: what is stored and whether it is served.
 *
 * On a mock or emulated host there is no carrier, so the answer is what each
 * stored URL resolves to with nothing applied.
 */
export const getSavedIngestProcedure = authedProcedure
	.output(savedIngestStatusSchema)
	.handler(async () => {
		if (shouldUseMocks() || !(await hasCapability("network-ingest")))
			return previewSavedIngestStatus(getConfig());
		return getSavedIngestStatus();
	});

/**
 * Replace the saved ingest URLs. A list with an entry that can never be served
 * is refused as a whole.
 *
 * The same branch order as the ingest toggle above:
 *   1. mocks: persist the list, spawn nothing;
 *   2. emulated non-mock: there is no carrier, nothing is stored;
 *   3. real device: persist, then reconcile the carrier.
 */
export const setSavedIngestProcedure = authedProcedure
	.input(setSavedIngestInputSchema)
	.output(setSavedIngestOutputSchema)
	.handler(async ({ input }) => {
		if (shouldUseMocks()) {
			const urls = cleanSavedIngestUrls(input.urls);
			const unusable = unusableSavedIngestUrls(urls);
			if (unusable.length > 0)
				return {
					saved: false,
					status: { state: "unsupported", entries: unusable, zones: [] },
				};
			persistSavedIngestUrls(urls);
			return { saved: true, status: previewSavedIngestStatus(getConfig()) };
		}

		if (!(await hasCapability("network-ingest")))
			return { saved: false, status: previewSavedIngestStatus(getConfig()) };

		return setSavedIngestUrls(input.urls);
	});

/**
 * Extra Wi-Fi names the hotspot also answers: the saved names (never their
 * passwords) and whether they are answered. `supported: false` on every image
 * whose release record does not list the capability.
 */
export const getHotspotExtraNamesProcedure = authedProcedure
	.output(hotspotExtraNamesStatusSchema)
	.handler(async () => {
		if (shouldUseMocks())
			return previewHotspotExtraNamesStatus(
				getConfig(),
				mockHotspotExtraNamesCapabilities(),
			);
		return getHotspotExtraNamesStatus();
	});

/**
 * Replace the extra names. A list with a problem is refused as a whole.
 *   1. mocks: check and persist with the mock capability, apply nothing;
 *   2. anything else: the module stores nothing unless the image is capable.
 */
export const setHotspotExtraNamesProcedure = authedProcedure
	.input(setHotspotExtraNamesInputSchema)
	.output(setHotspotExtraNamesOutputSchema)
	.handler(async ({ input }) => {
		if (shouldUseMocks())
			return setHotspotExtraNames(
				input,
				{
					...defaultHotspotExtraNamesDeps,
					capabilities: async () => mockHotspotExtraNamesCapabilities(),
				},
				{ apply: false },
			);
		return setHotspotExtraNames(input);
	});

export const getSharingPolicyProcedure = authedProcedure
	.output(sharingPolicySchema)
	.handler(() => sharingPolicyOwner.get());
export const setSharingPolicyProcedure = authedProcedure
	.input(sharingPolicySchema)
	.output(sharingPolicySchema)
	.handler(async ({ input }) => {
		if (!shouldUseMocks() && !(await hasCapability("client-internet")))
			throw new Error("Sharing unavailable on emulated hosts");
		return sharingPolicyOwner.set(
			input,
			shouldUseMocks() ? async () => undefined : requestUplinkSteeringReconcile,
		);
	});
