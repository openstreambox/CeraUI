import { boardUpdateAdmissionAllowed } from "./board-update-admission.ts";
import { idleActionPolicy } from "./idle-action-policy.ts";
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

// allow: SIZE_OK — legacy update coordinator owns the shared discovery/install/recovery latches; new admission parsing stays in leaf modules.
import { randomUUID } from "node:crypto";
import {
	type AptReachability as AptReachabilityWire,
	aptReachabilitySchema,
	type UpdatePackage,
	type UpdatePreflightReason,
} from "@ceraui/rpc";
import { holdUpdateProgress } from "@ceraui/rpc/package-progress";
import type {
	UpdateCapabilities,
	UpdateOutcome,
	UpdateTarget,
} from "@ceraui/rpc/schemas";
import {
	assertOwnerMayRead,
	type EffectOwner,
	isOwnerEnded,
} from "../../helpers/effect-owner.ts";
import { invariant } from "../../helpers/invariant.ts";
import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import {
	type SpawnWithTimeoutResult,
	spawnWithTimeout,
} from "../../helpers/spawn-policy.ts";
import { getms, oneHour, oneMinute } from "../../helpers/time.ts";
import { isDevelopment } from "../../mocks/mock-config.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { updateGwWrapper } from "../network/gateways.ts";
import { setup } from "../setup.ts";
import { notePlannedShutdown } from "../streaming/armed-stream-marker.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";
import {
	AptAllRefusalError,
	admittedTargets,
	assertPinnedInstallSimulation,
	buildAptAllDiscoveryArgs,
	buildAptAllDownloadArgs,
	buildAptAllInstallArgs,
	discoverAptAllPackages,
	type PinnedAptPackage,
} from "./apt-all-packages.ts";
import {
	logAptAllRefusal,
	resetAptAllRefusalLogForTest,
} from "./apt-all-refusal-log.ts";
import { cleanAptCache } from "./apt-cache-clean.ts";
/* Software updates */
import { APT_PACKAGE_NAME_RE } from "./apt-package-name.ts";
import {
	deriveUpdateProgress,
	PHASE_MARKERS,
	type SoftUpdateStatus,
	withoutNumber,
} from "./apt-progress.ts";
import {
	type AptReachability,
	defaultAptReachabilityDeps,
	deriveVerdict,
	probeAptReachability,
} from "./apt-reachability.ts";
import {
	defaultAptSpaceDeps,
	preflightAptSpace,
} from "./apt-space-admission.ts";
import { AptPreflightError } from "./apt-space-parser.ts";
import {
	type AptTransferAdmission,
	abortAptTransferForStream,
	captureAptTransferAdmission,
} from "./apt-transfer-abort.ts";
import {
	type AptTransaction,
	classifyAptFetchFailure,
	legacyAptTransaction,
	openPinnedAptTransaction,
} from "./apt-transport.ts";
import {
	installFamily,
	normalizeAptCommandFailure,
} from "./apt-transport-result.ts";
import {
	hasCapability,
	isBoardCapabilityDenied,
} from "./board-capabilities.ts";
import {
	firstPartyOffer,
	legacyCeraliveOffer,
	reconcileCeraliveUpdateNotice,
	retireCeraliveUpdateOffer,
	standingCeraliveOffer,
	unfinishedAptWork,
	withdrawCeraliveOfferIfInstalled,
} from "./ceralive-update-notice.ts";
import {
	logParseError as logCliParseError,
	type ParseError,
	type ParseResult,
	parseFail,
	parseOk,
} from "./cli-parse.ts";
import {
	requestCompletionReboot,
	resetCompletionRebootForTest,
} from "./deferred-completion-reboot.ts";
import {
	assertDisruptiveActionFree,
	DisruptiveActionRefusal,
	isDisruptiveActionPending,
	resetDisruptiveActionReservationForTest,
} from "./disruptive-action-reservation.ts";
import {
	activeImageAptSource,
	dpkgInterrupted,
	imageAptSourceArgs,
	imageAptSourceInUse,
	imageAptSourceMode,
	imageClockUsable,
	redactImageAptSecret,
	refreshedImageSuites,
} from "./image-apt-source.ts";
import { readImageOwnedPackages } from "./image-owned-packages.ts";
import {
	createInstallLaunchFence,
	type InstallAttempt,
	type InstallAttemptState,
	type StreamFenceVerdict,
} from "./install-launch-fence.ts";
import { classifyPackageLayer } from "./package-layer.ts";
import { getBootReadiness } from "./readiness.ts";
import { readUpdateOutcome } from "./software-update-outcome.ts";
import {
	pendingAwareAptSpaceDeps,
	runLegacyPackageEffects,
} from "./software-update-pending-effects.ts";
import {
	DetachedAptLaunchRefusedError,
	DetachedAptServiceCleanupError,
	recoverDetachedAptUpgrade,
	runDetachedAptAll,
	runDetachedAptUpgrade,
	type SoftwareUpdateOutputHandlers,
} from "./software-update-process.ts";
import {
	isSoftwareUpdateRecoveryInconclusive,
	recoverSoftwareUpdateWithCoordination,
	resetSoftwareUpdateRecovery,
} from "./software-update-recovery.ts";
import {
	type CommitExitHook,
	finishSoftwareUpdateRestart,
} from "./software-update-restart.ts";
import { defaultDetachedAptServiceDeps } from "./software-update-service.ts";
import { isStreamConfirmedIdle } from "./stream-liveness-source.ts";
import { reconcileAptChannel } from "./update-apt-channel.ts";
import {
	readUpdateCapabilities,
	UpdateCapabilityReadError,
} from "./update-capabilities.ts";
import {
	PendingPackageSuccessError,
	pendingPackageSuccess,
} from "./update-orchestrator/pending-success-fence.ts";
import { getRecoveredUpdateExitHook } from "./update-orchestrator/recovery-exit-gate.ts";
import {
	packageConsentStillCurrent,
	readPackageCellularConsent,
} from "./update-settings.ts";
import {
	deriveUpdateIdentity,
	deriveUpdateState,
	type UpdateCheckFailureReason,
	type UpdateFailure,
	type UpdateIdentity,
	type UpdateState,
} from "./update-state.ts";
import { onlyMeteredUplinksRemain } from "./update-transport/executor.ts";

let availableUpdates:
	| {
			package_count: number;
			download_size?: string;
	  }
	| null
	| false = aptUpdatesEnabled() ? null : false;

export type { SoftUpdateStatus } from "./apt-progress.ts";

let softUpdateStatus: SoftUpdateStatus | null = null;
let aptGetUpdating = false;
let aptDiscoveryRunning = false;
let aptGetUpdateFailures = 0;
let aptHeldBackPackages: string | undefined;
let actionableAppPackages: string[] = [];
let actionableAllPackages: PinnedAptPackage[] = [];
let aptAllRefusal: AptAllRefusalError | null = null;
let aptAllMode = false;
/** Whether the last discovery was the capable image's (apt-all-packages) one. */
export function isAptAllDiscovery(): boolean {
	return aptAllMode;
}
let discoveredPackages: UpdatePackage[] = [];
let lastAptReachability: AptReachabilityWire | undefined;
// A start accepted behind a running check waits here and tries again.
type DelayedStartTimer = {
	readonly set: (run: () => void, delayMs: number) => unknown;
	readonly clear: (handle: unknown) => void;
};
const defaultDelayedStartTimer: DelayedStartTimer = {
	set: (run, delayMs) => {
		const timer = setTimeout(run, delayMs);
		timer.unref?.();
		return timer;
	},
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
let delayedStartTimer = defaultDelayedStartTimer;
let delayedSoftwareUpdateStart: unknown;

/** Test seam: the delayed start's timer (null restores it). */
export function setDelayedStartTimerForTest(
	timer: DelayedStartTimer | null,
): void {
	delayedStartTimer = timer ?? defaultDelayedStartTimer;
}
let softwareUpdateRecoveryRetryTimer: ReturnType<typeof setTimeout> | undefined;
const SOFTWARE_UPDATE_RECOVERY_RETRY_MS = 3_000;
const APT_REFRESH_TIMEOUT_MS = 5 * oneMinute;
const APT_DISCOVERY_TIMEOUT_MS = 2 * oneMinute;
// One local `apt-cache policy` read of an offered package for the CeraLive
// notice: a read that stalls this long is no proof, and Install waits on the
// check, so it is kept short.
const CERALIVE_POLICY_READ_TIMEOUT_MS = 15_000;
// A backstop only: apt's own per-connection timeouts end a stalled fetch first.
const APT_DOWNLOAD_TIMEOUT_MS = 60 * oneMinute;

type AptReachabilityProbe = (options?: {
	readonly maxAgeMs?: number;
	/** Whom the probe is run for: its commands and its cache write. */
	readonly owner?: EffectOwner;
}) => Promise<AptReachability>;

const EMULATED_APT_REACHABILITY: AptReachability = {
	ipv4: "ok",
	ipv6: "ok",
	used: "any",
	verdict: "any",
	detail: [],
};

const defaultAptReachabilityProbe: AptReachabilityProbe = async (options) =>
	shouldUseMocks()
		? EMULATED_APT_REACHABILITY
		: probeAptReachability({ ...defaultAptReachabilityDeps, ...options });

let aptReachabilityProbe: AptReachabilityProbe = defaultAptReachabilityProbe;

export function setAptReachabilityProbeForTest(
	probe: AptReachabilityProbe,
): void {
	aptReachabilityProbe = probe;
}

export function resetAptReachabilityProbeForTest(): void {
	aptReachabilityProbe = defaultAptReachabilityProbe;
}

async function prepareAptNetwork(
	options?: { readonly maxAgeMs?: number },
	// The install the network is prepared for (image apt source). Without one
	// every call below is made exactly as it always was.
	owner?: EffectOwner,
): Promise<AptReachability> {
	if (!aptUpdatesEnabled()) throw new Error("updates_disabled");
	assertOwnerMayRead(owner, "the board's capabilities");
	if (!(await hasCapability("os-updates")))
		return owner
			? aptReachabilityProbe({ ...options, owner })
			: aptReachabilityProbe(options);
	// An install on an image with its own apt source never asks for the host's
	// default-route election. The election is the network module's: it changes
	// the route of the whole device, and an install that a stream ends must
	// not have set one in motion. Its unbound apt runs go by what a fresh probe
	// of the route as it is finds, and the install is refused if that is
	// unreachable. (Its pinned runs use their own routing table.)
	if (owner) return aptReachabilityProbe({ maxAgeMs: 0, owner });
	const repaired = await updateGwWrapper(true);
	if (!repaired) {
		logger.warn("Apt preflight refused: host default-route repair failed");
		return deriveVerdict([]);
	}
	// A bound NIC probe is not evidence for apt's unbound sockets after a route change.
	return aptReachabilityProbe({ maxAgeMs: 0 });
}

// Whether packages may use a metered link. An unreadable or invalid setting
// (null) counts as no; an install that has ended does not read it any more.
async function consentsToMeteredLinks(owner?: EffectOwner): Promise<boolean> {
	assertOwnerMayRead(owner, "the packages-over-cellular setting");
	return (await readPackageCellularConsent()) === true;
}

// An image that routes `apt_uid` gets the OS transfers' per-transaction selector and pin.
// `admission.owner` is the install this network is opened for (image apt
// source): every command of its probes and routing is then run for it, and
// refused once it has ended (OwnerEndedError).
// `mayCost`: this run may use a metered link whatever the settings say. The
// uplink gates before an automatic check and an install only see which links
// are joined, and a joined Wi-Fi without internet passes them.
async function openAptNetwork(
	capabilities: UpdateCapabilities,
	mayCost: boolean,
	options?: { readonly maxAgeMs?: number },
	admission?: AptTransferAdmission,
): Promise<AptTransaction> {
	if (!aptUpdatesEnabled()) throw new Error("updates_disabled");
	if (
		(await hasCapability("os-updates")) &&
		capabilities.mode === "capable" &&
		capabilities.features.includes("transport-uidrange")
	) {
		if (mayCost) return openPinnedAptTransaction(admission);
		const current = packageConsentStillCurrent();
		const allowed = await consentsToMeteredLinks(admission?.owner);
		return openPinnedAptTransaction(admission, () => allowed && current());
	}
	return legacyAptTransaction(
		await prepareAptNetwork(options, admission?.owner),
	);
}

function aptReachabilityWire(
	reachability: AptReachability,
): AptReachabilityWire {
	return aptReachabilitySchema.parse({
		ipv4: reachability.ipv4,
		ipv6: reachability.ipv6,
		used: reachability.used,
	});
}

const defaultAptCommandRunner: typeof spawnWithTimeout = (argv, options) =>
	spawnWithTimeout(argv, options);
let aptCommandRunner = defaultAptCommandRunner;
export function setAptCommandRunnerForTest(
	runner: typeof spawnWithTimeout | null,
): void {
	aptCommandRunner = runner ?? defaultAptCommandRunner;
}

export async function runAptCommand(
	argv: string[],
	timeoutMs: number,
	signal?: AbortSignal,
	// Whom the command is run for: refused before it starts once that owner
	// has ended (effect-owner.ts).
	owner?: EffectOwner,
): Promise<SpawnWithTimeoutResult> {
	assertDisruptiveActionFree();
	pendingPackageSuccess.assertEffectsAllowed();
	try {
		const result = await aptCommandRunner(argv, {
			timeoutMs,
			env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: undefined },
			...(signal ? { signal } : {}),
			...(owner ? { owner } : {}),
		});
		pendingPackageSuccess.assertEffectsAllowed();
		return result;
	} catch (error) {
		if (
			error instanceof PendingPackageSuccessError ||
			error instanceof DisruptiveActionRefusal
		)
			throw error;
		return normalizeAptCommandFailure(error);
	}
}

let availableIdentity: UpdateIdentity | null = null;
let currentUpdateIdentity: UpdateIdentity | null = null;
let lastUpdateFailure: UpdateFailure | null = null;
let installDiscoveryFailure: UpdateFailure | undefined;
/** The failure of an install that dpkg had already begun, or ended itself. */
let dpkgFailureId: string | undefined;
let lastUpdateSucceeded = false;
let lastPreflightFailure: UpdatePreflightReason | null = null;
let lastCleanupWarning: Extract<
	UpdateState,
	{ kind: "success" }
>["cleanup_warning"];

// Distinguish a failed check from "up to date", and an empty result from no check.
let lastCheckFailure: UpdateCheckFailureReason | null = null;
let lastCheckedAt: number | null = null;

function failCurrentCheck(reason: UpdateCheckFailureReason): void {
	lastCheckFailure = reason;
}

// Synchronous start refusals. Post-acceptance limits are in root AGENTS.md's
// "D8 stream/update admission: what it does NOT cover", item (c).
export type UpdateStartRefusal =
	| "updates_disabled"
	| "streaming"
	| "already_updating"
	| "check_unavailable";

export type UpdateStartOutcome =
	| { started: true }
	| { started: false; reason: UpdateStartRefusal };

function refuseUpdateStart(reason: UpdateStartRefusal): UpdateStartOutcome {
	const decision = reason === "streaming" ? idleActionPolicy("update") : null;
	logger.warn(
		decision && !decision.allowed
			? decision.message
			: `Software update refused: ${reason}`,
	);
	return { started: false, reason };
}

export function aptUpdatesEnabled(): boolean {
	return (
		setup.apt_update_enabled !== false &&
		boardUpdateAdmissionAllowed() &&
		!isBoardCapabilityDenied("os-updates")
	);
}

export function getAvailableUpdates() {
	return availableUpdates;
}

export function getSoftUpdateStatus() {
	return softUpdateStatus;
}

export function isUpdating() {
	return softUpdateStatus != null;
}

// Test seam, mirroring the reset*Runner seams below: drops the in-flight latch
// and the last terminal outcome so a suite that leaves an update mid-flight
// cannot refuse the next test's start with `already_updating`.
export function resetSoftwareUpdateState(): void {
	if (delayedSoftwareUpdateStart)
		delayedStartTimer.clear(delayedSoftwareUpdateStart);
	if (softwareUpdateRecoveryRetryTimer) {
		clearTimeout(softwareUpdateRecoveryRetryTimer);
	}
	delayedSoftwareUpdateStart = undefined;
	softwareUpdateRecoveryRetryTimer = undefined;
	resetSoftwareUpdateRecovery();
	lastInstallUnitVerdict = "not-probed";
	installUnitPinned = false;
	installUnitProof = undefined;
	installUnitProofFailing = false;
	launchTicket = null;
	refusedLaunches = new WeakMap();
	failedInstallCleanup = false;
	aptDiscoveryRunning = false;
	softUpdateStatus = null;
	currentUpdateIdentity = null;
	lastUpdateFailure = null;
	installDiscoveryFailure = undefined;
	dpkgFailureId = undefined;
	lastUpdateSucceeded = false;
	lastCheckFailure = null;
	lastPreflightFailure = null;
	lastCleanupWarning = undefined;
	lastCheckedAt = null;
	lastAptReachability = undefined;
	actionableAppPackages = [];
	actionableAllPackages = [];
	aptAllRefusal = null;
	resetAptAllRefusalLogForTest();
	aptAllMode = false;
	discoveredPackages = [];
	launchFence.reset();
	publishedAttemptEnd = null;
	attemptEnds = new WeakMap();
}

export type SoftwareUpdateRecoveryDeps = {
	readonly recover: typeof recoverDetachedAptUpgrade;
	readonly scheduleRetry: (retry: () => void) => void;
	readonly resumePeriodicChecks: () => void;
};

function scheduleSoftwareUpdateRecoveryRetry(retry: () => void): void {
	if (softwareUpdateRecoveryRetryTimer) return;
	softwareUpdateRecoveryRetryTimer = setTimeout(() => {
		softwareUpdateRecoveryRetryTimer = undefined;
		retry();
	}, SOFTWARE_UPDATE_RECOVERY_RETRY_MS);
	softwareUpdateRecoveryRetryTimer.unref?.();
}

const defaultSoftwareUpdateRecoveryDeps: SoftwareUpdateRecoveryDeps = {
	recover: recoverDetachedAptUpgrade,
	scheduleRetry: scheduleSoftwareUpdateRecoveryRetry,
	resumePeriodicChecks: periodicCheckForSoftwareUpdates,
};

export { isSoftwareUpdateRecoveryInconclusive };

export function getUpdateState(): UpdateState {
	const available =
		availableUpdates === false
			? false
			: availableUpdates && availableIdentity
				? {
						identity: availableIdentity,
						package_count: availableUpdates.package_count,
						...(availableUpdates.download_size !== undefined
							? { download_size: availableUpdates.download_size }
							: {}),
						...(discoveredPackages.length > 0
							? { packages: discoveredPackages }
							: {}),
						actionable_count: aptAllMode
							? actionableAllPackages.length
							: actionableAppPackages.length,
					}
				: null;
	return deriveUpdateState({
		checking: aptGetUpdating || aptDiscoveryRunning,
		available,
		updating:
			softUpdateStatus && softUpdateStatus.result === undefined
				? softUpdateStatus
				: null,
		failure: lastUpdateFailure,
		succeeded: lastUpdateSucceeded,
		preflightFailure: lastPreflightFailure,
		...(lastCleanupWarning === undefined
			? {}
			: { cleanupWarning: lastCleanupWarning }),
		checkFailure: lastCheckFailure,
		checkedAt: lastCheckedAt,
		...(lastAptReachability !== undefined
			? { reachability: lastAptReachability }
			: {}),
	});
}

function broadcastUpdateState() {
	const state = getUpdateState();
	// Image apt source: an install's terminal frame goes out once. A state-only
	// frame that would repeat it is not sent; any other state is.
	if (publishedAttemptEnd !== null) {
		if (imageAptSourceInUse() && JSON.stringify(state) === publishedAttemptEnd)
			return;
		publishedAttemptEnd = null;
	}
	broadcastMsg("status", { update_state: state });
}

// Auto-reboot runner DI seam: default runs the real argv-only run(); tests spy it.
type RebootRunner = (bin: string, args: string[]) => void | Promise<void>;

const defaultRebootRunner: RebootRunner = async (bin, args) => {
	await run(bin, args);
};

let rebootRunner: RebootRunner = defaultRebootRunner;

export function setRebootRunner(
	runner: (bin: string, args: string[]) => void,
): void {
	rebootRunner = (bin, args) => {
		const completion: unknown = runner(bin, args);
		return completion instanceof Promise
			? completion.then(() => undefined)
			: undefined;
	};
}

export function resetRebootRunner(): void {
	resetCompletionRebootForTest();
	resetDisruptiveActionReservationForTest();
	rebootRunner = defaultRebootRunner;
}

// Gate on isDevelopment() so a dev host is never rebooted after an update.
export function rebootAfterUpdate(): void {
	if (!isDevelopment())
		requestCompletionReboot(() => rebootRunner("systemctl", ["reboot"]));
}

export type AptUpgradeSummary = {
	readonly upgradeCount: number;
	readonly downloadSize?: string;
	readonly ceralivePackages: boolean;
	readonly packages: string[];
};

export function parseUpgradePackageCount(text: string): ParseResult<number> {
	const upgradedCount = text.match(/(\d+) upgraded/)?.[1];
	const newlyInstalledCount = text.match(/, (\d+) newly installed/)?.[1];
	if (upgradedCount === undefined || newlyInstalledCount === undefined) {
		return parseFail(
			"parseAptUpgradeSummary",
			"missing upgraded/newly installed counts",
			text,
		);
	}

	return parseOk(
		Number.parseInt(upgradedCount, 10) +
			Number.parseInt(newlyInstalledCount, 10),
	);
}

export function parseUpgradeDownloadSize(text: string): ParseResult<string> {
	const value = text
		.split("Need to get ")[1]
		?.split(/\/|( of archives)/)[0]
		?.trim();
	if (value === undefined || value.length === 0) {
		return parseFail(
			"parseAptUpgradeSummary",
			"missing Need to get download-size line",
			text,
		);
	}
	return parseOk(value);
}

export { ceralivePackageList } from "./package-layer.ts";

// Reboot instead of just restarting CeraUI if we've updated packages matching this list.
// The whole prefix of the Jetson packages: "l4t" alone is also in Debian's libcurl4t64.
const rebootPackageList = [
	"nvidia-l4t-",
	"ceralive-linux-",
	"ceralive-network-config",
];

export function parseHeldBackPackages(packages: string): string[] {
	const names = packages
		.trim()
		.split(/\s+/)
		.filter((n) => n.length > 0);
	for (const name of names) {
		invariant(
			APT_PACKAGE_NAME_RE.test(name),
			`invalid package name in held-back list: ${name}`,
		);
	}
	return names;
}

// The reporting-side reader of the same block `parseHeldBackPackages` feeds to an
// argv. It DROPS a name that fails the charset instead of throwing, because this
// list is informational: a malformed entry must cost the operator one row, never
// the whole discovery cycle. The argv path stays fail-loud.
export function parseKeptBackPackageNames(stdout: string): string[] {
	const section = parseAptPackageList(
		stdout,
		"The following packages have been kept back:\n",
	);
	if (!section.ok || section.value === undefined) return [];
	return section.value
		.split(/\s+/)
		.filter((name) => name.length > 0 && APT_PACKAGE_NAME_RE.test(name));
}

// A package named in both lists remains kept-back, rather than installable.
export function buildDiscoveredPackages(
	upgradable: readonly string[],
	keptBack: readonly string[],
): UpdatePackage[] {
	const held = new Set(keptBack);
	const seen = new Set<string>();
	const ordered: string[] = [];
	for (const name of [...upgradable, ...keptBack]) {
		if (name.length === 0 || seen.has(name)) continue;
		seen.add(name);
		ordered.push(name);
	}
	return ordered.map((name) => {
		const layer = classifyPackageLayer(name);
		const isKeptBack = held.has(name);
		return {
			name,
			layer,
			...(isKeptBack ? { kept_back: true as const } : {}),
			actionable: layer === "app" && !isKeptBack,
		};
	});
}

export function actionableAppNames(
	packages: readonly UpdatePackage[],
): string[] {
	return packages
		.filter((entry) => entry.actionable === true)
		.map((entry) => entry.name)
		.sort();
}

export function buildAptInstallArgs(packages: string[]): string[] {
	return ["install", "--assume-no", ...packages];
}

export function buildAptDiscoveryArgs(
	verdict: AptReachability["verdict"],
): string[] {
	return [
		"/usr/bin/apt-get",
		"dist-upgrade",
		"--assume-no",
		...aptFamilyArgs(verdict),
	];
}

async function getCapableUpdateSize(
	reachability: AptReachability,
	refresh?: string,
	// Image apt source, an install's own discovery: once its attempt no longer
	// owns the install, it starts no further command and writes nothing.
	owner: InstallOwner = null,
): Promise<SoftwareUpdateError> {
	const stale = () => !owns(owner);
	const effects = effectOwner(owner);
	const runApt = (argv: string[], timeoutMs: number) =>
		runAptCommand(argv, timeoutMs, undefined, effects);
	if (stale()) return "discovery_failed";
	aptAllMode = true;
	aptAllRefusal = null;
	pendingPackageSuccess.assertEffectsAllowed();
	await reconcileAptChannel("capable");
	if (stale()) return "discovery_failed";
	const simulation = await runApt(
		buildAptAllDiscoveryArgs(aptFamilyArgs(reachability.verdict)),
		APT_DISCOVERY_TIMEOUT_MS,
	);
	if (stale()) return "discovery_failed";
	if (simulation.exitCode !== 0) {
		logAptAllRefusal(
			new AptAllRefusalError("discovery_failed", "simulation", {
				exit: simulation.exitCode,
				detail: simulation.stderr,
			}),
		);
		failCurrentCheck("discovery_failed");
		return "discovery_failed";
	}
	const holds = await runApt(
		["/usr/bin/apt-mark", "showhold"],
		APT_DISCOVERY_TIMEOUT_MS,
	);
	if (stale()) return "discovery_failed";
	if (holds.exitCode !== 0) {
		logAptAllRefusal(
			new AptAllRefusalError("discovery_failed", "held-packages", {
				exit: holds.exitCode,
				detail: holds.stderr,
			}),
		);
		failCurrentCheck("discovery_failed");
		return "discovery_failed";
	}
	const imageOwned = await readImageOwnedPackages(effects);
	if (stale()) return "discovery_failed";
	try {
		const sourcePolicy = await runApt(
			["/usr/bin/apt-cache", ...imageAptSourceArgs(), "policy"],
			APT_DISCOVERY_TIMEOUT_MS,
		);
		if (stale()) return "discovery_failed";
		if (sourcePolicy.exitCode !== 0)
			throw new AptAllRefusalError("discovery_failed", "source-policy", {
				exit: sourcePolicy.exitCode,
				detail: sourcePolicy.stderr,
			});
		const result = await discoverAptAllPackages(
			simulation.stdout,
			holds.stdout,
			async (name) => {
				const policy = await runApt(
					["/usr/bin/apt-cache", ...imageAptSourceArgs(), "policy", name],
					APT_DISCOVERY_TIMEOUT_MS,
				);
				if (policy.exitCode !== 0)
					throw new AptAllRefusalError("discovery_failed", "package-policy", {
						exit: policy.exitCode,
						detail: policy.stderr,
					});
				return policy.stdout;
			},
			sourcePolicy.stdout,
			imageOwned.names,
			activeImageAptSource(),
		);
		if (stale()) return "discovery_failed";
		if (result.withheld.length > 0)
			logger.info(
				"Package updates withheld: the system image ships these packages itself",
				{
					packages: result.withheld.map(
						({ name, version }) => `${name}=${version}`,
					),
					record: imageOwned.source,
				},
			);
		pendingPackageSuccess.assertEffectsAllowed();
		aptAllRefusal = null;
		// A successful check rediscovers the offer after a pre-launch failure.
		if (
			lastUpdateFailure === installDiscoveryFailure ||
			(activeImageAptSource() !== undefined && packageFailedBeforeLaunch())
		) {
			lastUpdateFailure = null;
			installDiscoveryFailure = undefined;
			lastPreflightFailure = null;
		}
		actionableAllPackages = result.actionable;
		discoveredPackages = result.packages;
		const packageNames = result.packages.map((item) => item.name);
		availableIdentity =
			packageNames.length > 0
				? deriveUpdateIdentity(packageNames, packageNames.length)
				: null;
		availableUpdates = { package_count: packageNames.length };
		broadcastMsg("status", {
			available_updates: availableUpdates,
			update_state: getUpdateState(),
		});
		// The image's own source is not the first-party archive: no CeraLive offer.
		if (imageAptSourceInUse())
			retireCeraliveUpdateOffer("the image ships its own apt source");
		else if (refresh !== undefined)
			await reconcileCeraliveUpdateNotice(
				firstPartyOffer(
					result.packages,
					sourcePolicy.stdout,
					simulation.stdout,
					refresh,
					keptBackNames(simulation.stdout),
					result.withheld,
				),
				(argv) => runAptCommand(argv, CERALIVE_POLICY_READ_TIMEOUT_MS),
			);
		return null;
	} catch (error) {
		if (!(error instanceof AptAllRefusalError)) throw error;
		if (stale()) return "discovery_failed";
		logAptAllRefusal(error);
		aptAllRefusal = error;
		actionableAllPackages = [];
		availableUpdates = null;
		availableIdentity = null;
		discoveredPackages = [];
		lastUpdateFailure = { reason: error.reason };
		notificationBroadcast(
			"ceralive_update_failed",
			"error",
			"The software update was refused. Open Settings → Software Updates to see the reason.",
			0,
			true,
			true,
		);
		broadcastMsg("status", {
			available_updates: availableUpdates,
			update_state: getUpdateState(),
		});
		return "discovery_failed";
	}
}

function aptFamilyArgs(verdict: AptReachability["verdict"]): readonly string[] {
	if (verdict === "force_ipv4") return ["-o", "Acquire::ForceIPv4=true"];
	if (verdict === "force_ipv6") return ["-o", "Acquire::ForceIPv6=true"];
	return [];
}

export function buildAptRefreshArgs(
	verdict: AptReachability["verdict"],
): string[] {
	return [
		"/usr/bin/apt-get",
		"update",
		"--allow-releaseinfo-change",
		"-o",
		"Acquire::http::Timeout=15",
		"-o",
		"Acquire::https::Timeout=15",
		"-o",
		"Acquire::Retries=1",
		...aptFamilyArgs(verdict),
		...imageAptSourceArgs(),
	];
}

export function buildAptUpgradeArgs(
	packages: readonly string[],
	verdict: AptReachability["verdict"],
): string[] {
	const base = [
		"-y",
		"-o",
		"Dpkg::Options::=--force-confdef",
		"-o",
		"Dpkg::Options::=--force-confold",
		...aptFamilyArgs(verdict),
	];
	const actionable = packages
		.filter((name) => classifyPackageLayer(name) === "app")
		.sort();
	return [...base, "install", ...actionable];
}

async function aptAssumeNoInstall(
	packages: string[],
	verdict: AptReachability["verdict"],
): Promise<string> {
	const result = await runAptCommand(
		[
			"/usr/bin/apt-get",
			...buildAptInstallArgs(packages),
			...aptFamilyArgs(verdict),
		],
		APT_DISCOVERY_TIMEOUT_MS,
	);
	// --assume-no exits non-zero whenever changes would be made; its summary is
	// still authoritative stdout and must be parsed on that expected refusal.
	return result.stdout;
}

function packageListIncludes(list: string, includes: Array<string>) {
	for (const p of includes) {
		if (list.includes(p)) return true;
	}
	return false;
}

export function parseAptPackageList(
	stdout: string,
	heading: string,
): ParseResult<string | undefined> {
	const section = stdout
		.replaceAll("\r\n", "\n")
		.split(heading)[1]
		?.split(/\n\w+/)[0]
		?.replace(/[\n ]+/g, " ")
		?.trim();
	return parseOk(section && section.length > 0 ? section : undefined);
}

function parseAptUpgradedPackages(stdout: string) {
	return parseAptPackageList(
		stdout,
		"The following packages will be upgraded:\n",
	);
}

export function parseAptUpgradeSummary(
	stdout: string,
): ParseResult<AptUpgradeSummary> {
	const upgradeCount = parseUpgradePackageCount(stdout);
	if (!upgradeCount.ok) return upgradeCount;
	if (upgradeCount.value === 0) {
		return parseOk({ upgradeCount: 0, ceralivePackages: false, packages: [] });
	}

	const downloadSize = parseUpgradeDownloadSize(stdout);
	if (!downloadSize.ok) return downloadSize;

	const packageList = parseAptUpgradedPackages(stdout);
	if (!packageList.ok) return packageList;
	if (packageList.value === undefined) {
		return parseFail(
			"parseAptUpgradeSummary",
			"missing upgraded package list",
			stdout,
		);
	}

	const names = packageList.value
		.split(/\s+/)
		.filter((name) => APT_PACKAGE_NAME_RE.test(name));
	return parseOk({
		upgradeCount: upgradeCount.value,
		downloadSize: downloadSize.value,
		ceralivePackages: names.some(
			(name) => classifyPackageLayer(name) === "app",
		),
		packages: names,
	});
}

// `apt-get dist-upgrade --assume-no` exits non-zero by design (it answers "no"),
// so a non-zero code alone is not a failure — but a non-zero code WITH no stdout
// means apt itself could not run (lock held, no network, missing binary). That is
// operator-relevant: silently reporting "0 updates" would hide a broken updater.
export function reportUpdateCheckFailure(upgrade: {
	code: number;
	stdout: string;
	stderr: string;
}): boolean {
	if (upgrade.code !== 0 && upgrade.stdout.trim() === "") {
		logger.error(
			`Software update check failed: apt-get dist-upgrade exited ${upgrade.code}`,
			{ stderr: upgrade.stderr },
		);
		notificationBroadcast(
			"software_update_check_failed",
			"warning",
			"Couldn't check for software updates. The device will retry automatically.",
			60,
			false,
			true,
		);
		return true;
	}
	notificationRemove("software_update_check_failed");
	return false;
}

// --assume-no answers its own prompt: exit 1 after "Abort." is the expected
// refusal, any other non-zero exit or an error line is a failed discovery.
function isCleanAssumeNoDiscovery(result: SpawnWithTimeoutResult): boolean {
	return (
		(result.exitCode === 0 ||
			(result.exitCode === 1 && /^Abort\.$/m.test(result.stdout))) &&
		!/^E:/m.test(result.stderr)
	);
}

// The kept-back list when it names, once each, exactly the packages the summary
// counts as not upgraded; otherwise null.
function keptBackNames(stdout: string): string[] | null {
	const counted = / and (\d+) not upgraded\.$/m.exec(stdout)?.[1];
	const list = parseAptPackageList(
		stdout,
		"The following packages have been kept back:\n",
	);
	const names = list.ok && list.value ? list.value.split(" ") : [];
	return counted !== undefined &&
		names.length === Number(counted) &&
		names.every((name) => APT_PACKAGE_NAME_RE.test(name)) &&
		new Set(names).size === names.length
		? names
		: null;
}

// Every name the plan removes or downgrades, when each list names, once each,
// exactly what the summary counts; otherwise null. No offer names these.
function untakenPackages(stdout: string): string[] | null {
	const names: string[] = [];
	for (const [heading, counted] of [
		["The following packages will be REMOVED:\n", / (\d+) to remove and /],
		["The following packages will be DOWNGRADED:\n", / (\d+) downgraded, /],
	] as const) {
		const list = parseAptPackageList(stdout, heading);
		const listed = list.ok && list.value ? list.value.split(" ") : [];
		if (listed.length !== Number(counted.exec(stdout)?.[1] ?? 0)) return null;
		names.push(...listed);
	}
	return names.every((name) => APT_PACKAGE_NAME_RE.test(name)) &&
		new Set(names).size === names.length
		? names
		: null;
}

// Every name the upgrade and NEW lists carry (the summary counts both), or null
// when one is malformed or repeated.
function listedPackages(stdout: string): string[] | null {
	const names = [
		"The following packages will be upgraded:\n",
		"The following NEW packages will be installed:\n",
	].flatMap((heading) => {
		const list = parseAptPackageList(stdout, heading);
		return list.ok && list.value ? list.value.split(" ") : [];
	});
	return names.every((name) => APT_PACKAGE_NAME_RE.test(name)) &&
		new Set(names).size === names.length
		? names
		: null;
}

async function getSoftwareUpdateSize(
	reachability: AptReachability,
	refresh?: string,
) {
	if (!aptUpdatesEnabled()) return null;
	if (!isStreamConfirmedIdle() || isUpdating() || aptGetUpdating) return "busy";
	const capabilities = await readPackageCapabilities();
	if (capabilities === null) return "discovery_failed";
	pendingPackageSuccess.assertEffectsAllowed();
	if (capabilities.mode === "capable")
		return getCapableUpdateSize(reachability, refresh);
	aptAllMode = false;

	const upgradeResult = await runAptCommand(
		buildAptDiscoveryArgs(reachability.verdict),
		APT_DISCOVERY_TIMEOUT_MS,
	);
	const upgrade = {
		code: upgradeResult.exitCode,
		stdout: upgradeResult.stdout,
		stderr: upgradeResult.stderr,
	};
	if (reportUpdateCheckFailure(upgrade)) {
		failCurrentCheck("discovery_failed");
		return null;
	}
	let parsedSummary = parseAptUpgradeSummary(upgrade.stdout);
	if (!parsedSummary.ok) {
		logParseError(parsedSummary);
		failCurrentCheck("discovery_failed");
		return null;
	}
	let res = parsedSummary.value;
	let fromHeldBack = false;

	if (res.upgradeCount === 0) {
		const heldBackPackages = parseAptPackageList(
			upgrade.stdout,
			"The following packages have been kept back:\n",
		);
		if (!heldBackPackages.ok) {
			logParseError(heldBackPackages);
			failCurrentCheck("discovery_failed");
			return null;
		}
		aptHeldBackPackages = heldBackPackages.value;
		if (aptHeldBackPackages) {
			fromHeldBack = true;
			const stdout = await aptAssumeNoInstall(
				parseHeldBackPackages(aptHeldBackPackages),
				reachability.verdict,
			);
			parsedSummary = parseAptUpgradeSummary(stdout);
			if (!parsedSummary.ok) {
				logParseError(parsedSummary);
				failCurrentCheck("discovery_failed");
				return null;
			}
			res = parsedSummary.value;
		}
	} else {
		aptHeldBackPackages = undefined;
	}
	// The kept-back block is read from the ORIGINAL dist-upgrade output on every
	// cycle, not only when nothing could be upgraded: apt reports kept-back
	// packages alongside real upgrades, and an operator must be told about them
	// either way. In the held-back fallback branch `res` describes the explicit
	// install plan rather than an upgrade set, so nothing there is upgradable.
	discoveredPackages = buildDiscoveredPackages(
		fromHeldBack ? [] : res.packages,
		parseKeptBackPackageNames(upgrade.stdout),
	);
	actionableAppPackages = actionableAppNames(discoveredPackages);

	availableIdentity =
		res.upgradeCount > 0
			? deriveUpdateIdentity(res.packages, res.upgradeCount, res.downloadSize)
			: null;

	availableUpdates = {
		package_count: res.upgradeCount,
		...(res.downloadSize !== undefined
			? { download_size: res.downloadSize }
			: {}),
	};
	broadcastMsg("status", {
		available_updates: availableUpdates,
		update_state: getUpdateState(),
	});
	// Not conclusive: a discovery that failed, the kept-back fallback (its own
	// exit is not read), lists that do not name exactly what the summary counts,
	// or a package a transaction left unfinished (its setup is still pending).
	const planned = listedPackages(upgrade.stdout);
	const untaken = untakenPackages(upgrade.stdout);
	if (
		refresh !== undefined &&
		isCleanAssumeNoDiscovery(upgradeResult) &&
		!fromHeldBack &&
		planned?.length === res.upgradeCount &&
		untaken !== null &&
		!unfinishedAptWork(upgrade.stdout)
	)
		await reconcileCeraliveUpdateNotice(
			await legacyCeraliveOffer(
				actionableAppPackages,
				[...planned, ...untaken],
				keptBackNames(upgrade.stdout),
				refresh,
				(argv) => runAptCommand(argv, APT_DISCOVERY_TIMEOUT_MS),
			),
			(argv) => runAptCommand(argv, CERALIVE_POLICY_READ_TIMEOUT_MS),
		);

	return null;
}

/**
 * An image with its own apt source takes package updates only through it: its
 * record must validate and the image must run the all-packages path. Anything
 * less refuses the check or install; it never falls back to another source.
 */
function imageSourceRefused(capabilities: UpdateCapabilities): boolean {
	const mode = imageAptSourceMode();
	if (mode.kind === "absent") return false;
	if (
		mode.kind === "active" &&
		capabilities.mode === "capable" &&
		capabilities.features.includes("apt-all-packages")
	)
		return false;
	if (mode.kind === "active")
		logger.warn(
			"Package updates refused: the image apt source needs the all-packages update path",
			{ mode: capabilities.mode },
		);
	return true;
}

// Image apt source: the launch fence of the install in progress
// (install-launch-fence.ts). Stream admission, the settings recheck and the
// launcher decide "submitted or ended" there. Other images never consult it.
const launchFence = createInstallLaunchFence();
// The terminal frame an attempt published already (broadcastUpdateState).
let publishedAttemptEnd: string | null = null;

/**
 * Whose effect it is: an install's attempt on an image with its own apt
 * source, or nobody's (`null`: any other image, or a check no install runs).
 */
type InstallOwner = InstallAttempt | null;

/**
 * The one ownership check. Whatever an install does before its unit launched
 * (a state or wire write, an apt or probe run, the spool, a routing rule, a
 * cleanup) it does only while its attempt is the fence's pending one. An
 * attempt that ended, or that a newer one replaced, owns nothing any more.
 */
function owns(owner: InstallOwner): boolean {
	return owner === null || launchFence.owns(owner);
}

/**
 * The install as the owner of its effects (effect-owner.ts). Every command it
 * starts and every file or record it writes carries this, down to the spawn
 * primitives, which refuse it once the install has ended. Asked right before
 * each effect, it also looks once more at what stops an install that has not
 * launched: updates turned off or a stream end it here, before the effect.
 * After launch the unit's observation is not the install's to end.
 */
function effectOwner(owner: InstallAttempt): EffectOwner;
function effectOwner(owner: InstallOwner): EffectOwner | undefined;
function effectOwner(owner: InstallOwner): EffectOwner | undefined {
	if (owner === null) return undefined;
	return {
		ended: () => {
			if (owner.state() === "submitted") return false;
			// `systemd-run` is in flight: the launch fence holds the decision,
			// and the second look for the unit must be made whatever changed.
			if (launchFence.submitting(owner)) return false;
			if (!launchFence.owns(owner)) return true;
			const refusal = launchRefusal();
			if (refusal === null) return false;
			failBeforeLaunch(owner, refusal);
			return true;
		},
	};
}

/** Test seam: the state of the install attempt in progress, if any. */
export function installAttemptStateForTest(): InstallAttemptState | null {
	return launchFence.current()?.state() ?? null;
}

/** Image apt source: an install that ended still has a wait in flight. */
export function packageInstallDraining(): boolean {
	return launchFence.draining();
}

/**
 * Image apt source: the current install ended before its unit launched, with
 * `failed` on the wire. The orchestrator records it as one failure origin.
 */
export function packageFailedBeforeLaunch(): boolean {
	return (
		!launchFence.launched() &&
		(lastUpdateFailure !== null || lastPreflightFailure !== null)
	);
}

/**
 * Whether the install behind this failure had begun to change packages. An
 * install can begin and fail between two looks at the wire, which then shows
 * only the failure.
 */
export function packageFailureReachedDpkg(
	failureId: string | undefined,
): boolean {
	return failureId !== undefined && failureId === dpkgFailureId;
}

function notifyUpdateFailed(): void {
	notificationBroadcast(
		"ceralive_update_failed",
		"error",
		"The software update failed. Open Settings → Software Updates to see the reason and retry.",
		0,
		true,
		true,
		true,
		"notifications.ceraliveUpdateFailed",
		undefined,
		{
			action: {
				schema: 1,
				kind: "navigate",
				target: "updates-dialog",
				labelKey: "notifications.openUpdates",
			},
		},
	);
}

function notifyUpdateRefused(): void {
	notificationBroadcast(
		"ceralive_update_failed",
		"error",
		"The software update was refused. Open Settings → Software Updates to see the reason.",
		0,
		true,
		true,
	);
}

type AttemptEnd = {
	/** The failure as the wire shows it, when it is more than a reason. */
	readonly failure?: UpdateFailure;
	/** The space preflight's own terminal state instead of `failed`. */
	readonly preflight?: UpdatePreflightReason;
	readonly notify?: () => void;
};

/**
 * Publish a pre-launch failure and clear progress in the same frame. Keep the
 * outcome under the launch fence's attempt or the default path's launch ticket.
 */
function publishAttemptEnd(
	reason: string,
	end: AttemptEnd = {},
	key: object | null = launchFence.current(),
): void {
	lastUpdateSucceeded = false;
	lastCleanupWarning = undefined;
	lastPreflightFailure = end.preflight ?? null;
	lastUpdateFailure =
		end.preflight === undefined ? (end.failure ?? { reason }) : null;
	softUpdateStatus = null;
	if (delayedSoftwareUpdateStart) {
		delayedStartTimer.clear(delayedSoftwareUpdateStart);
		delayedSoftwareUpdateStart = undefined;
	}
	const wire = getUpdateState();
	if (key !== null) attemptEnds.set(key, wire);
	end.notify?.();
	broadcastMsg("status", { updating: null, update_state: wire });
	publishedAttemptEnd = JSON.stringify(wire);
}

// How each install ended before its unit launched, kept
// with that install until whoever started it has taken it. What the wire
// shows may change first (the Packages card's own recheck clears a failure
// and finds the offer again, a later start replaces the install in
// progress); what is kept for an attempt does not.
let attemptEnds = new WeakMap<object, UpdateState>();

/** Image apt source: the install in progress, as the launch fence knows it. */
export function packageInstallAttempt(): InstallAttempt | null {
	return launchFence.current();
}

/**
 * Take the terminal state of a pre-launch failure once, by attempt or ticket.
 */
export function takePackageAttemptEnd(key: object): UpdateState | null {
	const state = attemptEnds.get(key) ?? null;
	attemptEnds.delete(key);
	return state;
}

/**
 * Image apt source: `attempt` ends here, before its unit launched, as `failed`
 * with `reason`, once. An attempt that ended already, whose unit was
 * submitted, or that a newer one replaced is left alone, and so is every
 * other image. True when this call ended it.
 */
function failBeforeLaunch(
	attempt: InstallAttempt | null | undefined,
	reason: string,
	end: AttemptEnd = {},
): boolean {
	if (!attempt || !imageAptSourceInUse() || !launchFence.end(attempt))
		return false;
	publishAttemptEnd(reason, end);
	return true;
}

/**
 * Image apt source: what stops an install that has not launched yet. Updates
 * turned off and a stream that is not confirmed idle both do, whenever they
 * are seen; the fence reads this once more right before it submits the unit.
 */
function launchRefusal(): string | null {
	if (!aptUpdatesEnabled()) return "discovery_failed";
	if (!isStreamConfirmedIdle()) return "streaming";
	return null;
}

/**
 * Image apt source: the admission of an install's apt network. A stream start
 * cancels its pinned runs, as on every image, and the install is the owner of
 * everything the network does for it: probes, routing and apt runs.
 */
function ownedAptAdmission(owner: InstallAttempt): AptTransferAdmission {
	const stream = captureAptTransferAdmission();
	return { cancelled: stream.cancelled, owner: effectOwner(owner) };
}

/**
 * Image apt source: a stream start meets the install's launch fence. A pending
 * attempt (a delayed start too) ends here as a refusal, `streaming`, and its
 * pinned transfer is aborted; nothing is submitted after that. An attempt
 * whose unit was submitted is the unit's: the caller takes the post-launch
 * path. Waits for a submission in flight, never for anything else.
 */
export function admitStreamAtPackageLaunch(): Promise<StreamFenceVerdict> {
	return launchFence.admitStream(() => {
		abortAptTransferForStream();
		publishAttemptEnd("streaming");
	});
}

let clockWaitLogged = false;
/**
 * apt refuses a Release signed in the box clock's future: an image with its own
 * source checks packages only once the image's clock gate opened. Until then
 * the check has not run yet, which is not a failure.
 */
export function imageSourceClockWaits(): boolean {
	if (!imageAptSourceInUse() || imageClockUsable()) {
		clockWaitLogged = false;
		return false;
	}
	if (!clockWaitLogged)
		logger.info("Package check waits for a synchronized clock");
	clockWaitLogged = true;
	return true;
}

/**
 * An image with its own apt source offers nothing from the first-party
 * archive: a stored CeraLive offer is retired as soon as the mode is seen
 * (startup, every check), whether or not discovery can run. Never throws.
 */
export function retireCeraliveOfferOnImageSource(): void {
	if (!imageAptSourceInUse()) return;
	try {
		retireCeraliveUpdateOffer("the image ships its own apt source");
	} catch (error) {
		logger.warn("CeraLive update notice not retired", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

let dpkgInterruptedLogged = false;
/**
 * dpkg's journal holds an unfinished run: a check or install on an image with
 * its own source is refused until `dpkg --configure -a` repairs it, since apt
 * would refuse the transaction and the installed state is not settled.
 */
function imageSourceDpkgInterrupted(): boolean {
	if (activeImageAptSource() === undefined || !dpkgInterrupted()) {
		dpkgInterruptedLogged = false;
		return false;
	}
	if (!dpkgInterruptedLogged)
		logger.warn(
			"Package updates refused: an earlier dpkg run was interrupted; run dpkg --configure -a",
		);
	dpkgInterruptedLogged = true;
	return true;
}

/**
 * A check refused over an unfinished dpkg run. The offer an earlier check found
 * was planned against packages dpkg has since left half set up, so it goes:
 * the check's failure shows in its place, and the next check that runs finds
 * the offer again. Clients keep the last `available_updates` they were sent,
 * so the cleared offer is sent too.
 */
function failCheckOverInterruptedDpkg(): void {
	pendingPackageSuccess.assertEffectsAllowed();
	const offered = availableUpdates !== null;
	actionableAppPackages = [];
	actionableAllPackages = [];
	discoveredPackages = [];
	availableUpdates = null;
	availableIdentity = null;
	failCurrentCheck("dpkg_interrupted");
	if (offered) broadcastMsg("status", { available_updates: null });
}

// Any other image: every refresh counts as before.
function imageRefreshConclusive(result: SpawnWithTimeoutResult): boolean {
	const source = activeImageAptSource();
	return (
		source === undefined ||
		(isConclusiveAptRefresh(result) &&
			refreshedImageSuites(result.stdout, source))
	);
}

// apt output can name the image source's URI: the logged slice is redacted.
function logParseError(error: ParseError): ParseError {
	return logCliParseError({ ...error, raw: redactImageAptSecret(error.raw) });
}

// `owner` is the install this read belongs to (image apt source). A read that
// fails after its install stopped owning the updater clears nothing: what is
// on the wire by then is somebody else's.
async function readPackageCapabilities(
	owner: InstallOwner = null,
): Promise<UpdateCapabilities | null> {
	try {
		return await readUpdateCapabilities();
	} catch (error) {
		if (!(error instanceof UpdateCapabilityReadError)) throw error;
		if (!owns(owner)) return null;
		pendingPackageSuccess.assertEffectsAllowed();
		actionableAppPackages = [];
		actionableAllPackages = [];
		discoveredPackages = [];
		availableUpdates = null;
		availableIdentity = null;
		lastUpdateSucceeded = false;
		failCurrentCheck(error.reason);
		logger.warn("Software update capability regime unknown", {
			reason: error.reason,
		});
		return null;
	}
}

// Node's ExecException, reproduced structurally so callers keep the same
// error-classification surface (code/stdout/stderr) without the Node import.
type ExecException = Error & {
	code?: number;
	stdout?: string;
	stderr?: string;
};

export type SoftwareUpdateError =
	| ExecException
	| "busy"
	| "repos_unreachable"
	| "discovery_failed"
	| "captive_portal"
	// An image with its own apt source: the refresh did not reach both suites,
	// or an earlier dpkg run was left unfinished.
	| "refresh_failed"
	| "dpkg_interrupted"
	| true
	| null;

/**
 * Classify the outcome of `apt-get update` into the legacy `errOrStderr` value.
 *
 */
export function classifyAptUpdateResult(
	exitCode: number,
	stderr: string,
): SoftwareUpdateError {
	if (
		stderr.includes("does the network require authentication?") ||
		stderr.includes("Clearsigned file isn't valid, got 'NOSPLIT'")
	) {
		return "captive_portal";
	}
	if (stderr.length) return true;
	if (exitCode !== 0) {
		const err = new Error(
			`apt-get update exited with code ${exitCode}`,
		) as ExecException;
		err.code = exitCode;
		return err;
	}
	return null;
}

// apt-get update exits 0 when it keeps the old lists after a failed index fetch;
// such a refresh concludes nothing about the CeraLive notice. Which sources it
// reached is checked against the check's own inventory (ceralive-update-notice.ts).
function isConclusiveAptRefresh(result: SpawnWithTimeoutResult): boolean {
	return (
		result.exitCode === 0 &&
		classifyAptUpdateResult(0, result.stderr) !== "captive_portal" &&
		!/^Err:/m.test(result.stdout) &&
		!/^(?:E:|W: (?:Failed to fetch|Some index files failed))/m.test(
			result.stderr,
		)
	);
}

// Returns false when skipped (streaming/updating/apt busy) so the periodic
// caller can still reschedule — a skipped check never runs its callback.
// `owner` is the install this check starts (image apt source): once it no
// longer owns the install, the check starts no further probe or refresh and
// writes nothing; it still reports back, so its caller can let go.
// `manual`: somebody pressed for this check, so it may use a metered link.
function checkForSoftwareUpdates(
	callback: (
		err: SoftwareUpdateError,
		aptGetUpdateFailures: number,
		refresh?: string,
	) => unknown,
	owner: InstallOwner = null,
	manual = false,
): boolean {
	// The continuation (an install's preparation, a discovery) runs detached
	// from this check: a rejection it does not handle is logged, not lost.
	const report = (error: unknown) => {
		// An effect refused for an install that has ended is none of its news.
		if (isOwnerEnded(error)) return;
		logger.warn("Software update check continuation failed", {
			error: error instanceof Error ? error : String(error),
		});
	};
	const deliver: typeof callback = (...args) => {
		try {
			const continued = callback(...args);
			if (continued instanceof Promise) continued.catch(report);
			return continued;
		} catch (error) {
			report(error);
			return undefined;
		}
	};
	if (pendingPackageSuccess.pending) return false;
	if (!aptUpdatesEnabled()) return false;
	if (
		!isStreamConfirmedIdle() ||
		isUpdating() ||
		aptGetUpdating ||
		aptDiscoveryRunning
	) {
		return false;
	}
	// Image apt source: an install that ended still has a wait in flight. The
	// updater is busy until that has returned.
	if (launchFence.draining()) return false;
	retireCeraliveOfferOnImageSource();
	if (imageSourceClockWaits()) return false;

	lastCheckFailure = null;
	lastAptReachability = undefined;
	aptGetUpdating = true;
	broadcastUpdateState();

	// The check's busy latch is the install's until this check has let go of
	// it (the `finally` below): nothing waiting behind an ended install starts
	// before that, or that last step would clear the newcomer's latch.
	const release = owner === null ? undefined : launchFence.hold(owner);
	// Read after every wait: an install that no longer owns the updater ends
	// its check here, before the next effect.
	const abandoned = (): boolean => {
		if (owns(owner)) return false;
		aptGetUpdating = false;
		deliver("discovery_failed", aptGetUpdateFailures);
		return true;
	};

	void runLegacyPackageEffects(
		async () => {
			const capabilities = await readPackageCapabilities(owner);
			if (abandoned()) return;
			if (capabilities === null) {
				deliver("discovery_failed", aptGetUpdateFailures);
				return;
			}
			if (imageSourceRefused(capabilities)) {
				failCurrentCheck("discovery_failed");
				deliver("discovery_failed", aptGetUpdateFailures);
				return;
			}
			if (imageSourceDpkgInterrupted()) {
				failCheckOverInterruptedDpkg();
				deliver("dpkg_interrupted", aptGetUpdateFailures);
				return;
			}
			await reconcileAptChannel(capabilities.mode);
			if (abandoned()) return;
			const admission = owner === null ? undefined : ownedAptAdmission(owner);
			const network = await openAptNetwork(
				capabilities,
				manual,
				undefined,
				admission,
			);
			if (abandoned()) return;
			const reachability = network.reachability;
			pendingPackageSuccess.assertEffectsAllowed();
			lastAptReachability = aptReachabilityWire(reachability);
			broadcastUpdateState();
			if (
				reachability.verdict === "unreachable" ||
				reachability.verdict === "captive_portal" ||
				reachability.verdict === "probe_unavailable" ||
				reachability.verdict === "credentials_invalid"
			) {
				aptGetUpdating = false;
				const reason =
					reachability.verdict === "probe_unavailable" ||
					reachability.verdict === "credentials_invalid"
						? "discovery_failed"
						: reachability.verdict === "unreachable"
							? "repos_unreachable"
							: "captive_portal";
				failCurrentCheck(reason);
				deliver(reason, aptGetUpdateFailures);
				return;
			}
			// Each attempt's reachability carries the family it is pinned to.
			// The refresh is run for the install: never started once it has ended.
			const res = await network.transfer((reachability) =>
				runAptCommand(
					buildAptRefreshArgs(reachability.verdict),
					APT_REFRESH_TIMEOUT_MS,
					undefined,
					admission?.owner,
				),
			);
			// Updates turned off, or a stream, during the refresh end the install
			// as that, whatever the refresh itself returned.
			admission?.owner?.ended();
			if (abandoned()) return;
			const stdout = res.stdout;
			const stderr = res.stderr;

			aptGetUpdating = false;

			// The operator-visible generic refresh verdict keys on the exit code because
			// apt writes benign warnings to stderr. Only the two captive-portal signatures
			// are specific enough for stderr to override that rule.
			let errOrStderr: SoftwareUpdateError = classifyAptUpdateResult(
				res.exitCode,
				stderr,
			);
			if (errOrStderr === "captive_portal") {
				failCurrentCheck("captive_portal");
			} else if (res.exitCode !== 0) {
				failCurrentCheck("refresh_failed");
			}
			// apt keeps the old lists after a failed fetch and may still exit 0:
			// on an image with its own source, discovery reads only lists this
			// refresh fetched or confirmed for both suites.
			if (errOrStderr !== "captive_portal" && !imageRefreshConclusive(res)) {
				failCurrentCheck("refresh_failed");
				errOrStderr = "refresh_failed";
			}

			if (stderr.length) {
				aptGetUpdateFailures++;
			} else {
				aptGetUpdateFailures = 0;
			}

			logger.info(
				`apt-get update: ${errOrStderr === null ? "success" : "error"}`,
			);
			if (stdout) logger.info(redactImageAptSecret(stdout));
			if (stderr) logger.error(redactImageAptSecret(stderr));

			deliver(
				errOrStderr,
				aptGetUpdateFailures,
				isConclusiveAptRefresh(res) ? res.stdout : undefined,
			);
		},
		() => deliver("discovery_failed", aptGetUpdateFailures),
	)
		.catch((error: unknown) => {
			if (abandoned()) return;
			aptGetUpdating = false;
			failCurrentCheck("discovery_failed");
			logger.warn("Software update refresh failed unexpectedly", {
				error: error instanceof Error ? error : String(error),
			});
			deliver("discovery_failed", aptGetUpdateFailures);
		})
		.finally(() => {
			aptGetUpdating = false;
			// An install that ended has published its end: nothing to add.
			if (owns(owner)) broadcastUpdateState();
			release?.();
		});
	return true;
}

// 10 SECONDS, not a bare `10` (10ms) which hammered apt every 10ms.
export const RETRY_DELAY_SHORT_MS = 10 * 1000;
export const RETRY_FAILURE_THRESHOLD = 12;
export const SKIP_RETRY_DELAY_MS = oneMinute;

export function computeNextCheckDelay(
	err: SoftwareUpdateError,
	failures: number,
): number {
	if (err === null) return oneHour;
	if (failures < RETRY_FAILURE_THRESHOLD) return RETRY_DELAY_SHORT_MS;
	return oneMinute;
}

type SoftwareUpdateCheckRunner = (
	callback: (
		err: SoftwareUpdateError,
		failures: number,
		refresh?: string,
	) => unknown,
	// The install this check starts, on an image with its own apt source.
	owner?: InstallAttempt | null,
	manual?: boolean,
) => boolean;

let softwareUpdateCheckRunner: SoftwareUpdateCheckRunner =
	checkForSoftwareUpdates;

export function setSoftwareUpdateCheckRunner(
	runner: SoftwareUpdateCheckRunner,
): void {
	softwareUpdateCheckRunner = runner;
}

export function resetSoftwareUpdateCheckRunner(): void {
	softwareUpdateCheckRunner = checkForSoftwareUpdates;
}

// Benign refresh warnings must not suppress discovery's publication.
type SoftwareUpdateSizeRunner = (
	reachability: AptReachability,
	refresh?: string,
) => Promise<SoftwareUpdateError>;

let softwareUpdateSizeRunner: SoftwareUpdateSizeRunner = getSoftwareUpdateSize;

export function setSoftwareUpdateSizeRunner(
	runner: SoftwareUpdateSizeRunner,
): void {
	softwareUpdateSizeRunner = runner;
}

export function resetSoftwareUpdateSizeRunner(): void {
	softwareUpdateSizeRunner = getSoftwareUpdateSize;
}

// Orchestrator checks own a full cycle, not discovery against previously fetched lists.
export function runSoftwareUpdateCheck(
	manual = false,
): Promise<SoftwareUpdateError> {
	// The orchestrator has its own background cadence. Match the legacy loop's
	// mock gate before reaching the real refresh runner (including its busy guard).
	if (shouldUseMocks()) return Promise.resolve(null);
	if (!aptUpdatesEnabled()) return Promise.resolve("discovery_failed");
	// Image apt source: an install that ended still has a wait in flight. This
	// check starts once that has returned, instead of answering busy.
	if (launchFence.draining())
		return launchFence.drained().then(() => runSoftwareUpdateCheck(manual));
	const settledFailure = lastUpdateFailure;
	return new Promise((resolve, reject) => {
		const started = softwareUpdateCheckRunner(
			(refresh, _, refreshed) => {
				// Exit-zero warnings are benign; discovery must retain a real refresh failure.
				const failure =
					refresh === true && lastCheckFailure === null ? null : refresh;
				if (failure !== null) {
					resolve(failure);
					return;
				}
				void runUpdateDiscoveryAndReport(refreshed).then((discovery) => {
					if (discovery === null) offerReplacesFailure(settledFailure);
					resolve(discovery);
				}, reject);
			},
			null,
			manual,
		);
		if (!started) resolve("busy");
	});
}

/**
 * A failure stands before an offer on the wire, so the next install would stay
 * out of reach: that of a finished install, or of an earlier check that refused
 * its plan (a check after a failed install may well be refused, too). The
 * orchestrator checks only once it has taken an install's failure: what its
 * check finds to install replaces either. A check that finds nothing to install
 * leaves the failure readable.
 */
function offerReplacesFailure(failure: UpdateFailure | null): void {
	if (failure === null || lastUpdateFailure !== failure) return;
	if (lastCheckFailure !== null) return;
	const actionable = aptAllMode ? actionableAllPackages : actionableAppPackages;
	if (actionable.length === 0) return;
	lastUpdateFailure = null;
	broadcastUpdateState();
}

// Publish after discovery's early returns so an empty result is observable.
// Only discovery after a conclusive refresh (its output) may change the CeraLive update notice.
export async function runUpdateDiscoveryAndReport(
	refresh?: string,
): Promise<SoftwareUpdateError> {
	if (!aptUpdatesEnabled()) return "discovery_failed";
	if (pendingPackageSuccess.pending) return "discovery_failed";
	if (aptDiscoveryRunning) return "busy";
	aptDiscoveryRunning = true;
	lastCheckedAt = Date.now();
	try {
		const capabilities = await readPackageCapabilities();
		if (capabilities === null) return "discovery_failed";
		if (imageSourceRefused(capabilities)) {
			failCurrentCheck("discovery_failed");
			return "discovery_failed";
		}
		if (imageSourceDpkgInterrupted()) {
			failCheckOverInterruptedDpkg();
			return "dpkg_interrupted";
		}
		// Never discovery over cached lists on an image with its own source.
		const image = activeImageAptSource();
		if (
			image !== undefined &&
			(refresh === undefined || !refreshedImageSuites(refresh, image))
		) {
			// The refresh's own verdict (unreachable, captive portal) stands.
			if (lastCheckFailure === null) failCurrentCheck("refresh_failed");
			return "refresh_failed";
		}
		// Reads the lists just fetched, downloads nothing: any link will do.
		const network = await openAptNetwork(capabilities, true);
		const reachability = network.reachability;
		pendingPackageSuccess.assertEffectsAllowed();
		lastAptReachability = aptReachabilityWire(reachability);
		if (
			reachability.verdict === "probe_unavailable" ||
			reachability.verdict === "credentials_invalid"
		) {
			failCurrentCheck("discovery_failed");
			return "discovery_failed";
		}
		if (reachability.verdict === "unreachable") {
			failCurrentCheck("repos_unreachable");
			return "repos_unreachable";
		}
		if (reachability.verdict === "captive_portal") {
			failCurrentCheck("captive_portal");
			return "captive_portal";
		}
		return await network.within(
			(attempt) =>
				runLegacyPackageEffects(
					() => {
						lastAptReachability = aptReachabilityWire(attempt);
						return softwareUpdateSizeRunner(attempt, refresh);
					},
					() => "discovery_failed" as const,
				),
			() => {
				failCurrentCheck("discovery_failed");
				return "discovery_failed";
			},
		);
	} catch (error) {
		if (error instanceof PendingPackageSuccessError) return "discovery_failed";
		throw error;
	} finally {
		aptDiscoveryRunning = false;
		broadcastUpdateState();
	}
}

let nextCheckForSoftwareUpdates = getms();
let nextCheckForSoftwareUpdatesTimer: ReturnType<typeof setTimeout> | undefined;

/*
 * The hourly check is the one package refresh nobody asked for, and the first
 * one after each boot downloads every index again (the lists live in tmpfs).
 * Unless packages may use cellular, it runs only when NetworkManager confirms
 * an unmetered uplink. Waiting reads only local state, so it costs no traffic;
 * a manual check still runs.
 */
export const METERED_RECHECK_DELAY_MS = 10 * oneMinute;
type PeriodicUplinkGate = () => Promise<boolean>;

export async function packageCheckMayUseUplinks(
	onlyMetered: () => Promise<boolean> = onlyMeteredUplinksRemain,
): Promise<boolean> {
	// Unreadable or invalid consent (null) counts as no consent.
	if ((await readPackageCellularConsent()) === true) return true;
	return !(await onlyMetered());
}

const defaultPeriodicUplinkGate: PeriodicUplinkGate = () =>
	packageCheckMayUseUplinks();
let periodicUplinkGate: PeriodicUplinkGate = defaultPeriodicUplinkGate;
// One automatic cycle at a time, from the gate until its runner reports back.
let periodicCycleRunning = false;
let periodicCheckWaitingForUplink = false;

export function setPeriodicUplinkGateForTest(
	gate: PeriodicUplinkGate | null,
): void {
	periodicUplinkGate = gate ?? defaultPeriodicUplinkGate;
	periodicCycleRunning = false;
	periodicCheckWaitingForUplink = false;
}

/**
 * The orchestrator's word that the automatic check may look for packages: an
 * install that failed is recorded and its versions are blocked. It sets this
 * itself, because this module cannot import it.
 */
type PackageCheckGate = () => Promise<boolean>;
const openPackageCheckGate: PackageCheckGate = async () => true;
let packageCheckGate = openPackageCheckGate;

export function setPackageCheckGate(gate: PackageCheckGate | null): void {
	packageCheckGate = gate ?? openPackageCheckGate;
}

function scheduleNextSoftwareUpdateCheck(delay: number): void {
	if (nextCheckForSoftwareUpdatesTimer)
		clearTimeout(nextCheckForSoftwareUpdatesTimer);
	nextCheckForSoftwareUpdates = getms() + delay;
	nextCheckForSoftwareUpdatesTimer = setTimeout(
		periodicCheckForSoftwareUpdates,
		delay,
	);
}

/**
 * Entry guards shared by the loop's entry and the moment after the uplink
 * gate settles: "run" only when the check is due and nothing blocks it.
 */
function periodicCheckReadiness(): "run" | "stop" | "armed" {
	if (pendingPackageSuccess.pending) {
		scheduleNextSoftwareUpdateCheck(SKIP_RETRY_DELAY_MS);
		return "armed";
	}
	if (!aptUpdatesEnabled()) return "stop";
	// Image apt source: the orchestrator alone schedules package checks.
	if (imageAptSourceInUse()) return "stop";
	// Protect the dev host from background APT effects.
	if (shouldUseMocks()) return "stop";
	if (isSoftwareUpdateRecoveryInconclusive()) return "stop";
	if (nextCheckForSoftwareUpdatesTimer) {
		clearTimeout(nextCheckForSoftwareUpdatesTimer);
		nextCheckForSoftwareUpdatesTimer = undefined;
	}
	const ms = getms();
	if (ms < nextCheckForSoftwareUpdates) {
		nextCheckForSoftwareUpdatesTimer = setTimeout(
			periodicCheckForSoftwareUpdates,
			nextCheckForSoftwareUpdates - ms,
		);
		return "armed";
	}
	return "run";
}

export function periodicCheckForSoftwareUpdates() {
	// The running cycle schedules the next one when it ends.
	if (periodicCycleRunning) return;
	if (periodicCheckReadiness() !== "run") return;
	periodicCycleRunning = true;
	void periodicUplinkGate()
		.catch((error: unknown) => {
			if (!periodicCheckWaitingForUplink) {
				logger.warn("Package check uplink gate failed; waiting", {
					error: error instanceof Error ? error : String(error),
				});
			}
			return false;
		})
		.then(async (allowed) => {
			// Last, so that no install ends between its answer and the check.
			const settled = allowed && (await packageCheckGate());
			// Anything may have changed during the gates; decide afresh.
			if (periodicCheckReadiness() !== "run") {
				periodicCycleRunning = false;
				return;
			}
			if (!allowed) {
				if (!periodicCheckWaitingForUplink) {
					logger.info(
						"Automatic package check waits: no unmetered uplink confirmed and packages may not use cellular",
					);
				}
				periodicCheckWaitingForUplink = true;
				periodicCycleRunning = false;
				scheduleNextSoftwareUpdateCheck(METERED_RECHECK_DELAY_MS);
				return;
			}
			periodicCheckWaitingForUplink = false;
			if (!settled) {
				periodicCycleRunning = false;
				scheduleNextSoftwareUpdateCheck(SKIP_RETRY_DELAY_MS);
				return;
			}
			runPeriodicSoftwareUpdateCheck();
		})
		.catch((error: unknown) => {
			// Never leave the loop owned by a cycle that can no longer finish.
			logger.warn("Automatic package check failed to start; retrying", {
				error: error instanceof Error ? error : String(error),
			});
			periodicCycleRunning = false;
			scheduleNextSoftwareUpdateCheck(SKIP_RETRY_DELAY_MS);
		});
}

function runPeriodicSoftwareUpdateCheck(): void {
	const started = softwareUpdateCheckRunner(async (err_, failures, refresh) => {
		try {
			const discovery = await runUpdateDiscoveryAndReport(refresh);
			const err = err_ === null ? discovery : err_;
			scheduleNextSoftwareUpdateCheck(computeNextCheckDelay(err, failures));
		} catch (error) {
			logger.warn("Automatic package discovery failed; retrying", {
				error: error instanceof Error ? error : String(error),
			});
			scheduleNextSoftwareUpdateCheck(
				computeNextCheckDelay("discovery_failed", failures),
			);
		} finally {
			periodicCycleRunning = false;
		}
	});

	// Skip path runs no callback; reschedule here so the loop survives a
	// stream/update window instead of dying until the next backend restart.
	if (!started) {
		periodicCycleRunning = false;
		scheduleNextSoftwareUpdateCheck(SKIP_RETRY_DELAY_MS);
	}
}

/**
 * Every gate a manual check passes, other than the stream reading idle, is
 * open right now. A refused check was then refused by the stream's liveness
 * alone. Refusal copy reads it; it admits nothing and has no side effects.
 */
export function manualCheckWaitsOnlyForStream(): boolean {
	return (
		aptUpdatesEnabled() &&
		!pendingPackageSuccess.pending &&
		!isSoftwareUpdateRecoveryInconclusive() &&
		!isUpdating() &&
		!aptGetUpdating &&
		!aptDiscoveryRunning &&
		!launchFence.draining() &&
		!(imageAptSourceInUse() && !imageClockUsable())
	);
}

export function triggerManualUpdateCheck(): boolean {
	if (!aptUpdatesEnabled()) return false;
	if (pendingPackageSuccess.pending) return false;
	if (isSoftwareUpdateRecoveryInconclusive()) return false;
	if (shouldUseMocks()) {
		if (
			!isStreamConfirmedIdle() ||
			isUpdating() ||
			aptGetUpdating ||
			aptDiscoveryRunning
		) {
			return false;
		}
		lastUpdateFailure = null;
		lastUpdateSucceeded = false;
		lastCheckFailure = null;
		lastPreflightFailure = null;
		lastCleanupWarning = undefined;
		lastCheckedAt = Date.now();
		availableUpdates = { package_count: 0 };
		availableIdentity = null;
		broadcastMsg("status", {
			available_updates: availableUpdates,
			update_state: getUpdateState(),
		});
		return true;
	}

	// A manual re-check supersedes a prior terminal outcome (Todo 24) — the
	// dialog's retry affordance routes here to re-enter `checking`. The clear has
	// to happen BEFORE dispatch (the runner broadcasts `checking` from inside) yet
	// must not survive a REFUSED check: that wiped the failed-install state the
	// operator was reading and broadcast nothing in its place, leaving the dialog
	// rendering a state the device no longer held.
	const priorFailure = lastUpdateFailure;
	const priorSucceeded = lastUpdateSucceeded;
	const priorPreflight = lastPreflightFailure;
	const priorCleanup = lastCleanupWarning;
	lastUpdateFailure = null;
	lastUpdateSucceeded = false;
	lastPreflightFailure = null;
	lastCleanupWarning = undefined;

	const started = softwareUpdateCheckRunner(
		async (_, __, refresh) => {
			await runUpdateDiscoveryAndReport(refresh);
		},
		null,
		true,
	);
	if (!started) {
		lastUpdateFailure = priorFailure;
		lastUpdateSucceeded = priorSucceeded;
		lastPreflightFailure = priorPreflight;
		lastCleanupWarning = priorCleanup;
	}
	return started;
}

type SoftwareUpdateRunner = (
	onCommitSucceeded?: () => void,
) => UpdateStartOutcome;

const defaultSoftwareUpdateRunner: SoftwareUpdateRunner = (
	onCommitSucceeded,
) => {
	// Image apt source: the attempt this start was accepted as.
	const attempt = imageAptSourceInUse() ? launchFence.begin() : null;
	const admission =
		attempt === null
			? captureAptTransferAdmission()
			: ownedAptAdmission(attempt);
	// The attempt has a wait in flight until its check and its preparation
	// have returned: until then the updater is not free for another install.
	const release = attempt === null ? undefined : launchFence.hold(attempt);
	const checkStarted = softwareUpdateCheckRunner(async (err) => {
		try {
			// The attempt ended while its own check ran: nothing more is written.
			if (!owns(attempt)) return;
			if (err === null) {
				let launching = false;
				try {
					launching = await doSoftwareUpdate(
						onCommitSucceeded,
						admission,
						attempt,
					);
				} catch (error) {
					// An effect refused because the attempt ended, or whatever
					// fails once it has: not this install's failure any more. A
					// throw that ends it (below) is, and the check logs it.
					if (!isOwnerEnded(error) && attempt?.state() !== "ended") throw error;
				} finally {
					// Whatever returned or threw before the launcher took over ends
					// here, as what stopped it if that is known. Once the launcher
					// took over, its own result ends the attempt.
					if (!launching && attempt !== null)
						failBeforeLaunch(attempt, launchRefusal() ?? "not_started");
				}
				return;
			}
			const imageSource = activeImageAptSource() !== undefined;
			if (softUpdateStatus) {
				const reason =
					err === "discovery_failed"
						? "discovery_failed"
						: err === "refresh_failed"
							? "refresh_failed"
							: err === "dpkg_interrupted"
								? "dpkg_interrupted"
								: imageSource && err === "repos_unreachable"
									? "repos_unreachable"
									: imageSource && err === "captive_portal"
										? "captive_portal"
										: "Failed to fetch the updated package list; aborting the update.";
				const failure = {
					reason,
					...((currentUpdateIdentity ?? availableIdentity)
						? {
								identity: (currentUpdateIdentity ??
									availableIdentity) as UpdateIdentity,
							}
						: {}),
				};
				// Image apt source: one terminal frame, the cleared progress and the
				// failure together.
				if (
					failBeforeLaunch(attempt, reason, {
						failure,
						notify: notifyUpdateFailed,
					})
				)
					return;
				lastUpdateSucceeded = false;
				lastUpdateFailure = failure;
				notifyUpdateFailed();
				softUpdateStatus.result = reason;
				broadcastMsg("status", {
					updating: softUpdateStatus,
					update_state: getUpdateState(),
				});
				softUpdateStatus = null;
				broadcastUpdateState();
			}
			failBeforeLaunch(
				attempt,
				typeof err === "string" ? err : "refresh_failed",
			);
		} finally {
			release?.();
		}
	}, attempt);

	if (!checkStarted) release?.();
	// Latching a declined check would wedge isUpdating(). For later latch gaps,
	// see "D8 stream/update admission: what it does NOT cover" in
	// AGENTS.md.
	if (!checkStarted) return refuseUpdateStart("check_unavailable");

	softUpdateStatus = {
		downloading: 0,
		unpacking: 0,
		setting_up: 0,
		total: 0,
		run: Date.now(),
	};
	broadcastMsg("status", {
		updating: softUpdateStatus,
		update_state: getUpdateState(),
	});
	return { started: true };
};

let softwareUpdateRunner: SoftwareUpdateRunner = defaultSoftwareUpdateRunner;

export function setSoftwareUpdateRunner(runner: SoftwareUpdateRunner): void {
	softwareUpdateRunner = runner;
}

export function resetSoftwareUpdateRunner(): void {
	softwareUpdateRunner = defaultSoftwareUpdateRunner;
}

const MOCK_UPDATE_STEP_DELAY_MS = 120;

let mockSoftwareUpdatePromise: Promise<void> | null = null;

export function getMockSoftwareUpdatePromise(): Promise<void> | null {
	return mockSoftwareUpdatePromise;
}

async function simulateMockSoftwareUpdate(): Promise<void> {
	softUpdateStatus = { total: 0, downloading: 0, unpacking: 0, setting_up: 0 };
	broadcastMsg("status", { updating: softUpdateStatus });

	const steps: SoftUpdateStatus[] = [
		{ total: 1, downloading: 1, unpacking: 0, setting_up: 0, percent: 45 },
		{ total: 1, downloading: 1, unpacking: 0, setting_up: 0, percent: 99 },
		{ total: 1, downloading: 0, unpacking: 0, setting_up: 1, percent: 20 },
		{ total: 1, downloading: 0, unpacking: 0, setting_up: 1, percent: 80 },
	];

	for (const step of steps) {
		await Bun.sleep(MOCK_UPDATE_STEP_DELAY_MS);
		if (!softUpdateStatus) return;
		softUpdateStatus = step;
		broadcastMsg("status", { updating: softUpdateStatus });
	}

	await Bun.sleep(MOCK_UPDATE_STEP_DELAY_MS);
	if (!softUpdateStatus) return;
	softUpdateStatus = { ...softUpdateStatus, result: 0 };
	lastUpdateSucceeded = true;
	lastUpdateFailure = null;
	broadcastMsg("status", {
		updating: softUpdateStatus,
		update_state: getUpdateState(),
	});
	softUpdateStatus = null;
	broadcastUpdateState();
}

/**
 * The orchestrator's handle on one install it started. A launch refused before
 * its unit was submitted is recorded against it, and only the orchestrator
 * that holds it takes that refusal (takePackageLaunchRefusal), whatever the
 * wire shows by then.
 */
export interface PackageLaunchTicket {
	/**
	 * Saves the versions about to be launched. The install's own check can find
	 * newer ones than the offer had, and if the install fails, the saved ones
	 * are blocked. Nothing launches when this rejects.
	 */
	readonly savePlan?: (packages: readonly PinnedAptPackage[]) => Promise<void>;
}

// The ticket of the install accepted last; null for a start of its own.
let launchTicket: PackageLaunchTicket | null = null;
// Refused launches by ticket, with the failure id the wire showed for each.
let refusedLaunches = new WeakMap<PackageLaunchTicket, string>();
// The install has failed; its unit and archives are still being cleared away.
let failedInstallCleanup = false;

/**
 * True once, if the install started with `ticket` was refused before its unit
 * was submitted. The refusal is recorded as soon as the launcher rejects,
 * before the cache cleanup. Taking it also withdraws that refusal from the
 * wire when the wire already shows it, so the offer is back and a retry saves
 * the offer's plan as any launch does.
 */
export function takePackageLaunchRefusal(ticket: PackageLaunchTicket): boolean {
	const failureId = refusedLaunches.get(ticket);
	if (failureId === undefined) return false;
	refusedLaunches.delete(ticket);
	if (lastUpdateFailure?.failure_id === failureId) {
		lastUpdateFailure = null;
		broadcastUpdateState();
	}
	return true;
}

/**
 * True from the end of an install's failed transaction until the wire says
 * `failed`, which it does only once the unit and the archives are cleared away.
 * It needs no ticket: an install found again after a backend restart has none.
 */
export function failedInstallCleaningUp(): boolean {
	return failedInstallCleanup;
}

export function startSoftwareUpdate(
	onCommitSucceeded?: () => void,
	ticket?: PackageLaunchTicket,
): UpdateStartOutcome {
	if (isDisruptiveActionPending()) return refuseUpdateStart("already_updating");
	if (pendingPackageSuccess.pending)
		return refuseUpdateStart("check_unavailable");
	if (!aptUpdatesEnabled()) return refuseUpdateStart("updates_disabled");
	if (!isStreamConfirmedIdle()) return refuseUpdateStart("streaming");
	if (isUpdating()) return refuseUpdateStart("already_updating");
	// Image apt source: an install that ended still has a wait in flight (a
	// command, its spool setup). The updater is its until that has returned.
	if (launchFence.draining()) return refuseUpdateStart("already_updating");
	// An orchestrator start (it carries a ticket) never joins a start that
	// already waits for discovery on an image without its own apt source: the
	// joined launch keeps that start's hooks and ticket, so a refusal of it
	// could never settle the orchestrator's. It is refused and retried instead.
	// On an image with its own apt source the launch fence makes a second
	// start that same attempt, and each refusal is that attempt's own end.
	if (
		delayedSoftwareUpdateStart &&
		ticket !== undefined &&
		!imageAptSourceInUse()
	)
		return refuseUpdateStart("already_updating");
	if (isSoftwareUpdateRecoveryInconclusive()) {
		return refuseUpdateStart("check_unavailable");
	}
	if (installUnitPinned) {
		// Asks systemd again, so a later start goes ahead once the name is free.
		void proveInstallUnitFree();
		return refuseUpdateStart("check_unavailable");
	}

	// Image apt source: what the wire shows stands until a start is accepted.
	// A start that is refused after all puts it back (below).
	const shown = {
		identity: currentUpdateIdentity,
		failure: lastUpdateFailure,
		succeeded: lastUpdateSucceeded,
		preflight: lastPreflightFailure,
		cleanup: lastCleanupWarning,
	};
	currentUpdateIdentity = availableIdentity;
	lastUpdateFailure = null;
	lastUpdateSucceeded = false;
	lastPreflightFailure = null;
	lastCleanupWarning = undefined;
	// A start that joins one already waiting for discovery is that install:
	// the first caller's ticket stays, so a refusal is only ever recorded for
	// the launch that runs.
	if (!delayedSoftwareUpdateStart) launchTicket = ticket ?? null;

	if (aptGetUpdating || aptDiscoveryRunning) {
		// Image apt source: the delayed start is the attempt already. A second
		// start in this window joins it; a stream cancels it through the fence.
		const attempt = imageAptSourceInUse() ? launchFence.begin() : null;
		if (!delayedSoftwareUpdateStart) {
			delayedSoftwareUpdateStart = delayedStartTimer.set(() => {
				delayedSoftwareUpdateStart = undefined;
				if (attempt !== null) {
					if (!owns(attempt)) return;
					const refusal = launchRefusal();
					if (refusal !== null) {
						failBeforeLaunch(attempt, refusal);
						return;
					}
				}
				if (pendingPackageSuccess.pending) {
					failBeforeLaunch(attempt, "check_unavailable");
					return;
				}
				const outcome = startSoftwareUpdate(onCommitSucceeded, ticket);
				if (!outcome.started) {
					const failure = {
						reason: `Software update could not start after waiting for package discovery: ${outcome.reason}`,
						...((currentUpdateIdentity ?? availableIdentity)
							? {
									identity: (currentUpdateIdentity ??
										availableIdentity) as UpdateIdentity,
								}
							: {}),
					};
					if (failBeforeLaunch(attempt, failure.reason, { failure })) return;
					lastUpdateSucceeded = false;
					lastUpdateFailure = failure;
					broadcastUpdateState();
				}
			}, 3 * 1000);
		}
		if (attempt !== null) launchFence.admit(attempt);
		return { started: true };
	}

	if (shouldUseMocks()) {
		mockSoftwareUpdatePromise = simulateMockSoftwareUpdate();
		void mockSoftwareUpdatePromise;
		return { started: true };
	}

	if (!imageAptSourceInUse()) return softwareUpdateRunner(onCommitSucceeded);
	// A delayed start resuming is its attempt still; any other start is a new
	// one, and only if the runner accepts it.
	const resumed = launchFence.current()?.pending() === true;
	const attempt = launchFence.begin();
	const outcome = softwareUpdateRunner(onCommitSucceeded);
	if (!outcome.started && !resumed) {
		launchFence.drop(attempt);
		// Not accepted: the earlier outcome is still what happened last. (A
		// delayed start that cannot resume ends as its own failure instead.)
		currentUpdateIdentity = shown.identity;
		lastUpdateFailure = shown.failure;
		lastUpdateSucceeded = shown.succeeded;
		lastPreflightFailure = shown.preflight;
		lastCleanupWarning = shown.cleanup;
	} else launchFence.admit(attempt);
	// Started now: a delayed start still armed for this attempt has nothing
	// left to do, and must not find "already updating" and fail it.
	if (outcome.started && delayedSoftwareUpdateStart) {
		delayedStartTimer.clear(delayedSoftwareUpdateStart);
		delayedSoftwareUpdateStart = undefined;
	}
	return outcome;
}

type SoftwareUpdateProcessMonitor = {
	readonly handlers: SoftwareUpdateOutputHandlers;
	// Resolves once softUpdateStatus/lastUpdateSucceeded/lastUpdateFailure are
	// settled — NOT once the detached logging + crash-to-restart tail below has
	// run. That tail deliberately throws via invariant() on a plain success to
	// force an unhandled rejection that restarts the process; a caller
	// awaiting the returned promise must observe getUpdateState() settle
	// without being able to catch (and thus swallow) that intentional crash.
	readonly finish: (
		completion: Promise<number>,
		onCommitSucceeded?: CommitExitHook,
	) => Promise<void>;
};

const DPKG_PACKAGE_ERROR = /^dpkg: error processing /m;

export function createSoftwareUpdateProcessMonitor(
	prefetched = "",
	launched: Pick<SoftUpdateStatus, "run" | "targets"> = {},
	// Image apt source: the attempt whose transaction this monitor settles.
	attempt: InstallAttempt | null = null,
	// The orchestrator's handle on this install, when it started it.
	ticket: PackageLaunchTicket | null = null,
): SoftwareUpdateProcessMonitor {
	// The CeraLive offer this update was taken against, fixed when it is taken.
	const offer = standingCeraliveOffer();
	let rebootAfterUpgrade = false;
	let summaryParseLogged = false;
	// On an image with its own apt source its lines carry the source's token:
	// only whole lines are kept, redacted, before anything parses, publishes
	// or logs them. Every other image keeps the bytes as they arrive.
	const redacting = activeImageAptSource() !== undefined;
	const pending = { stdout: "", stderr: "" };
	const take = (stream: "stdout" | "stderr", data: string): string => {
		if (!redacting) return data;
		const text = pending[stream] + data;
		const cut = text.lastIndexOf("\n") + 1;
		pending[stream] = text.slice(cut);
		return redactImageAptSecret(text.slice(0, cut));
	};
	const flush = () => {
		aptLog += redactImageAptSecret(pending.stdout);
		aptErr += redactImageAptSecret(pending.stderr);
		pending.stdout = "";
		pending.stderr = "";
	};
	const prefetchedLog = redactImageAptSecret(prefetched);
	let aptLog = prefetchedLog;
	let aptErr = "";

	const observeRebootPackages = () => {
		if (rebootAfterUpgrade) return;
		const count = parseUpgradePackageCount(aptLog);
		if (!count.ok) {
			if (!summaryParseLogged && aptLog.includes(" upgraded")) {
				summaryParseLogged = true;
				logParseError(count);
			}
			return;
		}
		if (count.value === 0) return;
		const packageList = parseAptUpgradedPackages(aptLog);
		rebootAfterUpgrade =
			packageList.ok &&
			packageList.value !== undefined &&
			packageListIncludes(packageList.value, rebootPackageList);
	};
	if (prefetchedLog) observeRebootPackages();

	// Only the unit's own lines (not the pinned transfer's) are its progress.
	// A failed read leaves the phase without a number until new lines prove one.
	const publishProgress = (unreadable: boolean) => {
		if (!softUpdateStatus) return;
		observeRebootPackages();
		const previous = softUpdateStatus;
		const next = holdUpdateProgress(previous, {
			...(unreadable
				? withoutNumber(previous)
				: deriveUpdateProgress(aptLog.slice(prefetchedLog.length))),
			...launched,
		});
		if (next === previous) return;
		softUpdateStatus = next;
		broadcastMsg("status", { updating: next, update_state: getUpdateState() });
	};

	// The transaction's own result: what follows it can fail as well.
	let transactionExitCode: number | undefined;

	const handlers: SoftwareUpdateOutputHandlers = {
		onUnitPinned: noteInstallUnitPinned,
		onTransactionEnded: (exitCode) => {
			transactionExitCode = exitCode;
			failedInstallCleanup = exitCode !== 0;
		},
		onStdout: (data) => {
			aptLog += take("stdout", data);
			publishProgress(false);
		},
		onStderr: (data) => {
			aptErr += take("stderr", data);
		},
		onObserverError: (error, suppressedRetries = 0) => {
			logger.warn(
				"Software update observer retrying after a local read failure",
				{
					error,
					suppressed_retries: suppressedRetries,
				},
			);
			publishProgress(true);
		},
	};

	const settle = async (
		completion: Promise<number>,
		owned: boolean,
	): Promise<number> => {
		let code: number;
		// Ended before its unit was submitted, for an install the orchestrator
		// started: the install transaction never ran, so the orchestrator
		// queues it again instead of recording a failed download. A start of
		// its own (the Packages card's) keeps the plain failure.
		let refused = false;
		const failureId = randomUUID();
		try {
			code = await completion;
			flush();
		} catch (err) {
			flush();
			// Image apt source: the attempt ended before the launcher submitted
			// anything. That end was published where it happened; it is no error
			// of the transaction.
			if (isOwnerEnded(err)) return 1;
			// An image with its own apt source keeps its own end for a launch
			// that never submitted (failBeforeLaunch below, PACKAGE_INSTALL_REFUSED):
			// its installs start only on request, so nothing queues them again.
			refused =
				ticket !== null &&
				attempt === null &&
				err instanceof DetachedAptLaunchRefusedError;
			// Recorded at once, before the cache cleanup below waits: the
			// orchestrator (a stream start's admission included) must know
			// there is no unit of this install's to stop.
			if (refused && ticket !== null) refusedLaunches.set(ticket, failureId);
			const message = redactImageAptSecret(
				err instanceof Error ? err.message : String(err),
			);
			aptErr += aptErr.length > 0 ? `\n${message}` : message;
			code =
				err instanceof DetachedAptServiceCleanupError &&
				err.transactionExitCode !== 0
					? err.transactionExitCode
					: 1;
		}

		const failed = () => ({
			reason: aptErr.trim() || `apt-get exited with code ${code}`,
			failure_id: randomUUID(),
			...((currentUpdateIdentity ?? availableIdentity)
				? {
						identity: (currentUpdateIdentity ??
							availableIdentity) as UpdateIdentity,
					}
				: {}),
		});
		// Image apt source, before the unit launched (the download under the
		// pin, a launcher that could not submit): the failure is settled at
		// once, with no wait before it in which a stream could take its place.
		// The archives are cleaned by the next install's preflight. An attempt
		// that ended already has published its end and settles nothing here.
		if (attempt !== null && attempt.state() !== "submitted") {
			if (code !== 0) {
				const failure = failed();
				failBeforeLaunch(attempt, failure.reason, {
					failure,
					notify: notifyUpdateFailed,
				});
			}
			return code;
		}
		failedInstallCleanup = code !== 0 && !refused;
		// Keep the in-flight latch until cleanup settles; its result cannot change code.
		const cleaned = await cleanAptCache(defaultAptSpaceDeps.run);
		lastCleanupWarning =
			code === 0 && !cleaned ? "post_clean_failed" : undefined;
		// Read while this update still holds the updater, so no check or start interleaves.
		if (code === 0 && softUpdateStatus)
			await withdrawCeraliveOfferIfInstalled(offer);

		if (softUpdateStatus) {
			// The orchestrator took the refusal during the cleanup and queued
			// the install again already: the offer stays on the wire.
			const taken = refused && ticket !== null && !refusedLaunches.has(ticket);
			const failure =
				code === 0 || taken
					? null
					: {
							...failed(),
							failure_id: failureId,
							...(refused ? { retryable: true as const } : {}),
						};
			// getUpdateState()-relevant assignments happen FIRST and
			// unconditionally, before any broadcast/notification call below —
			// a caller awaiting settle() must observe the real outcome even if
			// a broadcast fails for some unrelated reason.
			lastUpdateSucceeded = code === 0;
			if (code === 0 && owned) pendingPackageSuccess.observe();
			lastUpdateFailure = failure;
			// A package's own script can stop dpkg before the first "Unpacking"
			// (the unit runs in the C locale). apt runs dpkg in a terminal of its
			// own and passes on what dpkg writes there, errors included, on stdout.
			// When apt itself succeeded, its versions are installed and none failed.
			dpkgFailureId =
				transactionExitCode !== 0 &&
				(softUpdateStatus.unpacking > 0 ||
					softUpdateStatus.setting_up > 0 ||
					DPKG_PACKAGE_ERROR.test(aptLog.slice(prefetchedLog.length)) ||
					DPKG_PACKAGE_ERROR.test(aptErr))
					? failure?.failure_id
					: undefined;
			softUpdateStatus.result = code === 0 ? code : aptErr;
			const settledStatus = softUpdateStatus;
			softUpdateStatus = null;
			try {
				if (refused) {
					logger.warn(
						"Software update did not start; nothing was installed and the install is retried",
						{ reason: aptErr.trim() },
					);
				} else if (failure) {
					notificationBroadcast(
						"ceralive_update_failed",
						"error",
						"The software update failed. Open Settings → Software Updates to see the reason and retry.",
						0,
						true,
						true,
						true,
						"notifications.ceraliveUpdateFailed",
						undefined,
						{
							action: {
								schema: 1,
								kind: "navigate",
								target: "updates-dialog",
								labelKey: "notifications.openUpdates",
							},
						},
					);
				}
				// A refusal the orchestrator retries is not a finished install:
				// the overlay clears without a result, so no tab announces a
				// failure for it.
				broadcastMsg("status", {
					updating: refused ? null : settledStatus,
					update_state: getUpdateState(),
				});
				broadcastUpdateState();
			} catch (broadcastError) {
				// The outcome is already recorded above; a broadcast/notification
				// failure must never mask it or make settle() throw — that would
				// let an upstream guard (guardNonCritical) swallow the deliberate
				// crash-to-restart `finish()`'s tail fires on a plain success.
				logger.warn("Software update settle: broadcast failed", {
					error: broadcastError,
				});
			}
		}

		return code;
	};

	const finish = (
		completion: Promise<number>,
		onCommitSucceeded?: CommitExitHook,
	): Promise<void> => {
		const settled = settle(completion, onCommitSucceeded !== undefined);
		const cleanedUp = () => {
			failedInstallCleanup = false;
		};
		void settled.then(cleanedUp, cleanedUp);
		// Keep the deliberate restart detached so a caller's catch cannot swallow it.
		void settled.then((code) => {
			// Image apt source: an install that ended before its unit launched
			// has nothing to report here, the prefetched output included.
			if (attempt !== null && attempt.state() === "ended") return;
			if (aptLog) logger.info(aptLog);
			if (aptErr) logger.error(aptErr);

			if (code === 0) {
				// Persist the observed commit success before deliberately exiting;
				// the observer has already drained output and cleaned up the unit.
				void finishSoftwareUpdateRestart(onCommitSucceeded, () => {
					if (rebootAfterUpgrade && !onCommitSucceeded) {
						rebootAfterUpdate();
					} else {
						invariant(false, UPDATE_RESTART_REASON);
					}
				});
			}
		});
		return settled.then(() => undefined);
	};

	return { handlers, finish };
}

async function doSoftwareUpdate(
	onCommitSucceeded?: () => void,
	admission?: AptTransferAdmission,
	attempt: InstallAttempt | null = null,
): Promise<boolean> {
	return runLegacyPackageEffects(
		() => prepareSoftwareUpdate(onCommitSucceeded, admission, attempt),
		() => {
			if (attempt !== null) {
				failBeforeLaunch(attempt, "not_started");
				return false;
			}
			return clearUnlaunchedUpdate();
		},
	);
}

/** Ends an install that never launched. Always false: nothing was handed on. */
function clearUnlaunchedUpdate(): false {
	softUpdateStatus = null;
	// Omitting updating leaves the browser holding the running frame.
	broadcastMsg("status", { updating: null, update_state: getUpdateState() });
	return false;
}

/**
 * Prepares the install and hands it to the launcher. Resolves true once the
 * launcher has the transaction (its result then ends the install), false when
 * the install ended here. `attempt` is the install's attempt on an image with
 * its own apt source, null on any other.
 */
async function prepareSoftwareUpdate(
	onCommitSucceeded?: () => void,
	admission?: AptTransferAdmission,
	attempt: InstallAttempt | null = null,
): Promise<boolean> {
	pendingPackageSuccess.assertEffectsAllowed();
	const startingStatus = softUpdateStatus;
	const ticket = launchTicket;
	// Image apt source, read after every wait: the attempt goes on only while
	// it is pending, updates are on and no stream is up. Anything else ends it
	// here as a refusal, and an attempt that ended already writes nothing more.
	const stopped = (): boolean => {
		if (attempt === null) return false;
		if (!owns(attempt)) return true;
		const refusal = launchRefusal();
		if (refusal === null) return false;
		failBeforeLaunch(attempt, refusal);
		return true;
	};
	// Image apt source: this path's own end, as `failed` with `reason`, once.
	const refused = (reason: string, end?: AttemptEnd): boolean =>
		attempt !== null && (failBeforeLaunch(attempt, reason, end) || true);
	// Image apt source: the install as the owner of every command and write
	// below. The spawn primitives and the owned writes ask it before they act.
	const effects = effectOwner(attempt);
	if (stopped()) return false;
	if (!aptUpdatesEnabled() || !isStreamConfirmedIdle())
		return clearUnlaunchedUpdate();

	const capabilities = await readPackageCapabilities(attempt);
	if (stopped()) return false;
	if (capabilities === null || imageSourceRefused(capabilities)) {
		if (refused("discovery_failed")) return false;
		refuseUnknownPackageInstall();
		return false;
	}
	const network = await openAptNetwork(
		capabilities,
		false,
		{ maxAgeMs: 0 },
		admission,
	);
	if (stopped()) return false;
	const reachability = network.reachability;
	// Image apt source: a route this fresh probe finds dead refuses the
	// install here, by the probe's verdict, before any simulation runs.
	if (attempt !== null && reachability.verdict === "unreachable") {
		lastAptReachability = aptReachabilityWire(reachability);
		if (refused("repos_unreachable")) return false;
	}
	pendingPackageSuccess.assertEffectsAllowed();
	const freshCapabilities = await readPackageCapabilities(attempt);
	if (stopped()) return false;
	if (freshCapabilities === null || imageSourceRefused(freshCapabilities)) {
		if (refused("discovery_failed")) return false;
		refuseUnknownPackageInstall();
		return false;
	}
	const capable = freshCapabilities.mode === "capable";
	pendingPackageSuccess.assertEffectsAllowed();
	const imageRefusal = imageSourceInstallRefusal();
	if (imageRefusal !== null && refused(imageRefusal)) return false;
	if (capable) {
		const discovery = await network.within(
			(reached) => getCapableUpdateSize(reached, undefined, attempt),
			(): SoftwareUpdateError => {
				if (owns(attempt)) failCurrentCheck("discovery_failed");
				return "discovery_failed";
			},
		);
		if (stopped()) return false;
		if (discovery !== null) {
			const reason = aptAllRefusal?.reason ?? "discovery_failed";
			if (refused(reason)) return false;
			if (startingStatus !== null && softUpdateStatus === startingStatus) {
				// The orchestrator uses the ID to link the failure to its event.
				const failure = {
					reason,
					...(ticket === null ? {} : { failure_id: randomUUID() }),
				};
				installDiscoveryFailure = failure;
				publishAttemptEnd(reason, { failure }, ticket);
			}
			return false;
		}
	}
	// The one vector this run simulates, sizes, launches and publishes.
	const admitted = capable ? actionableAllPackages : undefined;
	lastAptReachability = aptReachabilityWire(reachability);
	if (
		reachability.verdict === "unreachable" ||
		reachability.verdict === "captive_portal" ||
		reachability.verdict === "probe_unavailable" ||
		reachability.verdict === "credentials_invalid" ||
		(admitted ? admitted.length === 0 : actionableAppPackages.length === 0)
	) {
		const reason =
			reachability.verdict === "captive_portal"
				? "A captive portal prevented the software update."
				: reachability.verdict === "probe_unavailable"
					? "The repository probe tooling is unavailable."
					: reachability.verdict === "credentials_invalid"
						? "The APT client certificate was rejected."
						: reachability.verdict === "unreachable"
							? "The software repositories are unreachable."
							: "No actionable application packages are available.";
		if (refused(reason)) return false;
		lastUpdateSucceeded = false;
		lastUpdateFailure = { reason };
		if (softUpdateStatus) softUpdateStatus.result = reason;
		broadcastMsg("status", {
			updating: softUpdateStatus,
			update_state: getUpdateState(),
		});
		softUpdateStatus = null;
		broadcastUpdateState();
		return false;
	}
	const args = admitted
		? buildAptAllInstallArgs(
				admitted,
				installFamily(network.reachability.verdict),
			)
		: buildAptUpgradeArgs(actionableAppPackages, reachability.verdict);
	let targets: UpdateTarget[] | undefined;
	if (admitted) {
		try {
			const probe = await network.within(
				(reached) =>
					runAptCommand(
						[
							"/usr/bin/apt-get",
							"-s",
							"-o",
							"Debug::NoLocking=1",
							...buildAptAllInstallArgs(
								admitted,
								installFamily(reached.verdict),
							).filter((arg) => arg !== "-y" && arg !== "--no-download"),
						],
						APT_DISCOVERY_TIMEOUT_MS,
						undefined,
						effects,
					),
				() => ({ exitCode: 1, stdout: "", stderr: "update routing refused" }),
			);
			if (stopped()) return false;
			if (probe.exitCode !== 0)
				throw new AptAllRefusalError("discovery_failed", "pinned-simulation", {
					exit: probe.exitCode,
					detail: probe.stderr,
				});
			assertPinnedInstallSimulation(probe.stdout, admitted);
			targets = admittedTargets(probe.stdout) ?? undefined;
		} catch (error) {
			if (!(error instanceof AptAllRefusalError)) throw error;
			logAptAllRefusal(error);
			if (refused(error.reason, { notify: notifyUpdateRefused })) return false;
			lastUpdateFailure = { reason: error.reason };
			softUpdateStatus = null;
			notificationBroadcast(
				"ceralive_update_failed",
				"error",
				"The software update was refused. Open Settings → Software Updates to see the reason.",
				0,
				true,
				true,
			);
			broadcastMsg("status", {
				updating: null,
				update_state: getUpdateState(),
			});
			return false;
		}
	}
	if (capable && aptAllRefusal !== null) {
		if (refused(aptAllRefusal.reason)) return false;
		lastUpdateFailure = { reason: aptAllRefusal.reason };
		softUpdateStatus = null;
		broadcastMsg("status", { updating: null, update_state: getUpdateState() });
		return false;
	}
	try {
		await network.within(
			(reached) =>
				preflightAptSpace(
					admitted && network.pinned
						? buildAptAllInstallArgs(admitted, installFamily(reached.verdict))
						: args,
					effects === undefined
						? pendingAwareAptSpaceDeps
						: ownedAptSpaceDeps(effects),
				),
			() => {
				throw new AptPreflightError("probe_failed");
			},
		);
	} catch (error) {
		if (pendingPackageSuccess.pending)
			throw new PendingPackageSuccessError(
				"package success persistence pending",
			);
		if (!(error instanceof AptPreflightError)) throw error;
		if (attempt !== null) {
			// An attempt that ended while the preflight ran stays as it ended.
			if (!stopped()) {
				logger.warn("Software update preflight refused", {
					preflight_reason: error.reason,
				});
				failBeforeLaunch(attempt, error.reason, { preflight: error.reason });
			}
			return false;
		}
		lastPreflightFailure = error.reason;
		lastUpdateFailure = null;
		lastUpdateSucceeded = false;
		lastCleanupWarning = undefined;
		// Omission preserves the browser's overlay. Clear and terminal must be ONE frame.
		softUpdateStatus = null;
		logger.warn("Software update preflight refused", {
			preflight_reason: error.reason,
		});
		broadcastMsg("status", { updating: null, update_state: getUpdateState() });
		return false;
	}
	if (stopped()) return false;
	// Fetch under the pin so the unit's own download stage is a cache hit.
	let prefetched = "";
	if (capable && network.pinned) {
		// The transfer runs before the unit exists: name it.
		if (softUpdateStatus) {
			softUpdateStatus = {
				...PHASE_MARKERS.downloading,
				run: softUpdateStatus.run,
				...(targets ? { targets } : {}),
			};
			broadcastMsg("status", {
				updating: softUpdateStatus,
				update_state: getUpdateState(),
			});
		}
		const fetched = await network.transfer(
			async (reached, signal, transfer) => {
				const result = await runAptCommand(
					buildAptAllDownloadArgs(aptFamilyArgs(reached.verdict)),
					APT_DOWNLOAD_TIMEOUT_MS,
					signal,
					effects,
				);
				// Updates turned off, or a stream, during the download end the
				// install as that, whatever the download itself returned.
				effects?.ended();
				// Image apt source: a download failure no other transport will be
				// tried after is settled here, when it is known. The routing
				// teardown that follows is a wait, and a stream admitted during it
				// must find apt's failure, not take its place.
				if (
					attempt !== null &&
					result.exitCode !== 0 &&
					signal?.aborted !== true &&
					(transfer.last || classifyAptFetchFailure(result) === undefined)
				)
					settleDownloadFailure(attempt, result);
				return result;
			},
			{ abortable: true },
		);
		// An attempt that ended during the transfer is over; a live stream nobody
		// admitted ends it as `streaming` below.
		if (!owns(attempt)) return false;
		if (fetched.exitCode !== 0 && !network.aborted()) {
			const failed = createSoftwareUpdateProcessMonitor("", {}, attempt);
			failed.handlers.onStdout(fetched.stdout);
			failed.handlers.onStderr(fetched.stderr);
			await failed.finish(Promise.resolve(fetched.exitCode));
			return false;
		}
		prefetched = fetched.stdout;
	}
	let planSaved = true;
	if (admitted && ticket?.savePlan) {
		try {
			await ticket.savePlan(admitted);
		} catch (error) {
			planSaved = false;
			logger.warn(
				"Software update not launched: the package versions could not be saved",
				{ error },
			);
		}
	}
	// Stamp after preflight so a refusal does not suppress stream restoration.
	assertDisruptiveActionFree();
	if (network.aborted() || !isStreamConfirmedIdle()) {
		refuseUpdateStart("streaming");
		// Image apt source: stream admission, the pinned transfer's own abort
		// and a liveness-only abort alike end the install as a refusal.
		if (refused("streaming")) return false;
		return clearUnlaunchedUpdate();
	}
	if (!planSaved) {
		const failure = { reason: "not_started", failure_id: randomUUID() };
		if (!refused(failure.reason, { failure }))
			publishAttemptEnd(failure.reason, { failure }, ticket);
		return false;
	}
	pendingPackageSuccess.assertEffectsAllowed();
	if (stopped()) return false;
	// Image apt source: noted inside the launch fence, right before the unit
	// is submitted, so an install that ends first leaves no such note.
	if (attempt === null) notePlannedShutdown("software_update");
	const monitor = createSoftwareUpdateProcessMonitor(
		prefetched,
		{
			run: softUpdateStatus?.run,
			...(targets ? { targets } : {}),
		},
		attempt,
		launchTicket,
	);
	const finalFamily = installFamily(network.reachability.verdict);
	const detachedArgs =
		admitted && network.pinned
			? buildAptAllInstallArgs(admitted, finalFamily)
			: args;
	lastAptReachability = aptReachabilityWire(network.reachability);

	// 2026-08-29: apt can restart ceralive.service from a package script;
	// running it in this unit's cgroup then lets that restart kill the package
	// transaction itself. PID 1 owns this service, and the next backend process
	// reattaches to its durable output instead of relaunching apt.
	// Image apt source: the launcher submits the unit inside the launch fence.
	// Until `systemd-run` returned there (or an uncertain submission was counted
	// as a launch) the install has not launched, and a stream or updates turned
	// off still end it; from then on the unit's own result decides.
	const handlers: SoftwareUpdateOutputHandlers =
		attempt === null
			? monitor.handlers
			: { ...monitor.handlers, submit: fencedSubmission(attempt) };
	// The launcher's commands and its spool setup are run for the install.
	const unit = defaultDetachedAptServiceDeps(effects);
	// The launcher's waits (its look for a unit, the spool setup) are the
	// attempt's: the updater is not free until they have returned.
	const release = attempt === null ? undefined : launchFence.hold(attempt);
	const launched = monitor.finish(
		capable
			? runDetachedAptAll(detachedArgs, finalFamily, handlers, unit)
			: runDetachedAptUpgrade(args, handlers, unit),
		capable ? onCommitSucceeded : undefined,
	);
	void (release === undefined ? launched : launched.finally(release));
	return true;
}

/**
 * Image apt source: the space preflight's commands, run for the install (its
 * first one cleans the archive cache).
 */
function ownedAptSpaceDeps(
	owner: EffectOwner,
): typeof pendingAwareAptSpaceDeps {
	return {
		...pendingAwareAptSpaceDeps,
		owner,
		run: (argv, options) =>
			pendingAwareAptSpaceDeps.run(argv, { ...options, owner }),
		// Refused as a rejection, not a throw: both looks of a pair are joined.
		stat: async (file) => {
			assertOwnerMayRead(owner, "the archive directory");
			return pendingAwareAptSpaceDeps.stat(file);
		},
		statfs: async (file) => {
			assertOwnerMayRead(owner, "the archive directory's free space");
			return pendingAwareAptSpaceDeps.statfs(file);
		},
	};
}

/**
 * Image apt source: the download under the pin failed for good. `failed` with
 * apt's own error and a failure id, published before the pin is torn down.
 */
function settleDownloadFailure(
	attempt: InstallAttempt,
	fetched: SpawnWithTimeoutResult,
): void {
	const stdout = redactImageAptSecret(fetched.stdout);
	const stderr = redactImageAptSecret(fetched.stderr);
	const reason =
		stderr.trim() || `apt-get exited with code ${fetched.exitCode}`;
	const ended = failBeforeLaunch(attempt, reason, {
		failure: {
			reason,
			failure_id: randomUUID(),
			...((currentUpdateIdentity ?? availableIdentity)
				? {
						identity: (currentUpdateIdentity ??
							availableIdentity) as UpdateIdentity,
					}
				: {}),
		},
		notify: notifyUpdateFailed,
	});
	if (!ended) return;
	if (stdout) logger.info(stdout);
	if (stderr) logger.error(stderr);
}

/**
 * Image apt source: the launcher's pass through the launch fence. Inside it,
 * and nowhere else, the unit is submitted: the attempt must still be pending,
 * updates on and no stream up, read right before `systemd-run`. A submission
 * the launcher reports as definitively refused ends the attempt there, with
 * its error on the wire; any other outcome is a launch.
 */
function fencedSubmission(
	attempt: InstallAttempt,
): NonNullable<SoftwareUpdateOutputHandlers["submit"]> {
	return (launch) =>
		launchFence.submit(attempt, {
			refusal: launchRefusal,
			refuse: (reason) => publishAttemptEnd(reason),
			launch: () => {
				notePlannedShutdown("software_update");
				return launch();
			},
			refused: (error) => {
				const reason =
					redactImageAptSecret(
						error instanceof Error ? error.message : String(error),
					).trim() || "the update unit was refused";
				publishAttemptEnd(reason, {
					failure: {
						reason,
						failure_id: randomUUID(),
						...((currentUpdateIdentity ?? availableIdentity)
							? {
									identity: (currentUpdateIdentity ??
										availableIdentity) as UpdateIdentity,
								}
							: {}),
					},
					notify: notifyUpdateFailed,
				});
			},
		});
}

/**
 * On an image with its own apt source an install never runs over an
 * interrupted dpkg run, nor before the clock gate opened. (The check it starts
 * with refused already unless both suites refreshed.) Null when it may go ahead.
 */
function imageSourceInstallRefusal(): string | null {
	if (activeImageAptSource() === undefined) return null;
	if (!imageClockUsable()) return "check_unavailable";
	if (imageSourceDpkgInterrupted()) return "dpkg_interrupted";
	return null;
}

function refuseUnknownPackageInstall(): void {
	lastUpdateFailure = { reason: "discovery_failed" };
	softUpdateStatus = null;
	broadcastMsg("status", { updating: null, update_state: getUpdateState() });
}

/**
 * What the last recovery attempt established about the detached install unit.
 * `false` from recovery covers both a unit proven gone and a probe that never
 * ran (updates disabled, mocks, a transaction already observed), and only the
 * first may be read as "nothing survived the restart".
 */
export type InstallUnitVerdict = "attached" | "absent" | "not-probed";

let lastInstallUnitVerdict: InstallUnitVerdict = "not-probed";

/**
 * A stopped install unit that systemd keeps loaded for the rest of this boot
 * (an image's shutdown drain names it in After=). systemd refuses a new unit by
 * that name, so a start is refused up front instead of failing after the
 * orchestrator recorded an install attempt.
 */
let installUnitPinned = false;

function noteInstallUnitPinned(): void {
	if (installUnitPinned) return;
	installUnitPinned = true;
	logger.warn(
		"Software update: the stopped install unit stays loaded until the next boot; installs wait for a restart",
	);
}

/** Whether a start would be refused for a pinned install unit right now. */
export function isInstallUnitPinned(): boolean {
	return installUnitPinned;
}

let installUnitProof: Promise<boolean> | undefined;

/**
 * True only when systemd answers that no unit by the install unit's name is
 * loaded; that also clears a pin noted earlier (a temporary reference, such as
 * a D-Bus client's, has gone). A loaded unit, or no answer, is false: the
 * caller retries later instead of launching into a refusal.
 */
export function proveInstallUnitFree(): Promise<boolean> {
	if (!aptUpdatesEnabled() || shouldUseMocks()) return Promise.resolve(true);
	if (!installUnitProof) {
		const proof = readInstallUnitFree();
		installUnitProof = proof;
		void proof.then(() => {
			if (installUnitProof === proof) installUnitProof = undefined;
		});
	}
	return installUnitProof;
}

let installUnitProofFailing = false;

async function readInstallUnitFree(): Promise<boolean> {
	try {
		const unit = await defaultDetachedAptServiceDeps().inspect();
		installUnitProofFailing = false;
		if (unit.kind === "absent" && !unit.loaded) {
			installUnitPinned = false;
			return true;
		}
		if (unit.kind === "absent") noteInstallUnitPinned();
		return false;
	} catch (error) {
		// Fail closed, but say why installs wait: once per run of failures.
		if (!installUnitProofFailing)
			logger.warn(
				"Software update: the install unit could not be read; installs wait until it can",
				{ error },
			);
		installUnitProofFailing = true;
		return false;
	}
}

export function getLastInstallUnitVerdict(): InstallUnitVerdict {
	return lastInstallUnitVerdict;
}

/** What an install a tab watched did, read once CeraUI restarted under it. */
export function readSoftwareUpdateOutcome(
	targets: readonly UpdateTarget[],
): Promise<UpdateOutcome> {
	if (!aptUpdatesEnabled() || shouldUseMocks())
		return Promise.resolve({ kind: "unknown" });
	return readUpdateOutcome(targets, {
		inspect: () => defaultDetachedAptServiceDeps().inspect(),
		// Recovery looks at the unit after startup unless startup refused it.
		observed: () =>
			isUpdating() ||
			(lastInstallUnitVerdict === "not-probed" &&
				!getBootReadiness().degradedSubsystems.includes(
					"update-orchestrator-maintenance",
				)),
		run: spawnWithTimeout,
		now: Date.now,
	});
}

async function recoverSoftwareUpdate(
	deps: SoftwareUpdateRecoveryDeps = defaultSoftwareUpdateRecoveryDeps,
): Promise<boolean> {
	if (pendingPackageSuccess.pending) return false;
	// Reset first: a throwing probe must not leave an older attempt's verdict.
	lastInstallUnitVerdict = "not-probed";
	if (!aptUpdatesEnabled() || shouldUseMocks() || isUpdating()) return false;

	const monitor = createSoftwareUpdateProcessMonitor();
	const recovered = await deps.recover({
		...monitor.handlers,
		onAttached: () => {
			softUpdateStatus = {
				total: 0,
				downloading: 0,
				unpacking: 0,
				setting_up: 0,
			};
			lastUpdateFailure = null;
			lastUpdateSucceeded = false;
			lastPreflightFailure = null;
			lastCleanupWarning = undefined;
			logger.warn(
				"Software update: reattached to the detached apt transaction",
			);
			try {
				broadcastMsg("status", {
					updating: softUpdateStatus,
					update_state: getUpdateState(),
				});
			} catch (broadcastError) {
				// The reattachment above already happened; a broadcast failure
				// must never turn into a thrown, uncaught exception here — that
				// would reject the whole recovery attempt and lose the very
				// evidence (an already-finished unit's outcome) this path exists
				// to observe.
				logger.warn("Software update recovery: broadcast failed", {
					error: broadcastError,
				});
			}
		},
	});
	// `null` means `systemctl show` named the fixed unit and answered
	// `LoadState=not-found`. Absence is not identity-checked (there is nothing
	// to check); a loaded unit is, and an unreadable probe throws instead.
	if (!recovered) {
		lastInstallUnitVerdict = "absent";
		return false;
	}
	lastInstallUnitVerdict = "attached";

	if (recovered.wasAlreadyFinished) {
		// Only a bounded final drain + cleanup remain (no poll loop) — awaiting
		// it here is what makes getUpdateState() authoritative the instant this
		// function returns, instead of leaving a window where the unit is
		// already gone from systemd's view but its outcome is not yet recorded.
		// That window is exactly what let the update-orchestrator's own resume
		// (resume.ts resumeCommitting()) observe neither a live nor a settled
		// state and misclassify a successful recovery as unresolved.
		launchFence.adopt();
		await monitor.finish(recovered.completion, getRecoveredUpdateExitHook());
	} else {
		// Still running: this can take minutes. Never block boot on it.
		launchFence.adopt();
		void monitor.finish(recovered.completion, getRecoveredUpdateExitHook());
	}
	return true;
}

/** The deliberate crash a finished update ends the process with, so systemd restarts CeraUI. */
export const UPDATE_RESTART_REASON =
	"software update complete; exiting to restart CeraUI";

export function recoverSoftwareUpdateIfRunning(
	deps: SoftwareUpdateRecoveryDeps = defaultSoftwareUpdateRecoveryDeps,
): Promise<boolean> {
	return recoverSoftwareUpdateWithCoordination({
		attempt: () => recoverSoftwareUpdate(deps),
		scheduleRetry: deps.scheduleRetry,
		resumePeriodicChecks: deps.resumePeriodicChecks,
		reportRetryError: (error) => {
			logger.warn("Software update recovery probe will retry", { error });
		},
	});
}
