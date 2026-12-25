/**
 * `system.getUpdateDetails` (Todo 41) — the ONE read the Updates dialog uses for
 * everything the status push does not carry: both RAUC slots, the booted /
 * staged / candidate OS versions, the package and OS check clocks, a pending
 * one-time cellular approval, and the last update-transport selection.
 *
 * It is a thin aggregator over readers other todos already built and tested
 * (`readBothSlotStatus`, `readBootedOsReleaseVersion`, `readStagedReceipt`, the
 * orchestrator state, the transport recorder). It owns no policy and performs
 * no mutation; every reader that can fail degrades to `null` independently, so
 * one unreadable source never blanks the whole dialog.
 *
 * It is ADDITIVE and SEPARATE from `device-stats.raucSlot` — that S1-locked
 * scalar is untouched. Honest-absence rules, each load-bearing:
 * - `slots` is `null` unless the image declares `slot-sync` AND `rauc status`
 *   answered. A legacy image has no mirror, so its "last sync" would be a
 *   claim nothing measured.
 * - `os.staged` is reported only while the orchestrator is in a phase where a
 *   staged-but-not-yet-verified image is real; the receipt survives activation,
 *   and presenting it afterwards would call a booted image "pending restart".
 * - `os.setAside` names a version from the rollback record only while it is
 *   newer than the running one; an unreadable record or version claims nothing.
 * - Failed checks recorded before a restart into a new system are the previous
 *   system's. They are not counted while the new one is being verified, and
 *   `OS_VERIFIED` clears them.
 * - `transport` is `null` until the selector has run at least once.
 */
import type { UpdateCapabilities, UpdateDetails } from "@ceraui/rpc/schemas";
import { logger } from "../../../helpers/logger.ts";
import { spawnWithTimeout } from "../../../helpers/spawn-policy.ts";
import { readBoardUpdates } from "../board-updates.ts";
import { readUpdateCapabilities } from "../update-capabilities.ts";
import {
	getLastTransportSelection,
	getLastTransportSelectionForProfile,
} from "../update-transport/last-selection.ts";
import { credentialDetails } from "./credential-notice-observer.ts";
import { compareVersions, readStagedReceipt } from "./os-agent.ts";
import { readBootedOsReleaseVersion } from "./os-manifest.ts";
import { UpdateQuarantine } from "./quarantine.ts";
import {
	getKernelUpdateSummary,
	getOrchestratorState,
	getOsUpdateSummary,
	getPackageCheckDeferral,
} from "./runtime.ts";
import {
	earlierSystemSlotName,
	type RootSlotStatus,
	readBothSlotStatus,
} from "./slot-status.ts";
import type { OrchestratorPhase, OrchestratorState } from "./types.ts";

/** The standby slot is being written, or is about to be: it holds nothing whole. */
const STANDBY_WRITE_PHASES: ReadonlySet<OrchestratorPhase> = new Set([
	"syncing",
	"os-staging",
]);
const STAGED_PHASES: ReadonlySet<OrchestratorPhase> = new Set([
	"os-staged",
	"os-activation-armed",
	"os-verifying",
]);

export type UpdateDetailsDeps = {
	readonly loadCapabilities: () => Promise<UpdateCapabilities>;
	readonly bootCheckFailed?: () => Promise<boolean>;
	readonly readSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly readBootedVersion: () => Promise<string | undefined>;
	readonly readStagedReceipt: () => Promise<
		{ readonly version: string; readonly stagedAt: number } | undefined
	>;
	readonly orchestratorState: () => OrchestratorState;
	readonly osSummary: typeof getOsUpdateSummary;
	readonly lastTransport: typeof getLastTransportSelection;
	readonly lastAptTransport?: typeof getLastTransportSelection;
	readonly credentials?: typeof credentialDetails;
	readonly kernelSummary?: typeof getKernelUpdateSummary;
	readonly packageDeferral?: typeof getPackageCheckDeferral;
	readonly readSetAsideVersions?: () => Promise<readonly string[]>;
	readonly compareVersions?: typeof compareVersions;
};

export const defaultUpdateDetailsDeps: UpdateDetailsDeps = {
	loadCapabilities: readUpdateCapabilities,
	readSlots: () => readBothSlotStatus(),
	bootCheckFailed: async () => {
		const result = await spawnWithTimeout(
			[
				"systemctl",
				"is-failed",
				"--quiet",
				"ceralive-healthcheck.service",
				"ceralive-mark-good.service",
			],
			{ timeoutMs: 3000 },
		);
		return result.exitCode === 0;
	},
	readBootedVersion: () => readBootedOsReleaseVersion(),
	readStagedReceipt,
	orchestratorState: getOrchestratorState,
	osSummary: getOsUpdateSummary,
	lastTransport: getLastTransportSelection,
	lastAptTransport: () => getLastTransportSelectionForProfile("apt"),
	credentials: credentialDetails,
	kernelSummary: getKernelUpdateSummary,
	packageDeferral: getPackageCheckDeferral,
	readSetAsideVersions: () => new UpdateQuarantine().readOsVersions(),
	compareVersions,
};

async function settle<T>(
	label: string,
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		logger.debug("update-details: reader unavailable", { label, error });
		return undefined;
	}
}

function readCredentials(
	deps: UpdateDetailsDeps,
): NonNullable<UpdateDetails["credentials"]> {
	try {
		return deps.credentials?.() ?? { expiresAt: null, state: "unavailable" };
	} catch {
		return { expiresAt: null, state: "unavailable" };
	}
}

/** The version most recently gone back from that is newer than the running one. */
async function readSetAside(
	deps: UpdateDetailsDeps,
	bootedVersion: string | undefined,
): Promise<string | undefined> {
	const newer = deps.compareVersions;
	if (!bootedVersion || !newer) return undefined;
	const versions = (await deps.readSetAsideVersions?.()) ?? [];
	for (const version of [...versions].reverse())
		if (await newer(version, bootedVersion)) return version;
	return undefined;
}

export async function readUpdateDetails(
	deps: UpdateDetailsDeps = defaultUpdateDetailsDeps,
): Promise<UpdateDetails> {
	const state = deps.orchestratorState();
	const capabilities = await settle("capabilities", deps.loadCapabilities);
	const slotSync =
		capabilities?.mode === "capable" &&
		capabilities.features.includes("slot-sync");
	const [slots, bootedVersion, receipt] = await Promise.all([
		slotSync ? settle("slots", deps.readSlots) : Promise.resolve(undefined),
		settle("booted-version", deps.readBootedVersion),
		STAGED_PHASES.has(state.phase)
			? settle("staged-receipt", deps.readStagedReceipt)
			: Promise.resolve(undefined),
	]);
	// A write may have started while the slots were being read.
	const standbyWritten = [state, deps.orchestratorState()].some(({ phase }) =>
		STANDBY_WRITE_PHASES.has(phase),
	);
	const earlierSystem =
		slots && !standbyWritten ? earlierSystemSlotName(slots) : undefined;
	const setAside = await settle("set-aside", () =>
		readSetAside(deps, bootedVersion),
	);
	const newSystemVerifying =
		state.phase === "os-verifying" &&
		receipt !== undefined &&
		receipt.version === bootedVersion;
	const bootCheckFailed =
		newSystemVerifying &&
		deps.bootCheckFailed &&
		(await settle("boot-check", deps.bootCheckFailed)) &&
		deps.orchestratorState().phase === "os-verifying";
	const os = deps.osSummary();
	const kernel =
		capabilities?.features.includes("kernel-apt-stage") && deps.kernelSummary
			? await settle("kernel", deps.kernelSummary)
			: undefined;
	const clock = (c: OrchestratorState["packageCheck"]) => ({
		lastAttemptAt: c.lastAttemptAt,
		lastSuccessAt: c.lastSuccessAt,
		nextAttemptAt: c.nextAttemptAt,
		consecutiveFailures: newSystemVerifying ? 0 : c.consecutiveFailures,
	});
	return {
		...(kernel ? { kernel } : {}),
		slots: slots
			? slots.map(
					({
						installedAt: _,
						mirrorUnknown: __,
						fallenBackFrom: ___,
						...slot
					}) => ({
						...slot,
						version:
							slot.state === "booted" && slot.version === null
								? (bootedVersion ?? null)
								: slot.version,
						...(slot.name === earlierSystem
							? { holdsEarlierSystem: true }
							: {}),
					}),
				)
			: null,
		os: {
			bootedVersion: bootedVersion ?? null,
			...(bootCheckFailed ? { bootCheckFailed: true } : {}),
			staged: receipt
				? { version: receipt.version, stagedAt: receipt.stagedAt }
				: null,
			candidate: os.candidate,
			...(os.boardNotOffered || (await readBoardUpdates()) === null
				? { boardNotOffered: true }
				: {}),
			channelUnpublished: os.channelUnpublished ?? false,
			...(setAside ? { setAside: { version: setAside } } : {}),
		},
		checks: {
			packages: {
				...clock(state.packageCheck),
				deferred: deps.packageDeferral?.() ?? null,
			},
			os: {
				...clock(state.osCheck),
				deferred: null,
				...(os.checkFoundSetAside ? { foundSetAside: true } : {}),
			},
		},
		pendingCellular: os.pendingCellular,
		transport: deps.lastTransport() ?? null,
		aptTransport: deps.lastAptTransport?.(),
		credentials: readCredentials(deps),
	};
}
