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

/*
 * Which `run: …` trace lines reach the journal.
 *
 * The network owners poll the kernel and NetworkManager on the 5 s tick:
 * `ip rule show`, `ip route show table N`, `nft list table …`, `iw … station
 * dump`, `nmcli … device status`, `mmcli -K -m N` and so on. A trace line per
 * poll was most of a streaming device's journal while saying nothing new.
 *
 * A routine read (a read-only shape of ip, tc, nft, iw, ifconfig, nmcli or
 * mmcli, classified from its argv alone) is traced the first time it runs,
 * again on the run after it failed, and otherwise at most once per
 * {@link ROUTINE_READ_TRACE_INTERVAL_MS}. Every other command, and every
 * change, is traced on every run as before. The classification is
 * deliberately narrow: anything it does not recognise as a read keeps its line.
 */

import { basename } from "node:path";

/** How often an unchanged routine read is traced again: 15 min. */
export const ROUTINE_READ_TRACE_INTERVAL_MS = 15 * 60_000;

/** Distinct routine reads remembered at once; the oldest is forgotten first. */
export const ROUTINE_READ_TRACE_MAX_KEYS = 256;

const IP_TC_READ_VERBS = new Set(["show", "list", "lst", "get"]);
// Options that point the command at another namespace or a batch of commands:
// what runs is no longer the argv we can see, so it is never routine.
const IP_TC_OPAQUE_OPTIONS = new Set([
	"-n",
	"-netns",
	"-b",
	"-batch",
	"-force",
]);
const IP_TC_VALUE_OPTIONS = new Set(["-f", "-family", "-rc", "-rcvbuf"]);

/** ip / tc: `[options] OBJECT show|list|get …`. */
function isIpTcRead(args: readonly string[]): boolean {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		const opt = args[i] ?? "";
		if (IP_TC_OPAQUE_OPTIONS.has(opt)) return false;
		i += IP_TC_VALUE_OPTIONS.has(opt) ? 2 : 1;
	}
	const verb = args[i + 1];
	return verb !== undefined && IP_TC_READ_VERBS.has(verb);
}

// nft options that only change output format. `-f`, `-i`, `-c` and the rest
// read commands from elsewhere or check a ruleset, so they are not routine.
const NFT_FORMAT_OPTIONS = new Set([
	"-j",
	"--json",
	"-a",
	"--handle",
	"-n",
	"--numeric",
	"-s",
	"--stateless",
	"-t",
	"--terse",
	"-N",
	"--reversedns",
	"-y",
	"--numeric-priority",
]);

/** nft: `[format options] list …`. */
function isNftRead(args: readonly string[]): boolean {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		if (!NFT_FORMAT_OPTIONS.has(args[i] ?? "")) return false;
		i++;
	}
	return args[i] === "list";
}

const IW_READ_TAILS = new Set(["dump", "info", "link", "get"]);
const IW_READ_ALONE = new Set(["dev", "phy", "list"]);

/** iw: a bare `dev`/`phy`/`list`, or a command ending in dump/info/link/get. */
function isIwRead(args: readonly string[]): boolean {
	if (args.length === 1) return IW_READ_ALONE.has(args[0] ?? "");
	const last = args[args.length - 1];
	return last !== undefined && IW_READ_TAILS.has(last);
}

/** ifconfig: only the full listing. */
function isIfconfigRead(args: readonly string[]): boolean {
	return args.length === 0 || (args.length === 1 && args[0] === "-a");
}

const NMCLI_FLAG_OPTIONS = new Set([
	"-t",
	"--terse",
	"-s",
	"--show-secrets",
	"-p",
	"--pretty",
]);
const NMCLI_VALUE_OPTIONS = new Set([
	"-f",
	"--fields",
	"-e",
	"--escape",
	"-g",
	"--get-values",
	"-m",
	"--mode",
	"-c",
	"--colors",
]);
const NMCLI_READ_OBJECTS = new Set([
	"device",
	"dev",
	"d",
	"connection",
	"con",
	"c",
	"general",
	"g",
]);
const NMCLI_READ_VERBS = new Set(["status", "show"]);

/**
 * nmcli: `[output options] device|connection|general status|show …`. Other
 * verbs (`device wifi list` may trigger a rescan) keep their line.
 */
function isNmcliRead(args: readonly string[]): boolean {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		const opt = args[i] ?? "";
		if (NMCLI_VALUE_OPTIONS.has(opt)) i += 2;
		else if (NMCLI_FLAG_OPTIONS.has(opt)) i += 1;
		else return false;
	}
	return (
		NMCLI_READ_OBJECTS.has(args[i] ?? "") &&
		NMCLI_READ_VERBS.has(args[i + 1] ?? "")
	);
}

const MMCLI_FLAG_OPTIONS = new Set([
	"-K",
	"--output-keyvalue",
	"-J",
	"--output-json",
	"-L",
	"--list-modems",
]);
const MMCLI_VALUE_OPTIONS = new Set([
	"-m",
	"--modem",
	"-i",
	"--sim",
	"-b",
	"--bearer",
]);

/** mmcli: a listing or an object status, with no action flag at all. */
function isMmcliRead(args: readonly string[]): boolean {
	if (args.length === 0) return false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (MMCLI_VALUE_OPTIONS.has(arg)) {
			if (args[i + 1] === undefined) return false;
			i++;
		} else if (!MMCLI_FLAG_OPTIONS.has(arg)) {
			return false;
		}
	}
	return true;
}

const ROUTINE_READ_SHAPES: Record<
	string,
	(args: readonly string[]) => boolean
> = {
	ip: isIpTcRead,
	tc: isIpTcRead,
	nft: isNftRead,
	iw: isIwRead,
	ifconfig: isIfconfigRead,
	nmcli: isNmcliRead,
	mmcli: isMmcliRead,
};

/** True for a read-only network query whose repeat trace may be skipped. */
export function isRoutineRead(bin: string, args: readonly string[]): boolean {
	return ROUTINE_READ_SHAPES[basename(bin)]?.(args) ?? false;
}

export type RoutineReadTraceGate = {
	/** Whether this run of `key` gets its trace line; records it if so. */
	shouldTrace(key: string): boolean;
	/** `key` failed: its next run is traced whatever the interval says. */
	failed(key: string): void;
	size(): number;
	reset(): void;
};

export function createRoutineReadTraceGate(
	opts: { now?: () => number; intervalMs?: number; maxKeys?: number } = {},
): RoutineReadTraceGate {
	const now = opts.now ?? Date.now;
	const intervalMs = opts.intervalMs ?? ROUTINE_READ_TRACE_INTERVAL_MS;
	const maxKeys = opts.maxKeys ?? ROUTINE_READ_TRACE_MAX_KEYS;
	const lastTraced = new Map<string, number>();
	return {
		shouldTrace(key) {
			const t = now();
			const last = lastTraced.get(key);
			if (last !== undefined && t - last < intervalMs) return false;
			// Re-insert so the map's order stays oldest-traced first.
			lastTraced.delete(key);
			lastTraced.set(key, t);
			while (lastTraced.size > maxKeys) {
				const oldest = lastTraced.keys().next().value;
				if (oldest === undefined) break;
				lastTraced.delete(oldest);
			}
			return true;
		},
		failed(key) {
			lastTraced.delete(key);
		},
		size: () => lastTraced.size,
		reset() {
			lastTraced.clear();
		},
	};
}

/** The process-wide gate run() consults. */
export const routineReadTraces: RoutineReadTraceGate =
	createRoutineReadTraceGate();
