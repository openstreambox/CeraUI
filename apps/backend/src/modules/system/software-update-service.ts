/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

import {
	assertOwnerMayRead,
	type EffectOwner,
} from "../../helpers/effect-owner.ts";
import { spawnWithTimeout } from "../../helpers/spawn-policy.ts";
import {
	imageAptSourceInUse,
	isImageAptSourcePair,
} from "./image-apt-source.ts";
import { classifyPackageLayer } from "./package-layer.ts";
import {
	prepareSoftwareUpdateOutput,
	readSoftwareUpdateOutput,
	type SoftwareUpdateOutputPaths,
	type SoftwareUpdateOutputRead,
	softwareUpdateOutputPaths,
	UnsafeSoftwareUpdateOutputPathError,
} from "./software-update-output.ts";
import {
	cacheOnlyAptInstallArgv,
	DetachedAptServiceCommandError,
	DetachedAptServiceIdentityError,
	expectedAptAllScript,
	InvalidDetachedAptUpgradeArgumentsError,
	isExpectedAptUpgradeArgv,
	SOFTWARE_UPDATE_DESCRIPTION,
	SOFTWARE_UPDATE_FRAGMENT_PATH,
	SOFTWARE_UPDATE_LOCK,
	SOFTWARE_UPDATE_UNIT,
	validateDetachedAptServiceFragment,
} from "./software-update-service-contract.ts";
import {
	type DetachedAptServiceState,
	type FinishedDetachedAptServiceState,
	parseDetachedAptServiceProbe,
} from "./software-update-service-state.ts";
import {
	readStoredStateFile,
	STORED_STATE_LIMITS,
} from "./update-orchestrator/stored-state-file.ts";

const SYSTEMD_COMMAND_TIMEOUT_MS = 10_000;
/**
 * A shutdown waits for a running transaction: the image's write drain
 * (ceralive-write-drain.service) stops first. Ordering from this side never
 * keeps the stopped unit loaded; the drain naming this unit in After= would.
 *
 * It is the first --property on purpose. systemd writes the transient file one
 * property at a time, in the order systemd-run sends them (Description, each
 * --property, then the service settings), and starts a new section header
 * whenever the section changes. A [Unit] property between the output paths and
 * the rest would give the file two [Service] sections, which
 * validateDetachedAptServiceFragment refuses as foreign.
 */
const DRAIN_ORDER = ["--property=Before=ceralive-write-drain.service"] as const;

export type {
	SoftwareUpdateOutputPaths,
	SoftwareUpdateOutputRead,
} from "./software-update-output.ts";
export {
	DetachedAptServiceCommandError,
	DetachedAptServiceIdentityError,
	InvalidDetachedAptUpgradeArgumentsError,
	validateDetachedAptServiceFragment,
	validateDetachedAptServiceIdentity,
} from "./software-update-service-contract.ts";
export type {
	DetachedAptServiceState,
	FinishedDetachedAptServiceState,
} from "./software-update-service-state.ts";
export {
	DetachedAptServiceStateError,
	parseDetachedAptServiceProbe,
	parseDetachedAptServiceState,
} from "./software-update-service-state.ts";

export type DetachedAptServiceDeps = {
	readonly outputPaths: SoftwareUpdateOutputPaths;
	readonly prepareOutput: () => Promise<void>;
	readonly start: (command: readonly string[]) => Promise<void>;
	readonly inspect: () => Promise<DetachedAptServiceState>;
	readonly cleanup: (state: FinishedDetachedAptServiceState) => Promise<void>;
	readonly readOutput: (
		file: string,
		offset: number,
	) => Promise<SoftwareUpdateOutputRead>;
	readonly sleep: (milliseconds: number) => Promise<void>;
	readonly now?: () => number;
};

export function buildDetachedAptUpgradeCommand(
	aptArgs: readonly string[],
	outputPaths: SoftwareUpdateOutputPaths,
): string[] {
	// The legacy roster upgrade never runs on an image with its own apt source.
	if (
		imageAptSourceInUse() ||
		!isExpectedAptUpgradeArgv(["/usr/bin/apt-get", ...aptArgs])
	) {
		throw new InvalidDetachedAptUpgradeArgumentsError();
	}
	const installAt = aptArgs.indexOf("install");
	const packages = installAt < 0 ? [] : aptArgs.slice(installAt + 1);
	if (
		packages.length === 0 ||
		packages.some((name) => classifyPackageLayer(name) !== "app") ||
		packages.some(
			(name, index) => index > 0 && (packages[index - 1] ?? "") > name,
		)
	) {
		throw new InvalidDetachedAptUpgradeArgumentsError();
	}
	const trustedPaths = softwareUpdateOutputPaths();
	if (
		outputPaths.stdout !== trustedPaths.stdout ||
		outputPaths.stderr !== trustedPaths.stderr
	) {
		throw new UnsafeSoftwareUpdateOutputPathError(
			outputPaths.stdout,
			"runtime paths are fixed",
		);
	}
	return [
		"systemd-run",
		`--unit=${SOFTWARE_UPDATE_UNIT}`,
		`--description=${SOFTWARE_UPDATE_DESCRIPTION}`,
		...DRAIN_ORDER,
		"--remain-after-exit",
		"--quiet",
		"--service-type=exec",
		"--expand-environment=no",
		// Progress is read from APT's and dpkg's own lines: keep them untranslated.
		"--setenv=LC_ALL=C",
		`--property=StandardOutput=append:${outputPaths.stdout}`,
		`--property=StandardError=append:${outputPaths.stderr}`,
		"--",
		"/usr/bin/apt-get",
		...aptArgs,
	];
}

export function buildDetachedAptAllCommand(
	installArgs: readonly string[],
	verdict: "any" | "force_ipv4" | "force_ipv6",
	outputPaths: SoftwareUpdateOutputPaths,
	cacheOnly = false,
): string[] {
	const family =
		verdict === "any"
			? []
			: ["-o", `Acquire::ForceIPv${verdict === "force_ipv4" ? "4" : "6"}=true`];
	// An image with its own apt source launches only with its source pair right
	// before `install` (an earlier backend's unit without it is still adopted).
	const at = installArgs.indexOf("install");
	if (
		imageAptSourceInUse() &&
		!isImageAptSourcePair(installArgs.slice(at - 4, at))
	)
		throw new InvalidDetachedAptUpgradeArgumentsError();
	const apt = cacheOnly
		? cacheOnlyAptInstallArgv(installArgs)
		: ["/bin/sh", "-ec", expectedAptAllScript(installArgs, family)];
	const trusted = softwareUpdateOutputPaths();
	if (
		outputPaths.stdout !== trusted.stdout ||
		outputPaths.stderr !== trusted.stderr
	)
		throw new UnsafeSoftwareUpdateOutputPathError(
			outputPaths.stdout,
			"runtime paths are fixed",
		);
	return [
		"systemd-run",
		`--unit=${SOFTWARE_UPDATE_UNIT}`,
		`--description=${SOFTWARE_UPDATE_DESCRIPTION}`,
		...DRAIN_ORDER,
		"--remain-after-exit",
		"--quiet",
		"--service-type=exec",
		"--expand-environment=no",
		// Progress is read from APT's and dpkg's own lines: keep them untranslated.
		"--setenv=LC_ALL=C",
		`--property=StandardOutput=append:${outputPaths.stdout}`,
		`--property=StandardError=append:${outputPaths.stderr}`,
		"--",
		"/usr/bin/flock",
		"-x",
		SOFTWARE_UPDATE_LOCK,
		...apt,
	];
}

async function requireSuccessfulCommand(
	command: string[],
	owner?: EffectOwner,
): Promise<string> {
	const result = await spawnWithTimeout(command, {
		timeoutMs: SYSTEMD_COMMAND_TIMEOUT_MS,
		owner,
	});
	if (result.exitCode !== 0) {
		throw new DetachedAptServiceCommandError(
			command,
			result.exitCode,
			result.stderr,
		);
	}
	return result.stdout;
}

async function inspectService(
	owner?: EffectOwner,
): Promise<DetachedAptServiceState> {
	const command = [
		"systemctl",
		"show",
		SOFTWARE_UPDATE_UNIT,
		"--property=Id,FragmentPath,Description,LoadState,ActiveState,SubState,Job,Transient,Type,RemainAfterExit,User,ExecMainCode,ExecMainStatus,ExecStart,ExecStartPre,ExecStartPost,StandardOutput,StandardError",
		"--no-pager",
	];
	const result = await spawnWithTimeout(command, {
		timeoutMs: SYSTEMD_COMMAND_TIMEOUT_MS,
		owner,
	});
	const state = parseDetachedAptServiceProbe(result, command);
	if (state.kind !== "absent" || state.loaded) {
		// A look done for the install like the command before it: not made once
		// the install has ended. (The second look after an uncertain
		// `systemd-run` is never refused: the launch fence holds the decision.)
		assertOwnerMayRead(owner, "the unit's fragment");
		const fragment = await readStoredStateFile(
			SOFTWARE_UPDATE_FRAGMENT_PATH,
			STORED_STATE_LIMITS.intent,
		);
		if (fragment === null)
			throw new DetachedAptServiceIdentityError("unit fragment absent");
		validateDetachedAptServiceFragment(fragment);
	}
	return state;
}

type DetachedAptServiceDepsOverride =
	| DetachedAptServiceDeps
	| ((real: DetachedAptServiceDeps) => DetachedAptServiceDeps);
let detachedAptServiceDepsForTest: DetachedAptServiceDepsOverride | null = null;

/**
 * Tests running real backend processes give them a unit that outlives each
 * one. A function gets the real deps to replace only part of them.
 */
export function setDetachedAptServiceDepsForTest(
	deps: DetachedAptServiceDepsOverride | null,
): void {
	detachedAptServiceDepsForTest = deps;
}

/**
 * `owner` is the install the unit is launched for (an image with its own apt
 * source): its look for a unit, its spool setup and its `systemd-run` are
 * then refused once that install has ended. Observing and cleaning up a
 * launched unit is not the install's any more and carries no owner.
 */
export function defaultDetachedAptServiceDeps(
	owner?: EffectOwner,
): DetachedAptServiceDeps {
	const override = detachedAptServiceDepsForTest;
	if (override !== null && typeof override !== "function") return override;
	const paths = softwareUpdateOutputPaths();
	const real: DetachedAptServiceDeps = {
		outputPaths: paths,
		prepareOutput: () => prepareSoftwareUpdateOutput(paths, 0, owner),
		start: async (command) => {
			await requireSuccessfulCommand([...command], owner);
		},
		inspect: () => inspectService(owner),
		cleanup: async (state) => {
			await requireSuccessfulCommand([
				"systemctl",
				state.cleanup,
				SOFTWARE_UPDATE_UNIT,
			]);
		},
		readOutput: readSoftwareUpdateOutput,
		sleep: Bun.sleep,
	};
	return override === null ? real : override(real);
}
