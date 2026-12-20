/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Launch admission's half of the manual OS updater's live-stream gate.
 *
 * The image's operator-run `ceralive-update` takes
 * `/run/lock/ceralive-update.lock`, creates `/run/ceralive/manual-update`,
 * checks the stream marker one last time and then stops the encoder for the
 * RAUC install. It removes the flag on every exit; the lock goes with the
 * process. A Start that lands between its last marker read and that stop
 * would be cut by the stop, and the image cannot close that gap alone.
 *
 * CeraUI closes it from this side: Start admission writes the stream marker
 * first (`claimForLaunch` in ota-streaming-marker.ts) and only then asks
 * this probe. Both sides write before they read, so at least one of them sees
 * the other: the updater finds the marker and refuses, or this probe finds the
 * flag and the Start is refused. Both refusing is possible and harmless.
 *
 * The flag alone proves nothing: an updater killed outright leaves it behind
 * (`/run` is cleared only by a reboot), so the flag counts only while the
 * update lock is held. The lock is probed with a non-blocking exclusive
 * `flock` on a fresh read-only descriptor (the file is never created) and
 * released at once when it was free. The probe runs only while the flag
 * exists, which outside an update means only a stale flag; then a probe
 * that briefly takes a free lock can make an updater started in that instant
 * report a busy lock, which the operator answers by running it again.
 *
 * The update lock is also held by CeraUI's own OS staging and by
 * `ceralive-update-recover`; neither sets the flag, so neither blocks here.
 * Evidence that cannot be read while the flag stands (the flag itself, the
 * lock file, the flock call) refuses the launch, like the updater's own
 * unreadable-evidence rule. No flag, or a flag with a free or missing lock,
 * admits. The lock is opened non-blocking and must be a regular file, so
 * something else at its path cannot stall the backend.
 *
 * The argument rests on the marker: a launch whose marker could not be
 * written is invisible to the updater, so no probe here can close the gap.
 * Such a launch is refused wherever the updater is installed. Elsewhere it
 * still meets the flag and lock check, because a running updater can outlive
 * its script or run from another path; with neither it goes ahead as before.
 *
 * Empty path overrides fall back to the defaults, as the updater's own
 * `${VAR:-default}` expansions do, so both sides always name the same files.
 */

import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import { logger } from "../../helpers/logger.ts";
import { SOFTWARE_UPDATE_LOCK } from "../system/software-update-service-contract.ts";

export type ManualUpdateState =
	/** No flag: no manual update is running. */
	| "absent"
	/** A flag whose updater is gone (lock free or missing). */
	| "stale"
	/** Flag and held lock: the updater is running. */
	| "running"
	/** The flag stands but the evidence beside it cannot be read. */
	| "unknown";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type ProbeFs = Pick<
	typeof fs,
	"lstatSync" | "openSync" | "fstatSync" | "closeSync"
>;

const isEnoent = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

export function manualUpdateFlagPath(): string {
	return (
		process.env.CERALIVE_MANUAL_UPDATE_FLAG || "/run/ceralive/manual-update"
	);
}

export function manualUpdateLockPath(): string {
	return process.env.CERALIVE_UPDATE_LOCK_PATH || SOFTWARE_UPDATE_LOCK;
}

/** Where the image installs the manual updater. */
export function manualUpdaterPath(): string {
	return (
		process.env.CERALIVE_MANUAL_UPDATER || "/usr/local/bin/ceralive-update"
	);
}

export function createManualUpdateProbe(io: {
	readonly flagPath: () => string;
	readonly lockPath: () => string;
	readonly updaterPath: () => string;
	readonly fs: ProbeFs;
	/** flock(2): 0 on success, anything else on failure (busy or error). */
	readonly flock: (fd: number, operation: number) => number;
}) {
	const state = (): ManualUpdateState => {
		try {
			io.fs.lstatSync(io.flagPath());
		} catch (error) {
			return isEnoent(error) ? "absent" : "unknown";
		}
		let fd: number;
		try {
			// The runtime opens every descriptor close-on-exec already.
			fd = io.fs.openSync(
				io.lockPath(),
				fs.constants.O_RDONLY |
					fs.constants.O_NOFOLLOW |
					fs.constants.O_NONBLOCK,
			);
		} catch (error) {
			// No lock file: nobody can hold it, so the flag is stale.
			return isEnoent(error) ? "stale" : "unknown";
		}
		try {
			if (!io.fs.fstatSync(fd).isFile()) return "unknown";
			// Busy and failure both leave the updater possibly running.
			if (io.flock(fd, LOCK_EX | LOCK_NB) !== 0) return "running";
			io.flock(fd, LOCK_UN);
			return "stale";
		} catch {
			return "unknown";
		} finally {
			try {
				io.fs.closeSync(fd);
			} catch {
				// Closing drops any lock this descriptor still held.
			}
		}
	};
	/** Anything at the updater's path but nothing counts as installed. */
	const updaterInstalled = (): boolean => {
		try {
			io.fs.lstatSync(io.updaterPath());
			return true;
		} catch (error) {
			return !isEnoent(error);
		}
	};
	return {
		state,
		/** True when Start admission must refuse: the updater runs or may run,
		 * or, with no marker on disk, could start unseen. */
		blocksLaunch: (marked: boolean): boolean => {
			if (!marked && updaterInstalled()) {
				logger.warn("stream start refused: stream marker missing", {
					updater: io.updaterPath(),
				});
				return true;
			}
			// An updater can outlive its script or run from elsewhere, so an
			// unmarked launch still answers to the flag and the lock.
			const now = state();
			if (now === "running" || now === "unknown") {
				logger.warn("stream start refused: manual OS update", {
					state: now,
				});
				return true;
			}
			return false;
		},
	};
}

// Opened on the first probe that reaches the lock; the handle stays alive.
let libc: ReturnType<typeof openFlock> | undefined;
function openFlock() {
	return dlopen("libc.so.6", {
		flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
	});
}

const probe = createManualUpdateProbe({
	flagPath: manualUpdateFlagPath,
	lockPath: manualUpdateLockPath,
	updaterPath: manualUpdaterPath,
	fs,
	flock: (fd, operation) => {
		if (process.platform !== "linux") throw new Error("flock unavailable");
		libc ??= openFlock();
		return libc.symbols.flock(fd, operation);
	},
});
export const manualUpdateState = probe.state;
export const manualUpdateBlocksLaunch = probe.blocksLaunch;
