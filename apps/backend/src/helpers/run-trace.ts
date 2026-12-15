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
 * A routine read (a complete, known read-only form of ip, tc, nft, iw,
 * ifconfig, nmcli or mmcli, classified from its argv alone) is traced the first time it runs,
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
// Only options that change the output format. Anything else (another
// namespace, a batch file, `-force`, an option this list does not know) means
// what runs is not the plain read we can see, so it keeps its line.
const IP_FORMAT_OPTIONS = new Set([
	"-4",
	"-6",
	"-j",
	"-json",
	"-p",
	"-pretty",
	"-d",
	"-details",
	"-s",
	"-stats",
	"-statistics",
	"-o",
	"-oneline",
	"-br",
	"-brief",
	"-N",
	"-Numeric",
]);
const TC_FORMAT_OPTIONS = new Set([
	"-s",
	"-stats",
	"-statistics",
	"-d",
	"-details",
	"-j",
	"-json",
	"-p",
	"-pretty",
	"-g",
	"-graph",
	"-iec",
]);
const IP_VALUE_OPTIONS = new Set(["-f", "-family"]);
const IP_OBJECTS = new Set([
	"link",
	"address",
	"addr",
	"route",
	"rule",
	"neighbour",
	"neighbor",
	"neigh",
]);
const TC_OBJECTS = new Set(["qdisc", "class", "filter"]);

/** ip / tc: `[format options] OBJECT show|list|get …` for a known object. */
function ipTcRead(
	formatOptions: ReadonlySet<string>,
	valueOptions: ReadonlySet<string>,
	objects: ReadonlySet<string>,
) {
	return (args: readonly string[]): boolean => {
		let i = 0;
		while (i < args.length && (args[i] ?? "").startsWith("-")) {
			const opt = args[i] ?? "";
			if (valueOptions.has(opt)) i += 2;
			else if (formatOptions.has(opt)) i += 1;
			else return false;
		}
		return (
			objects.has(args[i] ?? "") && IP_TC_READ_VERBS.has(args[i + 1] ?? "")
		);
	};
}
const isIpRead = ipTcRead(IP_FORMAT_OPTIONS, IP_VALUE_OPTIONS, IP_OBJECTS);
const isTcRead = ipTcRead(TC_FORMAT_OPTIONS, new Set(), TC_OBJECTS);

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
// What `list` may name, and how many words may follow it: the family, table
// and object names. nft joins its argv and parses it as a script, so a longer
// command could carry a second one.
const NFT_LIST_FORMS: Record<string, number> = {
	ruleset: 1,
	tables: 1,
	table: 2,
	chains: 1,
	chain: 3,
	sets: 1,
	set: 3,
	maps: 1,
	map: 3,
	counters: 1,
	counter: 3,
	quotas: 1,
	quota: 3,
	flowtables: 1,
	flowtable: 3,
};
// A plain name: no separator, newline, brace, quote or space nft would parse.
const NFT_NAME = /^[A-Za-z0-9_.:-]+$/;

/** nft: `[format options] list OBJECT [family] [names]`, one command only. */
function isNftRead(args: readonly string[]): boolean {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		if (!NFT_FORMAT_OPTIONS.has(args[i] ?? "")) return false;
		i++;
	}
	if (args[i] !== "list") return false;
	const rest = args.slice(i + 2);
	const most = NFT_LIST_FORMS[args[i + 1] ?? ""];
	return (
		most !== undefined &&
		rest.length <= most &&
		rest.every((word) => NFT_NAME.test(word))
	);
}

/**
 * iw: the complete read forms only. A read word anywhere else may be the
 * value of a change (`iw dev wlan0 connect link`, where `link` is an SSID).
 */
function isIwRead(args: readonly string[]): boolean {
	const [first, second, ...tail] = args;
	if (args.length === 1)
		return first === "dev" || first === "phy" || first === "list";
	if (args.length === 2) return first === "reg" && second === "get";
	if (first === "phy" || first === "wdev")
		return tail.length === 1 && tail[0] === "info";
	if (first !== "dev") return false;
	const read = tail.join(" ");
	return (
		read === "info" ||
		read === "link" ||
		read === "station dump" ||
		read === "survey dump" ||
		read === "scan dump" ||
		(tail.length === 3 && tail[0] === "station" && tail[1] === "get")
	);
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
	ip: isIpRead,
	tc: isTcRead,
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
