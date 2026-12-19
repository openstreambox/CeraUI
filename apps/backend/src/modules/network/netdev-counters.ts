import { readFile } from "node:fs/promises";

export type NetDevCounters = { rx: number; tx: number };

/**
 * Parse `/proc/net/dev` into per-interface rx/tx byte counters. Skips the two
 * header lines and the loopback interface.
 */
export function parseProcNetDev(text: string): Map<string, NetDevCounters> {
	const out = new Map<string, NetDevCounters>();
	for (const line of text.split("\n")) {
		const idx = line.indexOf(":");
		if (idx < 0) continue; // header / blank lines have no "iface:"
		const name = line.slice(0, idx).trim();
		if (name === "" || name === "lo") continue;
		const fields = line
			.slice(idx + 1)
			.trim()
			.split(/\s+/);
		// /proc/net/dev column layout: rx bytes is field 0, tx bytes is field 8.
		const rx = Number.parseInt(fields[0] ?? "", 10);
		const tx = Number.parseInt(fields[8] ?? "", 10);
		if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
		out.set(name, { rx, tx });
	}
	return out;
}

/**
 * The kernel's byte counters for every netdev, read in one snapshot.
 *
 * net-tools ifconfig prints zero counters for a name that uses all 15
 * characters IFNAMSIZ allows, which is every MAC-derived USB name (`enx…`,
 * `wlx…`), so the netif poll takes its throughput from here instead.
 */
export const netdevCounterSource = {
	/** `undefined` when `/proc/net/dev` cannot be read. */
	async read(): Promise<ReadonlyMap<string, NetDevCounters> | undefined> {
		try {
			return parseProcNetDev(await readFile("/proc/net/dev", "utf8"));
		} catch {
			return undefined;
		}
	},
};
