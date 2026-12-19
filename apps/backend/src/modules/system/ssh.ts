/*
    CeraUI - web UI for the CeraLive project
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

/* SSH control */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SpawnTimeoutError } from "../../helpers/bounded-spawn.ts";
import { randomBase64 } from "../../helpers/crypto.ts";
import { execFileP } from "../../helpers/exec.ts";
import { logger } from "../../helpers/logger.ts";
import { runWithStdin } from "../../helpers/run.ts";
import { readRuntimeConfigAuthority } from "../../helpers/runtime-config-authority.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	saveSshPersistenceChoice,
} from "../config.ts";
import { setup } from "../setup.ts";
import type { MessageSocket } from "../ui/message-socket.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
	notificationSend,
} from "../ui/notifications.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";
import { describeCliError } from "./cli-parse.ts";
import {
	DisruptiveActionRefusal,
	resetDisruptiveActionReservationForTest,
} from "./disruptive-action-reservation.ts";
import { withServiceReservation } from "./disruptive-service-reservation.ts";
import {
	armSshBootAdoptionFence,
	canAdoptSshBootState,
	clearSshBootAdoptionFence,
} from "./ssh-persistence-adoption.ts";
import { sshSystemctlProbes } from "./ssh-status-probes.ts";
import { parseOsStageSystemdProperties } from "./update-orchestrator/os-stage-systemd.ts";

type SshStatus = {
	user: string;
	active: boolean;
	// Boot persistence — `systemctl is-enabled ssh`. A SEPARATE axis from
	// `active`, and EXPLICIT on every status object rather than
	// omitted-when-false: the consumer status merge preserves an omitted
	// optional field, so a present-only-when-true flag could be raised and
	// never lowered (the `policy_route_missing` latch).
	enabled: boolean;
	// Omitted when the shadow hash is unreadable (password state unknowable).
	user_pass?: boolean;
};

/**
 * Identifier guard for `ssh_user`. Letters, digits and `_ . -` only, and the
 * value may not begin with `-` (which `passwd`/`systemctl` could otherwise
 * mis-parse as a flag — argument injection). Mirrors helpers/run.ts#ID_RE.
 */
const ID_RE = /^[A-Za-z0-9_.-]+$/;
const DEFAULT_SSH_USER = "ceralive";

let sshStatus: SshStatus | null = null;
let sshPasswordHash: string | undefined;

export function setSshPasswordHash(hash: string | undefined) {
	sshPasswordHash = hash;
}

export function getSshPasswordHash() {
	return sshPasswordHash;
}

function resolveSshUser(): string {
	const sshUser = setup.ssh_user ?? DEFAULT_SSH_USER;
	if (!ID_RE.test(sshUser) || sshUser.startsWith("-")) {
		throw new Error("invalid ssh_user");
	}
	return sshUser;
}

/** The device's local account list, one account per line. */
type SshAccountListReader = () => string;

const readEtcPasswd: SshAccountListReader = () =>
	readFileSync("/etc/passwd", "utf8");

let readSshAccountList: SshAccountListReader = readEtcPasswd;

/** Test seam: the account list that every password step reads from now on. */
export function setSshAccountListReader(reader: SshAccountListReader): void {
	readSshAccountList = reader;
}

export function resetSshAccountListReader(): void {
	readSshAccountList = readEtcPasswd;
}

/**
 * What the local account list says about `user`:
 *   ordinary    listed, and every line for it has a user id other than 0
 *   user-id-0   a line for it has the user id 0, or an id that is no plain
 *               number, which says nothing and so counts the same
 *   not-listed  no line for it
 */
export function classifySshAccount(
	document: string,
	user: string,
): "ordinary" | "user-id-0" | "not-listed" {
	let listed = false;
	for (const line of document.split("\n")) {
		const [name, , uid] = line.split(":");
		if (name !== user) continue;
		listed = true;
		if (uid === undefined || !/^[0-9]+$/.test(uid) || Number(uid) === 0)
			return "user-id-0";
	}
	return listed ? "ordinary" : "not-listed";
}

/**
 * Throws unless `sshUser` is an account whose password this module may set.
 * `root` is never one, under that name or as another account with the user id
 * 0: it has no password login, and settings that name such an account must not
 * give it one. Only an account that the local list holds with another id
 * passes. A list that cannot be read and an account it does not hold refuse,
 * since the id is then unknown.
 */
function assertSshPasswordAccount(sshUser: string): void {
	if (sshUser === "root") {
		throw new Error("ssh_user is root, whose password is never set");
	}
	let accounts: string;
	try {
		accounts = readSshAccountList();
	} catch {
		throw new Error(
			"the account list could not be read, so no password is set for ssh_user",
		);
	}
	const kind = classifySshAccount(accounts, sshUser);
	if (kind === "user-id-0") {
		throw new Error(
			"ssh_user has the user id 0, and the password of such an account is never set",
		);
	}
	if (kind === "not-listed") {
		throw new Error(
			"ssh_user is not in the account list, so no password is set for it",
		);
	}
}

/** The account whose password this module may set; see the check above. */
function resolveSshPasswordUser(): string {
	const sshUser = resolveSshUser();
	assertSshPasswordAccount(sshUser);
	return sshUser;
}

/** The exit status of a command that failed, when the error carries one. */
function exitStatusOf(err: unknown): number | "unknown" {
	const code = (err as { code?: unknown } | null)?.code;
	return typeof code === "number" ? code : "unknown";
}

// Counts every `passwd` run, also one that failed: it can have changed the
// account all the same. A status refresh compares it to see whether the entry
// it read is from before the last change.
let sshAccountChanges = 0;

/**
 * The one way a password reaches `passwd`. The account is looked at again at
 * this moment, not only when a step began: a step can wait in the queue, and
 * the start step tries again minutes later.
 *
 * A `passwd` that fails is reported with its exit status alone. Every caller
 * logs the error, and what `passwd` wrote does not belong in a log.
 */
async function setAccountPassword(
	ssh_user: string,
	password: string,
	applyPassword: (user: string, password: string) => Promise<void>,
): Promise<void> {
	assertSshPasswordAccount(ssh_user);
	try {
		await applyPassword(ssh_user, password);
	} catch (err) {
		const code = exitStatusOf(err);
		throw Object.assign(new Error(`passwd failed with exit status ${code}`), {
			code,
		});
	} finally {
		sshAccountChanges++;
	}
}

// A `passwd` for the saved password failed and nothing has put it onto the
// account since. The status then says so even when the account's entry cannot
// be read for a comparison.
let sshPasswordNotOnAccount = false;

// The start step set the saved password again and knows its entry, but the
// save that stores the entry failed.
let sshEntrySaveOwed = false;

// A reset can leave both the account and the saved settings unsettled.
// A later account match alone cannot clear the file part of its notice.
let sshResetFileWarning: string | undefined;

/** Test seam: forget what earlier password steps in this process left. */
export function resetSshPasswordStateForTest(): void {
	sshPasswordNotOnAccount = false;
	sshEntrySaveOwed = false;
	sshResetFileWarning = undefined;
	resetSshAccountListReader();
}

/** Escape an ID_RE-validated value for safe literal use inside a RegExp. */
function escapeForRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
}

/**
 * Parse the crypt hash field for `user` out of a /etc/shadow document, in JS.
 * Returns the second colon-separated field (the password hash) or undefined
 * when there is no matching entry.
 */
function parseShadowHash(shadow: string, user: string): string | undefined {
	const re = new RegExp(`^${escapeForRegExp(user)}:([^:]*):`, "m");
	const match = shadow.match(re);
	return match ? match[1] : undefined;
}

/**
 * Injectable probe surface for {@link getSshStatus}. Defaults talk to the real
 * OS (argv-only systemctl, JS /etc/shadow read, real broadcast). Tests inject
 * deterministic stand-ins and a spy broadcast.
 */
export type SshStatusDeps = {
	/** `systemctl is-active ssh` — argv-only, may reject on non-zero exit. */
	systemctlIsActive: () => Promise<{ stdout: string; stderr: string }>;
	/** `systemctl is-enabled ssh` — argv-only, may reject on non-zero exit. */
	systemctlIsEnabled: () => Promise<{ stdout: string; stderr: string }>;
	/** Read the raw /etc/shadow document (JS, no `grep` subprocess). */
	readShadow: () => string | Promise<string>;
	/** Emit the completed SSH status to clients. */
	broadcast: (status: SshStatus) => void;
};

const defaultSshStatusDeps: SshStatusDeps = {
	// Read at call time so the unit-test preload can replace the systemd queries.
	systemctlIsActive: () => sshSystemctlProbes().systemctlIsActive(),
	systemctlIsEnabled: () => sshSystemctlProbes().systemctlIsEnabled(),
	readShadow: () => Bun.file("/etc/shadow").text(),
	broadcast: (status) => broadcastMsg("status", { ssh: status }),
};

/** True only when `systemctl is-active ssh` printed exactly `active`. */
export function parseSystemctlIsActive(stdout: string): boolean {
	return stdout.trim() === "active";
}

/**
 * True only when `systemctl is-enabled ssh` printed exactly `enabled`.
 *
 * Every other word systemd can print here answers "no" to the only question
 * this field asks — will the unit come back after a reboot. `enabled-runtime`
 * is the sharpest case: its symlink lives in `/run` and is wiped on reboot, so
 * treating it as enabled would restate the very bug this field exists to
 * surface. `static` / `indirect` / `generated` / `masked` / `linked` likewise
 * mean "not enabled by an [Install] symlink".
 */
export function parseSystemctlIsEnabled(stdout: string): boolean {
	return stdout.trim() === "enabled";
}

/** Resolve whether the ssh service is active, swallowing the non-zero exit. */
async function probeSshActive(
	systemctlIsActive: SshStatusDeps["systemctlIsActive"],
): Promise<boolean> {
	try {
		const { stdout } = await systemctlIsActive();
		return parseSystemctlIsActive(stdout);
	} catch (err) {
		// `is-active` exits non-zero for inactive/failed/unknown; the unit is
		// simply not active. Treat ANY failure as not-active (never "missing").
		const stdout = (err as { stdout?: string } | null)?.stdout ?? "";
		return parseSystemctlIsActive(stdout);
	}
}

/** Keep the unit-state word on non-zero exits; reject an unreadable probe. */
async function readSshEnabledState(
	systemctlIsEnabled: SshStatusDeps["systemctlIsEnabled"],
): Promise<string> {
	try {
		const state = (await systemctlIsEnabled()).stdout.trim();
		if (state === "") throw new Error("Empty SSH boot persistence status");
		return state;
	} catch (err) {
		// A timed-out command only supplies partial stdout, not an exit verdict.
		if (err instanceof SpawnTimeoutError) throw err;
		// Disabled/masked units exit non-zero but still supply an authoritative word.
		if (
			err instanceof Error &&
			"stdout" in err &&
			typeof err.stdout === "string" &&
			err.stdout.trim() !== ""
		)
			return err.stdout.trim();
		throw err;
	}
}

/** Resolve boot-enabled status; an unreadable probe remains false on the wire. */
async function probeSshEnabled(
	systemctlIsEnabled: SshStatusDeps["systemctlIsEnabled"],
): Promise<boolean> {
	try {
		return parseSystemctlIsEnabled(
			await readSshEnabledState(systemctlIsEnabled),
		);
	} catch {
		return false;
	}
}

/** Read + parse the user's crypt hash from /etc/shadow, in JS. */
async function probeSshUserHash(
	readShadow: SshStatusDeps["readShadow"],
	user: string,
): Promise<string | undefined> {
	let shadow: string;
	try {
		shadow = await readShadow();
	} catch (err) {
		logger.error(`Error reading /etc/shadow for ${user}: ${err}`);
		return undefined;
	}
	const hash = parseShadowHash(shadow, user);
	if (hash === undefined) {
		logger.error(`No /etc/shadow entry found for ${user}`);
	}
	return hash;
}

/**
 * Probe the SSH service + user password state and broadcast the result.
 *
 * The probes run concurrently via `Promise.all`; the status object is built
 * once all have settled, with the account's entry read again when a password
 * change ran meanwhile, and is broadcast EXACTLY ONCE (only when the complete
 * status actually changed). No shared-mutable-object callback race, and the
 * systemctl-error path yields `active: false` rather than dropping the update.
 *
 * Returns the current cached status (same wire shape as before) for callers
 * that want an immediate value.
 */
let sshStatusDepsForTest: Partial<SshStatusDeps> = {};

/** Real-process tests keep status hydration off the host's systemctl and /etc/shadow. */
export function setSshStatusDepsForTest(deps: Partial<SshStatusDeps>): void {
	sshStatusDepsForTest = deps;
}

export function getSshStatus(
	deps: Partial<SshStatusDeps> = {},
): Promise<SshStatus | undefined> {
	return refreshSshStatus(deps);
}

async function refreshSshStatus(
	deps: Partial<SshStatusDeps>,
	observedEnabled?: boolean,
): Promise<SshStatus | undefined> {
	const { systemctlIsActive, systemctlIsEnabled, readShadow, broadcast } = {
		...defaultSshStatusDeps,
		...sshStatusDepsForTest,
		...deps,
	};

	const ssh_user = resolveSshUser();

	let accountChanges = sshAccountChanges;
	const [active, enabled, firstHash] = await Promise.all([
		probeSshActive(systemctlIsActive),
		observedEnabled ?? probeSshEnabled(systemctlIsEnabled),
		probeSshUserHash(readShadow, ssh_user),
	]);
	// The probes can outlast a password change. The entry read before it must
	// not be compared with the entry saved after it, so it is read again. Each
	// further turn needs another whole `passwd` run during one read.
	let hash = firstHash;
	while (accountChanges !== sshAccountChanges) {
		accountChanges = sshAccountChanges;
		hash = await probeSshUserHash(readShadow, ssh_user);
	}

	const status: SshStatus = {
		user: ssh_user,
		active,
		enabled,
		// A readable entry decides. Without one, only a known failure is reported.
		...(hash !== undefined
			? { user_pass: hash !== sshPasswordHash }
			: sshPasswordNotOnAccount
				? { user_pass: true }
				: {}),
	};

	// Broadcast exactly once, and only when the complete status changed.
	if (
		!sshStatus ||
		status.user !== sshStatus.user ||
		status.active !== sshStatus.active ||
		status.enabled !== sshStatus.enabled ||
		status.user_pass !== sshStatus.user_pass
	) {
		sshStatus = status;
		broadcast(status);
	}

	return sshStatus ?? undefined;
}

/**
 * Synchronous accessor for the last-known SSH status. The status-message
 * builders embed this in their response immediately and trigger a background
 * `getSshStatus()` refresh (which broadcasts only if something changed) —
 * preserving the original "return cache now, re-probe in the background"
 * behaviour without making the whole status pipeline async.
 */
export function getCachedSshStatus(): SshStatus | undefined {
	return sshStatus ?? undefined;
}

// systemctl ssh control seam (T8): default toggles the real ssh unit; tests spy
// it to assert it fired (prod) or never fired (dev mock).
type SshServiceRunner = (action: "start" | "stop") => Promise<void>;

const defaultSshServiceRunner: SshServiceRunner = async (action) => {
	await execFileP("systemctl", [action, "ssh"]);
};

let sshServiceRunner: SshServiceRunner = defaultSshServiceRunner;

export function setSshServiceRunner(runner: SshServiceRunner): void {
	sshServiceRunner = runner;
}

export function resetSshServiceRunner(): void {
	resetDisruptiveActionReservationForTest();
	sshServiceRunner = defaultSshServiceRunner;
}

// systemctl ssh BOOT-PERSISTENCE seam. A SIBLING of sshServiceRunner, never an
// overload of it: `enable`/`disable` are different verbs from `start`/`stop`,
// and keeping the seams apart is what lets a test assert that a persistence
// change provably never touched the running service.
//
// `--now` is deliberately ABSENT and must stay absent — it would fuse the two
// axes back together and make "arm this for boot" silently start sshd (or
// "un-arm it" silently kill the operator's live session).
type SshPersistenceRunner = (action: "enable" | "disable") => Promise<void>;

const defaultSshPersistenceRunner: SshPersistenceRunner = async (action) => {
	await execFileP("systemctl", [action, "ssh"]);
};

let sshPersistenceRunner: SshPersistenceRunner = defaultSshPersistenceRunner;

export function setSshPersistenceRunner(runner: SshPersistenceRunner): void {
	sshPersistenceRunner = runner;
}

export function resetSshPersistenceRunner(): void {
	resetDisruptiveActionReservationForTest();
	sshPersistenceRunner = defaultSshPersistenceRunner;
}

// Dev-mock SSH active/enabled flags, flipped by startStopSsh and
// setSshPersistent under shouldUseMocks() without spawning systemctl.
// resetMockSshState() clears them for test isolation.
let mockSshActive = false;
let mockSshEnabled = false;

export function resetMockSshState(): void {
	mockSshActive = false;
	mockSshEnabled = false;
	sshStatus = null;
}

/** Cache + broadcast the dev-mock SSH status without spawning systemctl. */
function broadcastMockSshStatus(ssh_user: string): void {
	const status: SshStatus = {
		user: ssh_user,
		active: mockSshActive,
		enabled: mockSshEnabled,
		// The mock has no account whose password could differ from the saved one.
		user_pass: false,
	};
	sshStatus = status;
	broadcastMsg("status", { ssh: status });
}

/**
 * True only when this boot's SSH hardening is known to have succeeded.
 *
 * ssh.service requires that oneshot, which stays active once it has succeeded.
 * In any other state a start runs it first, and it writes sshd's config, the
 * host keys and account files.
 */
async function sshHardeningDone(): Promise<boolean> {
	try {
		const { stdout } = await sshSystemctlProbes().systemctlShowHardening();
		const unit = parseOsStageSystemdProperties(stdout);
		return (
			unit?.get("ActiveState") === "active" && unit.get("SubState") === "exited"
		);
	} catch {
		return false;
	}
}

export async function startStopSsh(
	conn: MessageSocket,
	cmd: "start_ssh" | "stop_ssh",
	statusDeps: Partial<SshStatusDeps> = {},
	options: { readonly confirmUnknown?: boolean } = {},
) {
	const ssh_user = resolveSshUser();

	const action = cmd === "start_ssh" ? "start" : "stop";
	// Only a start carries the operator's confirmation of an unknown answer.
	const confirmUnknown = action === "start" && options.confirmUnknown === true;

	// Dev/mock seam: flip the SSH active state and broadcast it without spawning
	// systemctl (or resetting a real password), so the toggle works on a dev box.
	if (shouldUseMocks()) {
		mockSshActive = action === "start";
		broadcastMockSshStatus(ssh_user);
		return true;
	}

	const { getDisruptiveActionDecision } = await import(
		"./disruptive-action-runtime.ts"
	);
	const needsPassword =
		action === "start" && getConfig().ssh_pass === undefined;
	// Only an action that leaves the files a slot mirror copies alone may run
	// beside one. Setting the first password writes /etc/shadow, and a start
	// without confirmed hardening runs the hardening again.
	const besideSlotMirror =
		action === "stop" || (!needsPassword && (await sshHardeningDone()));
	const owner = Symbol("ssh-service");

	try {
		const submitted = await withServiceReservation(
			async () => {
				if (needsPassword) {
					// Held from here to the end of the start, so no mirror begins in
					// between. A stream still can, so ask again before the start.
					if ((await resetSshPassword(conn)) === undefined) return false;
					const decision = getDisruptiveActionDecision({
						heldBy: owner,
						confirmUnknown,
					});
					if (!decision.allowed)
						throw new DisruptiveActionRefusal(decision.reason);
				}
				await sshServiceRunner(action);
				return true;
			},
			{
				unit: "ssh.service",
				owner,
				decision: () =>
					getDisruptiveActionDecision({
						...(besideSlotMirror ? { scope: "ssh-service" } : {}),
						confirmUnknown,
					}),
				// The refusal above precedes the start, so nothing is left running.
				positiveFailure: (err) => err instanceof DisruptiveActionRefusal,
			},
		);
		if (!submitted) return false;
	} catch (err) {
		if (err instanceof DisruptiveActionRefusal) throw err;
		logger.error(
			`Error running systemctl ${action} ssh: ${describeCliError(err)}`,
		);
		return false;
	}
	const status = await getSshStatus(statusDeps);
	return action === "start"
		? status?.active === true
		: status?.active === false;
}

let sshPersistenceTail: Promise<unknown> = Promise.resolve();

function queueSshPersistence<T>(operation: () => Promise<T>): Promise<T> {
	// Both writers share request order, even after a preceding request rejected.
	const result = sshPersistenceTail.then(operation, operation);
	sshPersistenceTail = result;
	return result;
}

/**
 * Arm (or un-arm) the ssh unit for boot — `systemctl enable|disable ssh`.
 *
 * The SECOND, independent axis beside {@link startStopSsh}. It writes (or
 * removes) the `[Install]` symlink and NOTHING else: no `--now`, so the running
 * service is untouched in both directions. An operator can therefore run SSH
 * for one session without committing it to boot, or arm it for boot without
 * starting it now.
 *
 * WHY it exists: the device shipped with `start`/`stop` only, so an operator who
 * enabled SSH from the UI lost it on the next reboot with nothing on screen
 * saying so — measured on the bench board as `is-active: active` beside
 * `is-enabled: disabled`, which cost a multi-hour board-access outage.
 *
 * Succeeds only after unit confirmation and a /data config save. Once the
 * command is attempted, set or restore the unit before publishing its status.
 */
export function setSshPersistent(
	enabled: boolean,
	statusDeps: Partial<SshStatusDeps> = {},
): Promise<boolean> {
	return queueSshPersistence(async () => {
		const ssh_user = resolveSshUser();
		const action = enabled ? "enable" : "disable";

		// Dev/mock seam: flip the mock boot-persistence flag and broadcast it without
		// spawning systemctl, so the toggle works on a dev box (mirrors startStopSsh).
		if (shouldUseMocks()) {
			mockSshEnabled = enabled;
			broadcastMockSshStatus(ssh_user);
			return true;
		}

		const { getDisruptiveActionDecision } = await import(
			"./disruptive-action-runtime.ts"
		);
		const readEnabledState = () =>
			readSshEnabledState(
				statusDeps.systemctlIsEnabled ??
					sshStatusDepsForTest.systemctlIsEnabled ??
					defaultSshStatusDeps.systemctlIsEnabled,
			);
		const result = await withServiceReservation(
			async () => {
				let previous: string;
				try {
					previous = await readEnabledState();
				} catch (err) {
					logger.error("Could not read SSH boot persistence", { err });
					return { saved: false };
				}
				// The inverse command can only restore a persistent enable/disable.
				if (previous !== "enabled" && previous !== "disabled")
					return { saved: false, observedEnabled: false };

				let ownedFence: string | undefined;
				try {
					getConfig();
					ownedFence = armSshBootAdoptionFence();
				} catch (err) {
					logger.error("Could not protect SSH boot preference", {
						err,
					});
					return { saved: false, observedEnabled: previous === "enabled" };
				}

				// Before any change: an explicit choice must not stay exempt from
				// enforcement because the marker that exempts it outlived the save.
				if (!endSshBootAdoption()) {
					clearSshBootAdoptionFence(ownedFence);
					return { saved: false, observedEnabled: previous === "enabled" };
				}

				const requested = enabled ? "enabled" : "disabled";
				let confirmed: string | undefined;
				let commandsSettled = false;
				try {
					await sshPersistenceRunner(action);
					commandsSettled = true;
					confirmed = await readEnabledState();
					if (confirmed === requested) {
						saveSshPersistenceChoice(enabled);
						clearSshBootAdoptionFence(ownedFence);
						return { saved: true, observedEnabled: enabled };
					}
				} catch (err) {
					logger.error("Could not apply and save SSH boot persistence", {
						action,
						err,
					});
				}

				// systemctl can fail after changing unit files, before it returns.
				if (confirmed !== previous) {
					try {
						await sshPersistenceRunner(
							previous === "enabled" ? "enable" : "disable",
						);
					} catch (err) {
						commandsSettled = false;
						logger.error("Could not roll back SSH boot persistence", {
							err,
						});
					}
				}
				try {
					const observed = await readEnabledState();
					if (commandsSettled && observed === previous)
						clearSshBootAdoptionFence(ownedFence);
					if (observed !== previous)
						logger.error("SSH boot persistence rollback unconfirmed", {
							previous,
							observed,
						});
					return {
						saved: false,
						observedEnabled: parseSystemctlIsEnabled(observed),
					};
				} catch (err) {
					logger.error("SSH boot persistence is unknown after failed change", {
						previous,
						err,
					});
					return { saved: false };
				}
			},
			{ unit: "ssh.service", decision: getDisruptiveActionDecision },
		);
		if (result.observedEnabled !== undefined) {
			try {
				await refreshSshStatus(statusDeps, result.observedEnabled);
			} catch (err) {
				logger.error("Could not refresh SSH status", { err });
			}
		}
		return result.saved;
	});
}

// Set by reconciliation; an explicit save ends this boot's adoption exemption.
let sshBootAdoptionMarker = "/run/ceralive/ssh-persistence-adopted";

/** False when the marker is still there: the caller must not save. */
function endSshBootAdoption(): boolean {
	try {
		unlinkSync(sshBootAdoptionMarker);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.error("Could not end SSH boot adoption for this boot", { err });
			return false;
		}
	}
	return true;
}

/**
 * Restore the /data-backed boot choice on this slot, after password sync.
 * Migration records on only for a persistent link, and learns nothing while
 * an unresolved boot-persistence change fences this slot. On the first
 * reconciliation this boot, an explicit off stops the service, including a
 * queued start. A choice adopted from the unit leaves the unit alone for the
 * rest of the boot, also after a backend restart, until an explicit save.
 * Boot must continue after any probe, command or save error.
 */
export function reconcileSshPersistence(
	passwordSynced: boolean,
	deps: Partial<Pick<SshStatusDeps, "systemctlIsEnabled">> & {
		bootMarkerPath?: string;
	} = {},
): Promise<void> {
	return queueSshPersistence(async () => {
		if (shouldUseMocks()) return;
		// systemd preserves this private runtime directory across backend restarts.
		const bootMarker =
			deps.bootMarkerPath ?? "/run/ceralive/ssh-persistence-reconciled";
		const firstRun = !existsSync(bootMarker);
		const adoptedThisBoot = join(
			dirname(bootMarker),
			"ssh-persistence-adopted",
		);
		sshBootAdoptionMarker = adoptedThisBoot;
		const config = getConfig();
		try {
			const isEnabled =
				deps.systemctlIsEnabled ?? defaultSshStatusDeps.systemctlIsEnabled;
			const choice = config.ssh_persistent;
			// A new boot clears /run, so the marker means this boot adopted the
			// choice, also when the backend stopped before marking the boot
			// reconciled: the unit and the running service stay as they are.
			const adopted = choice !== undefined && existsSync(adoptedThisBoot);
			try {
				if (adopted) return;
				const state = await readSshEnabledState(isEnabled);
				if (choice === false) {
					if (state === "enabled") {
						await sshPersistenceRunner("disable");
					}
					return;
				}
				if (choice === undefined) {
					if (!state) return;
					if (canAdoptSshBootState()) {
						// Marked first: a restart must not enforce a choice this boot adopted.
						writeFileSync(adoptedThisBoot, "", { mode: 0o600 });
						saveSshPersistenceChoice(parseSystemctlIsEnabled(state));
					} else {
						logger.warn("SSH boot preference not learned from this slot");
					}
					return;
				}
				if (
					state === "disabled" &&
					config.ssh_pass !== undefined &&
					passwordSynced
				) {
					await sshPersistenceRunner("enable");
					await sshServiceRunner("start");
				}
			} finally {
				if (firstRun) {
					// Stop replaces a waiting start job even if removing the link
					// failed. A failed stop leaves the marker absent for retry.
					if (choice === false && !adopted) await sshServiceRunner("stop");
					writeFileSync(bootMarker, "", { flag: "wx", mode: 0o600 });
				}
			}
		} catch (err) {
			logger.error("Failed to reconcile SSH boot persistence", { err });
		}
	});
}

// Every change to the account's password runs one after another: each reads
// what the one before it left on the account, in this process and in the file.
let sshPasswordTail: Promise<unknown> = Promise.resolve();

function queueSshPassword<T>(operation: () => Promise<T>): Promise<T> {
	const result = sshPasswordTail.then(operation, operation);
	sshPasswordTail = result;
	return result;
}

/**
 * Injectable surface for {@link mintAndApplySshPassword}. Defaults talk to the
 * real OS (stdin-only `passwd`, JS `/etc/shadow` read) and drive a real status
 * refresh; tests inject deterministic stand-ins so the credential-minting path
 * can be exercised without a real `passwd` spawn.
 */
export type SshPasswordProvisionDeps = {
	/** Read the raw /etc/shadow document (JS, no `grep` subprocess). */
	readShadow: () => string | Promise<string>;
	/** Apply `password` to `user`'s OS account via `passwd` (stdin only). */
	applyPassword: (user: string, password: string) => Promise<void>;
	/** Persist the mutated config (defaults to the real `saveConfig`). */
	persist: () => void;
	/** The password the settings file holds now; rejects when it cannot be read. */
	readSavedPassword: () => Promise<string | undefined>;
	/** Re-probe + broadcast the SSH status after the credential changed. */
	refreshStatus: () => Promise<void>;
};

const defaultSshPasswordProvisionDeps: SshPasswordProvisionDeps = {
	readShadow: () => Bun.file("/etc/shadow").text(),
	applyPassword: async (user, password) => {
		// `passwd` reads the new password twice from stdin. The secret is fed via
		// stdin ONLY — never on argv, never through a shell string.
		await runWithStdin("passwd", [user], `${password}\n${password}\n`);
	},
	persist: saveConfig,
	readSavedPassword: async () => {
		const saved = await readRuntimeConfigAuthority(getConfigFilePath());
		const password =
			typeof saved === "object" && saved !== null && "ssh_pass" in saved
				? saved.ssh_pass
				: undefined;
		return typeof password === "string" && password !== ""
			? password
			: undefined;
	},
	refreshStatus: async () => {
		await getSshStatus();
	},
};

const SSH_RESET_UNSETTLED_NOTIFICATION = "ssh_pass_reset_unsettled";
const SSH_SYNC_NOTIFICATION = "ssh_pass_sync";

function dropNotification(name: string): void {
	if (notificationExists(name)) notificationRemove(name);
}

async function refreshSshStatusQuietly(
	ssh_user: string,
	deps: Pick<SshPasswordProvisionDeps, "refreshStatus">,
): Promise<void> {
	try {
		await deps.refreshStatus();
	} catch (err) {
		logger.warn(`Failed to refresh the SSH status for ${ssh_user}: ${err}`);
	}
}

/**
 * A password change that failed and left the account, this process and the
 * settings file not all on one password: a save that could not be undone in
 * full, or a `passwd` that reported a failure and changed the account. The
 * message is the standing notice for the owner and names what is left.
 */
class SshPasswordUnsettledError extends Error {
	override readonly name = "SshPasswordUnsettledError";

	constructor(
		message: string,
		readonly fileWarning?: string,
	) {
		super(message);
	}
}

/**
 * Undo a password change whose save failed, so that "failed" is true: this
 * process goes back to the previous password, the account gets it back, and the
 * settings file is made to hold it. Throws {@link SshPasswordUnsettledError}
 * when the account or the file is left on another password.
 *
 * The account gets the previous password back only when `entryBefore`, its
 * entry read before the change, was the saved one. No password is set on an
 * account that was not shown to have had it.
 */
async function putBackSshPassword(
	ssh_user: string,
	previous: { password: string | undefined; hash: string | undefined },
	entryBefore: string | undefined,
	deps: SshPasswordProvisionDeps,
): Promise<void> {
	// Both in one step, before anything is awaited: a save by another writer
	// must never find one password beside the entry of another.
	getConfig().ssh_pass = previous.password;
	sshPasswordHash = previous.hash;

	// Without a previous password there is nothing to put back. The account
	// keeps a password that nobody was shown until the next start makes one.
	let accountRestored = true;
	const hadPrevious =
		entryBefore !== undefined && entryBefore === previous.hash;
	if (previous.password && !hadPrevious) {
		// Another entry than the saved one, no saved one, or not readable.
		accountRestored = false;
		sshPasswordNotOnAccount = true;
		logger.error(
			`The previous SSH password was not put back for ${ssh_user}: the account was not shown to have it before`,
		);
	} else if (previous.password) {
		try {
			await setAccountPassword(ssh_user, previous.password, deps.applyPassword);
			sshPasswordNotOnAccount = false;
			// `passwd` salts anew: the entry is not the one from before. The one
			// from before still belongs to this password, so it stays when the new
			// one cannot be read.
			sshPasswordHash =
				(await probeSshUserHash(deps.readShadow, ssh_user)) ?? previous.hash;
		} catch (err) {
			accountRestored = false;
			sshPasswordNotOnAccount = true;
			logger.error(
				`Failed to put the previous SSH password back for ${ssh_user}: ${err}`,
			);
		}
	}

	// A write can fail after the new file is already in place, so the file is
	// read, and written again when it does not hold the previous password.
	let fileRestored = true;
	try {
		const saved = await deps.readSavedPassword();
		if (saved !== (previous.password || undefined)) deps.persist();
	} catch (err) {
		fileRestored = false;
		logger.error(
			`Failed to check the saved SSH password for ${ssh_user}: ${err}`,
		);
	}

	await refreshSshStatusQuietly(ssh_user, deps);

	const fileWarning = `Failed to reset the SSH password for ${ssh_user}, and the saved settings could not be checked. After the next restart the SSH settings may show a different password.`;
	if (!accountRestored && !fileRestored)
		throw new SshPasswordUnsettledError(
			`Failed to reset the SSH password for ${ssh_user}. The previous password could not be put back and the saved settings could not be checked. The password shown in the SSH settings does not log in until the next restart, and after it the SSH settings may show a different password.`,
			fileWarning,
		);
	if (!accountRestored)
		throw new SshPasswordUnsettledError(
			`Failed to reset the SSH password for ${ssh_user}, and the previous password could not be put back. The password shown in the SSH settings does not log in until the next restart.`,
		);
	if (!fileRestored)
		throw new SshPasswordUnsettledError(fileWarning, fileWarning);
}

/**
 * The single SSH-credential-minting path, shared verbatim by the operator
 * "Reset" RPC ({@link resetSshPassword}) and boot-time provisioning
 * ({@link ensureSshPasswordProvisioned}): generate a random password, apply it
 * stdin-only, persist it, re-probe the hash, broadcast config + status.
 *
 * It returns only when the account, this process and the settings file hold the
 * new password. Any failure throws, and then all three hold the previous one
 * again, unless the error is a {@link SshPasswordUnsettledError}. Callers pick
 * how to surface it (operator notification vs boot broadcast).
 */
async function mintAndApplySshPassword(
	ssh_user: string,
	deps: SshPasswordProvisionDeps = defaultSshPasswordProvisionDeps,
): Promise<string> {
	// Read before the account changes: unavailable settings throw here, while
	// the account, this process and the file still hold one password.
	const config = getConfig();
	const previous = { password: config.ssh_pass, hash: sshPasswordHash };
	const password = randomBase64(24).replace(/[+/=]/g, "").substring(0, 20);

	// The account's entry before `passwd` runs, to tell afterwards whether a
	// `passwd` that reported a failure changed the account all the same, and
	// whether the account had the saved password, should it have to go back.
	const entryBefore = await probeSshUserHash(deps.readShadow, ssh_user);

	try {
		await setAccountPassword(ssh_user, password, deps.applyPassword);
	} catch (err) {
		const entryAfter = await probeSshUserHash(deps.readShadow, ssh_user);
		if (previous.password !== undefined && entryAfter !== undefined)
			sshPasswordNotOnAccount = entryAfter !== previous.hash;
		await refreshSshStatusQuietly(ssh_user, deps);
		if (
			entryBefore !== undefined &&
			entryAfter !== undefined &&
			entryAfter !== entryBefore
		) {
			// `passwd` is not taken at its word: the account has another entry
			// than before. Which password that is cannot be known here, and
			// nothing is put onto the account to make up for it. The state is
			// said, and a Reset is the way out.
			logger.error(
				`passwd reported a failure for ${ssh_user} with exit status ${exitStatusOf(err)}, but the account's entry changed`,
			);
			throw new SshPasswordUnsettledError(
				`Failed to reset the SSH password for ${ssh_user}, but the account changed all the same. Which password it has now is not known, and the one shown in the SSH settings may not log in. Reset it again.`,
			);
		}
		// Unchanged, or not to be told: the status says what can be read.
		throw err;
	}

	// The entry is read while this process still holds the previous pair. A
	// save by another writer during the read then stores that pair, never the
	// new password beside the previous entry.
	const hash = await probeSshUserHash(deps.readShadow, ssh_user);
	if (hash === undefined) {
		// Without its entry the password cannot be saved in a form that the next
		// start can put back onto the account.
		await putBackSshPassword(ssh_user, previous, entryBefore, deps);
		throw new Error("the account's new entry could not be read");
	}

	config.ssh_pass = password;
	sshPasswordHash = hash;
	try {
		deps.persist();
	} catch (err) {
		logger.error(`Failed to save the new SSH password for ${ssh_user}: ${err}`);
		await putBackSshPassword(ssh_user, previous, entryBefore, deps);
		throw err;
	}
	sshPasswordNotOnAccount = false;
	sshEntrySaveOwed = false;

	// In use and saved from here on: a failed broadcast or status refresh must
	// not report the change as failed.
	try {
		broadcastConfig(config);
		await deps.refreshStatus();
	} catch (err) {
		logger.warn(`Failed to refresh the SSH status for ${ssh_user}: ${err}`);
	}
	return password;
}

export async function resetSshPassword(
	conn: MessageSocket,
	deps: Partial<SshPasswordProvisionDeps> = {},
): Promise<string | undefined> {
	const ssh_user = resolveSshUser();

	try {
		// Refused before anything is queued, with the 10 s notice below.
		resolveSshPasswordUser();
		const password = await queueSshPassword(() =>
			mintAndApplySshPassword(ssh_user, {
				...defaultSshPasswordProvisionDeps,
				...deps,
			}),
		);
		// The account holds a saved password again: neither standing error is
		// true any more.
		sshResetFileWarning = undefined;
		dropNotification(SSH_RESET_UNSETTLED_NOTIFICATION);
		dropNotification(SSH_SYNC_NOTIFICATION);
		return password;
	} catch (err) {
		logger.error(`Failed to reset the SSH password for ${ssh_user}: ${err}`);
		if (err instanceof SshPasswordUnsettledError) {
			// Standing, and for every client: what is left does not pass in 10 s.
			sshResetFileWarning = err.fileWarning;
			notificationBroadcast(
				SSH_RESET_UNSETTLED_NOTIFICATION,
				"error",
				err.message,
				0,
				true,
			);
		} else {
			notificationSend(
				conn,
				"ssh_pass_reset",
				"error",
				`Failed to reset the SSH password for ${ssh_user}`,
				10,
			);
		}
		return undefined;
	}
}

/**
 * Boot-time provisioning of an initial SSH password when the device has never
 * had one. Boot persistence is NOT image-baked — it is whatever
 * {@link setSshPersistent} last wrote, and a shipped board was measured
 * `is-enabled: disabled` while sshd was actively running. Meanwhile CeraUI only
 * ever minted a password on an explicit operator "Start SSH" / "Reset" click, so
 * a fresh device could reach `sshd` with `ssh_pass` permanently `undefined`
 * until a manual reset. When NO `ssh_pass` is persisted this mints one through
 * the SAME {@link mintAndApplySshPassword} path the reset uses.
 *
 * Called UNCONDITIONALLY at boot (independent of the `ssh.service` active/enabled
 * state) so even a production device shipping with SSH disabled-by-default has a
 * ready credential the instant SSH is enabled from the UI. Contract: never throws
 * (BOOT FAIL-SOFT); a clean no-op under `shouldUseMocks()` or when a password is
 * ALREADY persisted — it NEVER regenerates an existing credential (that is
 * {@link ensureSshPasswordSynced}'s restore-only job). The secret is minted,
 * persisted, and broadcast through the existing RPC/config path only, never logged.
 */
export async function ensureSshPasswordProvisioned(
	deps: Partial<SshPasswordProvisionDeps> = {},
): Promise<void> {
	if (shouldUseMocks()) return;

	let ssh_user: string;
	try {
		ssh_user = resolveSshPasswordUser();
	} catch (err) {
		logger.error(`Skipping SSH password provisioning: ${err}`);
		return;
	}

	if (getConfig().ssh_pass !== undefined) return;

	try {
		const made = await queueSshPassword(async () => {
			// Looked at again in its turn: a Reset that ran first made one.
			if (getConfig().ssh_pass !== undefined) return false;
			await mintAndApplySshPassword(ssh_user, {
				...defaultSshPasswordProvisionDeps,
				...deps,
			});
			return true;
		});
		if (made) logger.info(`Generated an initial SSH password for ${ssh_user}`);
	} catch (err) {
		logger.error(
			`Failed to provision an initial SSH password for ${ssh_user}: ${err}`,
		);
		notificationBroadcast(
			"ssh_pass_provision",
			"error",
			`Failed to generate the initial SSH password for ${ssh_user}`,
			0,
			true,
		);
	}
}

/**
 * Injectable surface for {@link ensureSshPasswordSynced}. Mirrors the
 * {@link SshStatusDeps} DI pattern so tests drive the sync without a real
 * `/etc/shadow` read or a real `passwd` spawn. `readShadow` is fed to the shared
 * {@link probeSshUserHash}; `applyPassword` runs the same stdin-only `passwd`
 * path {@link resetSshPassword} uses.
 */
export type SshPasswordSyncDeps = {
	/** Read the raw /etc/shadow document (JS, no `grep` subprocess). */
	readShadow: () => string | Promise<string>;
	/** Apply `password` to `user`'s OS account via `passwd` (stdin only). */
	applyPassword: (user: string, password: string) => Promise<void>;
	/** Save the settings after a re-apply (defaults to the real `saveConfig`). */
	persist: () => void;
	/** The pause before each further try after `passwd` failed, in order. */
	retryDelaysMs: readonly number[];
	/** Wait between tries. */
	sleep: (ms: number) => Promise<void>;
	/** After a later try worked: what the start sequence did not do yet. */
	afterLateSync: () => Promise<void>;
};

/**
 * What the start sequence could not do while the password was not on the
 * account: the boot choice was applied with "password not ready", and the
 * status still says that the account has another password.
 */
export async function applyLateSshPasswordSync(
	deps: Parameters<typeof reconcileSshPersistence>[1] = {},
	statusDeps: Partial<SshStatusDeps> = {},
): Promise<void> {
	await reconcileSshPersistence(true, deps);
	await getSshStatus(statusDeps);
}

const defaultSshPasswordSyncDeps: SshPasswordSyncDeps = {
	readShadow: () => Bun.file("/etc/shadow").text(),
	applyPassword: async (user, password) => {
		// `passwd` reads the new password twice from stdin. The secret is fed via
		// stdin ONLY — never on argv (parity with resetSshPassword).
		await runWithStdin("passwd", [user], `${password}\n${password}\n`);
	},
	persist: saveConfig,
	// A full or read-only root file system is the usual cause and can pass.
	retryDelaysMs: [5_000, 15_000, 45_000],
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	afterLateSync: applyLateSshPasswordSync,
};

/**
 * One try to put the persisted password onto the account.
 *   ready       the account has it and the settings hold its entry
 *   unsaved     the account has it, its entry is known here, the save failed
 *   applied     `passwd` set it, the entry could not be read back
 *   failed      `passwd` refused or could not run
 *   unreadable  /etc/shadow cannot be read, so nothing is known
 *   none        no password is persisted
 */
type SshPasswordSyncOutcome =
	| "ready"
	| "unsaved"
	| "applied"
	| "failed"
	| "unreadable"
	| "none";

/**
 * Save the settings so that the saved entry is the one this OS wrote for the
 * saved password. An image's first-boot SSH unit may put the saved entry back
 * onto the account before sshd starts, and settings from before the entry was
 * saved, or with one in an older form, would otherwise never get a usable one.
 * The password is unchanged, so a failed save loses nothing now; it is owed
 * and tried again.
 */
function saveSyncedSshEntry(
	ssh_user: string,
	persist: SshPasswordSyncDeps["persist"],
): "ready" | "unsaved" {
	try {
		persist();
	} catch (err) {
		sshEntrySaveOwed = true;
		logger.error(
			`Failed to save the settings after re-applying the SSH password for ${ssh_user}: ${err}`,
		);
		return "unsaved";
	}
	sshEntrySaveOwed = false;
	sshResetFileWarning = undefined;
	return "ready";
}

async function syncSshPasswordOnce(
	ssh_user: string,
	{
		readShadow,
		applyPassword,
		persist,
	}: Pick<SshPasswordSyncDeps, "readShadow" | "applyPassword" | "persist">,
): Promise<SshPasswordSyncOutcome> {
	// Nothing persisted yet → nothing to sync. Leaves the existing "generate on
	// first startStopSsh when ssh_pass is undefined" contract untouched.
	const password = getConfig().ssh_pass;
	if (password === undefined) return "none";

	// The live OS hash vs the cached hash loadConfig() set from the persisted
	// ssh_pass_hash. Equal → this slot already matches (the common same-slot
	// boot); a fast, harmless no-op unless an earlier save is still owed.
	const liveHash = await probeSshUserHash(readShadow, ssh_user);
	if (liveHash === undefined) return "unreadable";
	if (liveHash === sshPasswordHash) {
		sshPasswordNotOnAccount = false;
		return sshEntrySaveOwed ? saveSyncedSshEntry(ssh_user, persist) : "ready";
	}

	try {
		// Mismatch (a fresh OTA slot still carrying the build-time password):
		// re-apply the EXISTING persisted password so the operator's credential
		// stays stable across the update. A RESTORE, not a reset: no new random
		// password.
		await setAccountPassword(ssh_user, password, applyPassword);
	} catch (err) {
		sshPasswordNotOnAccount = true;
		logger.error(`Failed to sync the SSH password for ${ssh_user}: ${err}`);
		return "failed";
	}
	sshPasswordNotOnAccount = false;
	logger.info(`Re-applied the persisted SSH password for ${ssh_user}`);

	// Read back the entry this OS wrote: the crypt salt on this slot differs from
	// the persisted one's. The cached entry changes only together with a readable
	// new one, so a save by another writer never stores a pair with a gap.
	const hash = await probeSshUserHash(readShadow, ssh_user);
	if (hash === undefined) return "applied";
	sshPasswordHash = hash;
	return saveSyncedSshEntry(ssh_user, persist);
}

let sshPasswordSyncRetry: Promise<void> | undefined;

/** Resolves once no further try is pending; tests wait here. */
export function sshPasswordSyncRetryForTest(): Promise<void> {
	return sshPasswordSyncRetry ?? Promise.resolve();
}

function raiseSshSyncError(ssh_user: string): void {
	if (notificationExists(SSH_SYNC_NOTIFICATION)) return;
	notificationBroadcast(
		SSH_SYNC_NOTIFICATION,
		"error",
		`Failed to sync the SSH password for ${ssh_user}`,
		0,
		true,
	);
}

/** The account has the persisted password and this process knows its entry. */
function sshPasswordIsOnAccount(outcome: SshPasswordSyncOutcome): boolean {
	return outcome === "ready" || outcome === "unsaved";
}

/**
 * Further tries after the start step left something open, off the start
 * sequence so a boot never waits on them. A failed `passwd` keeps its standing
 * error until a try sets the password, and for good when none does. A save
 * that is still owed after the last try gets a standing error of its own.
 */
async function retrySshPasswordSync(
	ssh_user: string,
	deps: SshPasswordSyncDeps,
	first: SshPasswordSyncOutcome,
): Promise<void> {
	let appliedAtStart = sshPasswordIsOnAccount(first);
	try {
		for (const delay of deps.retryDelaysMs) {
			await deps.sleep(delay);
			const outcome = await queueSshPassword(async () => {
				const result = await syncSshPasswordOnce(ssh_user, deps);
				if (result !== "ready") return result;
				const resetWarning = notificationExists(
					SSH_RESET_UNSETTLED_NOTIFICATION,
				);
				if (!resetWarning) return result;
				if (sshResetFileWarning === undefined)
					dropNotification(SSH_RESET_UNSETTLED_NOTIFICATION);
				else if (resetWarning.msg !== sshResetFileWarning)
					notificationBroadcast(
						SSH_RESET_UNSETTLED_NOTIFICATION,
						"error",
						sshResetFileWarning,
						0,
						true,
					);
				return result;
			});
			if (outcome === "failed") {
				raiseSshSyncError(ssh_user);
				continue;
			}
			// Nothing was learnt: what stood before stands.
			if (outcome === "unreadable") continue;

			// `passwd` set it, it was there already, or nothing is persisted any
			// more: no failed `passwd` stands.
			dropNotification(SSH_SYNC_NOTIFICATION);
			if (sshPasswordIsOnAccount(outcome) && !appliedAtStart) {
				appliedAtStart = true;
				await deps.afterLateSync();
			}
			if (outcome === "ready" || outcome === "none") return;
		}
		// Asked of the state, not of the last try: a last try that could not read
		// the account's entry learnt nothing about a save that is still owed.
		if (sshEntrySaveOwed) {
			notificationBroadcast(
				SSH_SYNC_NOTIFICATION,
				"error",
				`Failed to save the settings after setting the SSH password for ${ssh_user} again. After the next restart the password may not log in. Reset it to get one that is saved.`,
				0,
				true,
			);
		}
	} catch (err) {
		logger.error(`Failed to retry the SSH password sync for ${ssh_user}`, {
			err,
		});
	}
}

/**
 * Boot-time reconciliation of the persisted SSH password against the live OS.
 *
 * `config.json` (which stores `ssh_pass` + `ssh_pass_hash`) is `/data`-persisted
 * and survives an A/B OTA slot swap, but the OS-level `/etc/shadow` entry is
 * rootfs-local — baked fresh into each image and NOT carried across a slot swap.
 * So after an OTA the fresh slot's shadow holds a build-time password while
 * config.json still remembers the operator's real one, locking the operator out
 * until they manually reset. This mirrors the host-key restore in
 * image-building-pipeline's `ceralive-ssh-firstboot.sh::ensure_host_keys()`:
 * compare the persisted identity against the live one and RE-APPLY (never
 * regenerate) the persisted one on a mismatch.
 *
 * Contract: never throws (BOOT FAIL-SOFT); a clean no-op under mocks, when
 * nothing is persisted yet (`ssh_pass === undefined`), or when the OS already
 * matches (the common same-slot boot). It re-applies the EXISTING persisted
 * password and NEVER generates a new one. After a re-apply it saves the
 * settings, so that the saved entry is the one this OS wrote for the password.
 *
 * When `passwd` fails, the account does not have the persisted password: a
 * standing error says so, the status keeps reporting it (`user_pass`), and
 * further tries run in the background ({@link SshPasswordSyncDeps.retryDelaysMs}).
 * Returns true only when the persisted password is ready on this slot now.
 */
export async function ensureSshPasswordSynced(
	deps: Partial<SshPasswordSyncDeps> = {},
): Promise<boolean> {
	// Dev/mock seam: never spawn passwd or read the real /etc/shadow on a dev box
	// (mirrors startStopSsh's shouldUseMocks() gate).
	if (shouldUseMocks()) return false;

	let ssh_user: string;
	try {
		ssh_user = resolveSshPasswordUser();
	} catch (err) {
		logger.error(`Skipping SSH password sync: ${err}`);
		return false;
	}

	const syncDeps = { ...defaultSshPasswordSyncDeps, ...deps };
	const outcome = await queueSshPassword(() =>
		syncSshPasswordOnce(ssh_user, syncDeps),
	);
	if (outcome === "failed") raiseSshSyncError(ssh_user);
	if (outcome === "failed" || outcome === "applied" || outcome === "unsaved") {
		sshPasswordSyncRetry ??= retrySshPasswordSync(
			ssh_user,
			syncDeps,
			outcome,
		).finally(() => {
			sshPasswordSyncRetry = undefined;
		});
	}
	return sshPasswordIsOnAccount(outcome);
}
