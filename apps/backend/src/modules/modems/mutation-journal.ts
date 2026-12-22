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

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";

/**
 * The DURABLE modem-mutation journal.
 *
 * One file per physical device, at the pinned location
 * `/data/ceralive/modem-mutations/<sha256(stable-key)>.json` — `/data` because it
 * is the device-persistent partition that survives an OTA slot swap, hashed
 * because a udev `ID_PATH` is not a safe filename, and one-file-per-device
 * because two devices' mutations are independent and must never contend for one
 * document.
 *
 * THE DURABILITY SEQUENCE IS THE CONTRACT, in this exact order per transition:
 *
 *   write temp file → fsync(temp) → rename() over the journal path → fsync(parent)
 *
 * and a durable deletion is `unlink()` + `fsync(parent)`. `rename` over an
 * existing path is atomic on every filesystem the device ships, so NO injection
 * point can leave a torn or half-written document: a reader either sees the whole
 * previous entry or the whole new one.
 *
 * A failure ANYWHERE in that sequence rejects, and the caller must treat that as
 * "the mutation may not proceed". The parent-directory fsync is deliberately
 * inside the boundary rather than best-effort after it: until the directory entry
 * is durable the rename can be lost by a power cut, and a mutation whose armed
 * record can vanish is exactly the case this journal exists to prevent. That
 * makes the failure mode fail-CLOSED — the on-disk state may already be the new,
 * more-restrictive one while the caller is told the write did not commit.
 *
 * Every filesystem primitive is injected so the fault-injection harness can fail
 * each of the four steps independently against a real temp directory.
 */

import { closeSync, constants as fsConstants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
	MODEM_MUTATION_HISTORY_CAP,
	type ModemMutationEntry,
	type ModemMutationState,
	modemMutationEntrySchema,
} from "@ceraui/rpc/schemas";

import {
	openStoredStateDirectory,
	readStoredStateFile,
	STORED_STATE_LIMITS,
} from "../system/update-orchestrator/stored-state-file.ts";
import {
	mutationSlotName,
	parseMutationJournalEntry as parseEntry,
} from "./mutation-journal-parse.ts";
import {
	acknowledgeMutationRemoval,
	resetPendingMutationRemovals,
} from "./mutation-journal-retirement.ts";
import {
	noteMutationJournalReadFault,
	withMutationJournalChange,
} from "./mutation-journal-revision.ts";

/**
 * The PINNED device location. `/data` is the device-persistent partition, so a
 * journal written here survives an OTA slot swap — which is the whole point: a
 * mutation armed before an update must still be recoverable after it.
 */
export const MUTATION_JOURNAL_DIR = "/data/ceralive/modem-mutations";

/**
 * A dev host has no `/data`, and refusing every mutation there would make the
 * whole subsystem unexercisable off-device. The override is read from the
 * environment (the `CERALIVE_RUN_DIR` precedent) and the dev fallback is
 * cwd-relative, exactly like the config files. Production reads neither: a real
 * device sets no override and is not in development mode, so it gets the pin.
 */
function resolveJournalDir(): string {
	const override = process.env.CERALIVE_MODEM_MUTATION_DIR;
	if (override !== undefined && override !== "") return override;
	const development =
		process.env.NODE_ENV === "development" || process.env.MOCK_MODE === "true";
	return development
		? join(process.cwd(), "modem-mutations")
		: MUTATION_JOURNAL_DIR;
}

const DIR_MODE = 0o700;

/** The four durability primitives, plus the reads. Injected for fault injection. */
export interface MutationJournalFs {
	ensureDir(dir: string): Promise<void>;
	writeTemp(path: string, data: string, target?: string): Promise<void>;
	fsyncFile(path: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	fsyncDir(dir: string): Promise<void>;
	readText(path: string): Promise<string | undefined>;
	unlink(path: string): Promise<void>;
	listDir(dir: string): Promise<readonly string[]>;
}

async function fsyncPath(path: string, flags: number): Promise<void> {
	const handle = await open(path, flags);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export const defaultMutationJournalFs: MutationJournalFs = {
	ensureDir: async (dir) => {
		await mkdir(dir, { recursive: true, mode: DIR_MODE });
	},
	writeTemp: async (path, data, target) => {
		writeFileAtomicSync(path, data, { mode: 0o600, permissionSource: target });
	},
	fsyncFile: (path) => fsyncPath(path, fsConstants.O_RDONLY),
	rename: async (from, to) => {
		await rename(from, to);
	},
	// A directory fsync needs a read-only descriptor on the directory itself; the
	// entry the rename created is only durable once this returns.
	fsyncDir: (dir) => fsyncPath(dir, fsConstants.O_RDONLY),
	readText: async (path) => {
		try {
			return (
				(await readStoredStateFile(path, STORED_STATE_LIMITS.agent)) ??
				undefined
			);
		} catch (error) {
			noteMutationJournalReadFault();
			throw error;
		}
	},
	unlink: async (path) => {
		await unlink(path);
	},
	listDir: async (dir) => {
		try {
			const fd = openStoredStateDirectory(dir);
			try {
				return await readdir(`/proc/self/fd/${fd}`);
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return [];
			noteMutationJournalReadFault();
			throw error;
		}
	},
};

export interface MutationJournalDeps {
	readonly fs: MutationJournalFs;
	readonly dir: string;
	now(): number;
}

export const defaultMutationJournalDeps: MutationJournalDeps = {
	fs: defaultMutationJournalFs,
	get dir(): string {
		return resolveJournalDir();
	},
	now: () => Date.now(),
};

let activeDeps: MutationJournalDeps = defaultMutationJournalDeps;

export function currentMutationJournalDeps(): MutationJournalDeps {
	return activeDeps;
}

export function setMutationJournalDeps(
	deps: Partial<MutationJournalDeps>,
): void {
	activeDeps = { ...defaultMutationJournalDeps, ...deps };
}

export function resetMutationJournalDeps(): void {
	activeDeps = defaultMutationJournalDeps;
	resetPendingMutationRemovals();
}

export { mutationSlotName };

function slotFile(stableKey: string): string {
	return `${mutationSlotName(stableKey)}.json`;
}

function entryPath(deps: MutationJournalDeps, stableKey: string): string {
	return join(deps.dir, slotFile(stableKey));
}

/**
 * Commit `entry` through the full durability sequence. Rejects on ANY step, and
 * a rejection means the caller must not perform (or continue) the mutation.
 */
export async function commitMutationEntry(
	entry: ModemMutationEntry,
	deps: MutationJournalDeps = activeDeps,
): Promise<void> {
	return withMutationJournalChange(async () => {
		const target = entryPath(deps, entry.stableKey);
		const temp = `${target}.${process.pid}.tmp`;
		await deps.fs.ensureDir(deps.dir);
		const payload = `${JSON.stringify(modemMutationEntrySchema.parse(entry))}\n`;
		try {
			await deps.fs.writeTemp(temp, payload, target);
			await deps.fs.fsyncFile(temp);
		} catch (err) {
			await deps.fs.unlink(temp).catch(() => undefined);
			throw err;
		}
		await deps.fs.rename(temp, target);
		await deps.fs.fsyncDir(deps.dir);
	});
}

/** Durable deletion: `unlink()` then `fsync(parent)`. */
export async function removeMutationEntry(
	stableKey: string,
	deps: MutationJournalDeps = activeDeps,
): Promise<void> {
	return withMutationJournalChange(async () => {
		await deps.fs.unlink(entryPath(deps, stableKey)).catch((error: unknown) => {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return;
			throw error;
		});
		await acknowledgeMutationRemoval(deps);
	});
}

/**
 * Read one entry. An unparseable or wrong-version document, or one naming a key
 * other than `stableKey`, answers `undefined` AND is reported (recovery barrier
 * raised), never silently repaired: the caller treats an unreadable mutation
 * record the same way it treats a failed rollback.
 */
export async function readMutationEntry(
	stableKey: string,
	deps: MutationJournalDeps = activeDeps,
): Promise<ModemMutationEntry | undefined> {
	const raw = await deps.fs.readText(entryPath(deps, stableKey));
	if (raw === undefined) return undefined;
	return parseEntry(raw, slotFile(stableKey));
}

/**
 * A temp file of {@link commitMutationEntry}, or of the atomic write inside it.
 * The group that matched holds the process id that made it; the inner name
 * carries the same id twice, around a random (version 4) UUID.
 */
const COMMIT_TEMP_RE =
	/^(?:[0-9a-f]{64}\.json\.([1-9]\d*)\.tmp|\.[0-9a-f]{64}\.json\.([1-9]\d*)\.tmp\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.\2\.tmp)$/;

/** Process ids on 64-bit Linux stay below this, whatever `pid_max` is set to. */
const PID_LIMIT = 4_194_304;

/**
 * Remove the temp files a process killed inside a commit left behind. They were
 * never renamed, so they are no record and nothing reads them. Only names a
 * commit makes are touched, and never this process's own: one of those may be a
 * commit in progress. A file that cannot be removed stays for the next start.
 */
export async function removeStaleCommitTemps(
	names: readonly string[],
	deps: MutationJournalDeps = activeDeps,
): Promise<void> {
	for (const name of names) {
		const match = COMMIT_TEMP_RE.exec(name);
		if (match === null) continue;
		const pid = Number(match[1] ?? match[2]);
		if (pid >= PID_LIMIT || pid === process.pid) continue;
		try {
			await deps.fs.unlink(join(deps.dir, name));
			logger.info("removed an unfinished modem mutation journal write", {
				module: "modems",
				file: name,
			});
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
			logger.warn(
				"an unfinished modem mutation journal write could not be removed",
				{ module: "modems", file: name, err },
			);
		}
	}
}

/** Inventory either reports each unreadable slot and continues, or the caller
 * throws to reject a partial census. Failure to list the directory still throws.
 * `onOther` is handed the names that are no journal slot. */
export async function scanMutationEntries(
	onUnreadable: (slot: string, readError?: unknown) => void,
	deps: MutationJournalDeps = activeDeps,
	onOther?: (name: string) => void,
): Promise<readonly ModemMutationEntry[]> {
	const names = await deps.fs.listDir(deps.dir);
	const entries: ModemMutationEntry[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) {
			onOther?.(name);
			continue;
		}
		let raw: string | undefined;
		try {
			raw = await deps.fs.readText(join(deps.dir, name));
		} catch (error) {
			onUnreadable(name, error);
			continue;
		}
		if (raw === undefined) continue;
		const entry = parseEntry(raw, name);
		if (entry === undefined) onUnreadable(name);
		else entries.push(entry);
	}
	return entries;
}

/**
 * Every readable entry on disk. `onUnreadable` names each damaged slot and keeps
 * reading; without it a read fault still throws.
 */
export function listMutationEntries(
	deps: MutationJournalDeps = activeDeps,
	requireComplete = false,
	onUnreadable?: (slot: string) => void,
): Promise<readonly ModemMutationEntry[]> {
	return scanMutationEntries((name, readError) => {
		if (onUnreadable !== undefined) return onUnreadable(name);
		if (readError !== undefined) throw readError;
		if (requireComplete) throw new MutationJournalInventoryError(name);
	}, deps);
}

export class MutationJournalInventoryError extends Error {
	override readonly name = "MutationJournalInventoryError";
	constructor(readonly slot: string) {
		super("unreadable mutation journal inventory");
	}
}

/** Journal files that exist but do not read back as an entry bound to their own name. */
export async function listUnreadableSlots(
	deps: MutationJournalDeps = activeDeps,
): Promise<readonly string[]> {
	const bad: string[] = [];
	await scanMutationEntries((name) => bad.push(name), deps);
	return bad;
}

export function nextEntry(
	entry: ModemMutationEntry,
	state: ModemMutationState,
	at: number,
	detail?: string,
): ModemMutationEntry {
	const history = [
		...entry.history,
		detail === undefined ? { state, at } : { state, at, detail },
	].slice(-MODEM_MUTATION_HISTORY_CAP);
	return {
		...entry,
		state,
		updatedAt: at,
		history,
		...(detail === undefined ? {} : { detail }),
	};
}

export function journalNow(deps: MutationJournalDeps = activeDeps): number {
	return deps.now();
}
