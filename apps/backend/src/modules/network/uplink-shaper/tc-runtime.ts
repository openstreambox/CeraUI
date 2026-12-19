import { applyTrafficControl } from "../uplink-sharing.ts";
import type {
	ChildQdisc,
	QdiscTree,
	RootQdisc,
	ShaperFilter,
} from "./applier.ts";
import {
	NoRootQdiscError,
	SHAPER_CONFIG,
	ShaperUnavailableError,
} from "./contracts.ts";

export async function readQdiscTree(ifname: string): Promise<QdiscTree> {
	try {
		return parseQdiscTree(
			// Read on every shaper tick: keep it out of the per-call debug trace.
			await applyTrafficControl(["qdisc", "show", "dev", ifname], undefined, {
				quiet: true,
			}),
		);
	} catch (error) {
		if (error instanceof NoRootQdiscError) throw error;
		throw new ShaperUnavailableError(
			"qdisc_inventory_failed",
			error instanceof Error ? error.message : String(error),
		);
	}
}

export function parseQdiscTree(output: string): QdiscTree {
	const children: ChildQdisc[] = [];
	for (const line of output.split("\n")) {
		const match = line.match(/^qdisc\s+(\S+)\s+(\S+)\s+parent\s+(\S+)/);
		if (match?.[1] && match[2] && match[3])
			children.push({ kind: match[1], handle: match[2], parent: match[3] });
	}
	return { root: parseRootQdisc(output), children };
}

/** The fw filters on the owned root: one plain `tc filter show`, no stats. */
export async function readShaperFilters(
	ifname: string,
): Promise<readonly ShaperFilter[]> {
	try {
		return parseShaperFilters(
			await applyTrafficControl(
				["filter", "show", "dev", ifname, "parent", SHAPER_CONFIG.rootHandle],
				undefined,
				{ quiet: true },
			),
		);
	} catch (error) {
		throw new ShaperUnavailableError(
			"qdisc_inventory_failed",
			error instanceof Error ? error.message : String(error),
		);
	}
}

export function parseShaperFilters(output: string): ShaperFilter[] {
	const filters: ShaperFilter[] = [];
	for (const line of output.split("\n")) {
		// The per-priority header line carries no handle and is skipped.
		const match = line.match(
			/^filter\b.*\bpref\s+(\d+)\b.*\bhandle\s+(\S+)\s+(?:classid|flowid)\s+(\S+)/,
		);
		if (match?.[1] && match[2] && match[3])
			filters.push({
				pref: Number(match[1]),
				handle: match[2],
				flowid: match[3],
			});
	}
	return filters;
}

/**
 * The root line of a `tc qdisc show` listing. Only a listing that is empty or
 * holds nothing but an ingress or clsact qdisc means the device has no root
 * (the kernel's noop qdisc, which tc omits). Anything else without a root
 * line, such as cut-off output, is a failed read: the caller retries it and
 * never treats it as an answer about the device.
 */
export function parseRootQdisc(output: string): RootQdisc {
	let wellFormed = true;
	for (const line of output.split("\n")) {
		const match = line.match(/^qdisc\s+(\S+)\s+(\S+)\s+root\b/);
		if (match?.[1] && match[2]) return { kind: match[1], handle: match[2] };
		if (line.trim() === "" || /^\s/.test(line)) continue;
		if (!/^qdisc\s+(?:ingress|clsact)\s+\S+\s+parent\s+\S+/.test(line))
			wellFormed = false;
	}
	if (wellFormed) throw new NoRootQdiscError();
	throw new Error(`unrecognized tc qdisc listing: ${output.slice(0, 120)}`);
}

export async function readClientBacklog(ifname: string): Promise<number> {
	const output = await applyTrafficControl(
		[
			"-s",
			"qdisc",
			"show",
			"dev",
			ifname,
			"parent",
			`${SHAPER_CONFIG.rootHandle}2`,
		],
		undefined,
		{ quiet: true },
	);
	return parseBacklogBytes(output);
}

export function parseBacklogBytes(output: string): number {
	const match = output.match(/\bbacklog\s+(\d+)([KMG]?)b\b/i);
	if (!match?.[1]) return 0;
	const scale = match[2]?.toUpperCase();
	const multiplier =
		scale === "G"
			? 1_000_000_000
			: scale === "M"
				? 1_000_000
				: scale === "K"
					? 1_000
					: 1;
	return Number(match[1]) * multiplier;
}
