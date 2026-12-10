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
 * - `transport` is `null` until the selector has run at least once.
 */
import type { UpdateCapabilities, UpdateDetails } from "@ceraui/rpc/schemas";
import { logger } from "../../../helpers/logger.ts";
import { readBoardUpdates } from "../board-updates.ts";
import { readUpdateCapabilities } from "../update-capabilities.ts";
import {
	getLastTransportSelection,
	getLastTransportSelectionForProfile,
} from "../update-transport/last-selection.ts";
import { credentialDetails } from "./credential-notice-observer.ts";
import {
	inspectOsOperation,
	type OsStageReceipt,
	readStagedReceipt,
} from "./os-agent.ts";
import { readBootedOsReleaseVersion } from "./os-manifest.ts";
import { supportsOsTakeBack } from "./os-take-back.ts";
import {
	getKernelUpdateSummary,
	getOrchestratorState,
	getOsUpdateSummary,
	getPackageCheckDeferral,
} from "./runtime.ts";
import {
	type RootSlotStatus,
	readBothSlotStatus,
	readStagedActivation,
	readWaitingOsInstall,
	type StagedActivation,
} from "./slot-status.ts";
import type { OrchestratorPhase, OrchestratorState } from "./types.ts";

const STAGED_PHASES: ReadonlySet<OrchestratorPhase> = new Set([
	"os-staged",
	"os-activation-armed",
	"os-verifying",
]);

// Phases where the Updates page offers to take a waiting image back.
const WAITING_PHASES: ReadonlySet<OrchestratorPhase> = new Set([
	"os-staged",
	"os-activation-armed",
]);

export type UpdateDetailsDeps = {
	readonly loadCapabilities: () => Promise<UpdateCapabilities>;
	readonly readSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly readBootedVersion: () => Promise<string | undefined>;
	readonly readStagedReceipt: () => Promise<
		Pick<OsStageReceipt, "version" | "stagedAt" | "installedImage"> | undefined
	>;
	readonly orchestratorState: () => OrchestratorState;
	readonly readStagedActivation?: () => Promise<StagedActivation>;
	readonly inspectOsOperation?: typeof inspectOsOperation;
	readonly readWaitingOsInstall?: typeof readWaitingOsInstall;
	readonly supportsOsTakeBack?: typeof supportsOsTakeBack;
	readonly osSummary: typeof getOsUpdateSummary;
	readonly lastTransport: typeof getLastTransportSelection;
	readonly lastAptTransport?: typeof getLastTransportSelection;
	readonly credentials?: typeof credentialDetails;
	readonly kernelSummary?: typeof getKernelUpdateSummary;
	readonly packageDeferral?: typeof getPackageCheckDeferral;
};

export const defaultUpdateDetailsDeps: UpdateDetailsDeps = {
	loadCapabilities: readUpdateCapabilities,
	readSlots: () => readBothSlotStatus(),
	readBootedVersion: () => readBootedOsReleaseVersion(),
	readStagedReceipt,
	orchestratorState: getOrchestratorState,
	readStagedActivation: () => readStagedActivation(),
	inspectOsOperation,
	readWaitingOsInstall,
	supportsOsTakeBack,
	osSummary: getOsUpdateSummary,
	lastTransport: getLastTransportSelection,
	lastAptTransport: () => getLastTransportSelectionForProfile("apt"),
	credentials: credentialDetails,
	kernelSummary: getKernelUpdateSummary,
	packageDeferral: getPackageCheckDeferral,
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
	let selected: boolean | undefined;
	if (receipt && WAITING_PHASES.has(state.phase)) {
		if (bootedVersion === receipt.version) selected = true;
		else if (deps.readStagedActivation) {
			const activation = await settle(
				"staged-activation",
				deps.readStagedActivation,
			);
			if (activation === "consumed" || activation === "other-primary")
				selected = true;
			const readInstall = deps.readWaitingOsInstall;
			if (
				activation === "pending" &&
				deps.supportsOsTakeBack &&
				(await deps.supportsOsTakeBack()) &&
				deps.inspectOsOperation &&
				(await settle("rauc-operation", deps.inspectOsOperation)) === "idle" &&
				(receipt.installedImage ||
					(readInstall &&
						(await settle("staged-install", () =>
							readInstall(receipt.version, receipt.stagedAt),
						))))
			)
				selected = false;
		}
	}
	const os = deps.osSummary();
	const kernel =
		capabilities?.features.includes("kernel-apt-stage") && deps.kernelSummary
			? await settle("kernel", deps.kernelSummary)
			: undefined;
	const clock = (c: OrchestratorState["packageCheck"]) => ({
		lastAttemptAt: c.lastAttemptAt,
		lastSuccessAt: c.lastSuccessAt,
		nextAttemptAt: c.nextAttemptAt,
		consecutiveFailures: c.consecutiveFailures,
	});
	return {
		...(kernel ? { kernel } : {}),
		slots: slots
			? slots.map((slot) => ({
					...slot,
					version:
						slot.state === "booted" && slot.version === null
							? (bootedVersion ?? null)
							: slot.version,
				}))
			: null,
		os: {
			bootedVersion: bootedVersion ?? null,
			staged: receipt
				? {
						version: receipt.version,
						stagedAt: receipt.stagedAt,
						...(selected === undefined ? {} : { selected }),
					}
				: null,
			candidate: os.candidate,
			...(os.boardNotOffered || (await readBoardUpdates()) === null
				? { boardNotOffered: true }
				: {}),
			channelUnpublished: os.channelUnpublished ?? false,
		},
		checks: {
			packages: {
				...clock(state.packageCheck),
				deferred: deps.packageDeferral?.() ?? null,
			},
			os: { ...clock(state.osCheck), deferred: null },
		},
		pendingCellular: os.pendingCellular,
		transport: deps.lastTransport() ?? null,
		aptTransport: deps.lastAptTransport?.(),
		credentials: readCredentials(deps),
	};
}
