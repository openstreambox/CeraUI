/**
 * Which networks to mention before going live.
 *
 * Reads only what the device already publishes (`netif`, `modems`, `wifi`) and
 * says nothing where that proves nothing. Two cases are worth a line:
 *
 *   • a modem that is plugged in but cannot carry the stream (no SIM, a locked
 *     SIM, no connection, or one that gets no data);
 *   • a link that was ready earlier while this page was open and no longer is.
 *     The device keeps no record of an unplugged link, so this memory is the
 *     page's own and only for display. A link that was gone before the page
 *     opened is unknown here.
 *
 * Quiet: a link the operator switched off, a hotspot, an unused Wi-Fi radio or
 * LAN port, a modem the device is restarting, and an address conflict (the
 * Network view explains that one).
 */
import type {
	ModemList,
	NetifEntry,
	NetifMessage,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import { isLoopbackIpv4 } from "$lib/helpers/ip-classification";
import {
	isBondExcluded,
	isBondMember,
	linkAddress,
} from "$lib/stores/hud/link-status";
import {
	carriesNoData,
	isSimlessModem,
	RESTARTING_REASON,
} from "$main/network/cellular-row";
import type { StartNote } from "./assess-start";

export interface LinkNotesInput {
	readonly netif: NetifMessage | undefined;
	readonly modems: ModemList | undefined;
	readonly wifi: WifiStatus | undefined;
	readonly label: (ifname: string) => string;
}

interface Link {
	readonly ifname: string;
	readonly name: string;
	/** Port and SIM of a modem, which can return under another interface name. */
	readonly anchors: readonly string[];
	readonly modem: boolean;
	/** A Wi-Fi link with a network, whose name it carries. */
	readonly joined?: boolean;
}

interface ReadyLink extends Link {
	readonly id: string;
}

/** Equal names prove nothing where both modems report which one they are. */
function sameLink(a: Link, b: Link): boolean {
	if (a.anchors.length > 0 && b.anchors.length > 0)
		return a.anchors.some((anchor) => b.anchors.includes(anchor));
	return a.ifname === b.ifname || (a.modem && b.modem && a.name === b.name);
}

/** The operator's own switch: the link could carry, and is told not to. */
function switchedOff(entry: NetifEntry | undefined): boolean {
	return entry?.enabled === false && !isBondExcluded(entry);
}

export function createLinkNotes() {
	let ready: ReadyLink[] = [];
	let count = 0;

	const drop = (link: Link) => {
		ready = ready.filter((known) => !sameLink(known, link));
	};
	const remember = (link: Link) => {
		drop(link);
		count += 1;
		ready.push({ ...link, id: `link-${count}` });
	};

	/** Without a full current report nothing is said, and nothing is learned. */
	function observe({
		netif,
		modems,
		wifi,
		label,
	}: LinkNotesInput): readonly StartNote[] {
		if (!netif || !modems || !wifi) return [];
		const notes: StartNote[] = [];
		const listed: Link[] = [];

		for (const [key, modem] of Object.entries(modems)) {
			const ifname = modem.ifname || key;
			const entry = netif[ifname];
			const link = {
				ifname,
				name: label(ifname),
				anchors: [modem.stable_key, modem.iccid].filter(
					(anchor) => anchor !== undefined,
				),
				modem: true,
			};
			listed.push(link);

			const note = (reasonKey: string) =>
				notes.push({
					id: `modem-${ifname}`,
					reasonKey,
					name: link.name,
					fix: "goNetwork",
				});
			const lock = modem.sim_lock?.required;
			if (isSimlessModem(modem)) note("live.check.modemNoSim");
			else if (isBondMember(entry)) {
				remember(link);
				if (carriesNoData(modem)) note("live.check.modemNoData");
			} else if (switchedOff(entry)) drop(link);
			else if (lock === "sim-pin" || lock === "sim-puk")
				note("live.check.modemSimLocked");
			else if (
				!linkAddress(entry) &&
				modem.availability_reason !== RESTARTING_REASON
			)
				note("live.check.modemNotConnected");
		}

		const modemIfnames = new Set(listed.map(({ ifname }) => ifname));
		const hotspots = new Set(
			Object.values(wifi)
				.filter(({ mode }) => mode === "hotspot")
				.map(({ ifname }) => ifname),
		);
		const joinedWifi = new Set(
			Object.values(wifi)
				.filter(({ conn }) => conn)
				.map(({ ifname }) => ifname),
		);
		ready = ready.filter(({ ifname }) => !hotspots.has(ifname));
		for (const [ifname, entry] of Object.entries(netif)) {
			if (hotspots.has(ifname) || modemIfnames.has(ifname)) continue;
			const joined = joinedWifi.has(ifname);
			const link = {
				ifname,
				name: label(ifname),
				anchors: [],
				modem: false,
				joined,
			};
			if (switchedOff(entry)) drop(link);
			else if (
				isBondMember(entry) &&
				!(entry.ip && isLoopbackIpv4(entry.ip)) &&
				// A modem or a Wi-Fi network can leave its own list before its
				// interface goes: keep what it was, and its name.
				!ready.some(
					(known) =>
						known.ifname === ifname &&
						(known.modem || (known.joined && !joined)),
				)
			)
				remember(link);
		}

		for (const link of ready) {
			// A listed modem has spoken for itself above. It stays remembered: its
			// interface can go before the modem leaves the list.
			if (listed.some((modem) => sameLink(modem, link))) continue;
			// Still there, if only in conflict, unless another modem has its place.
			const entry = netif[link.ifname];
			if (
				!modemIfnames.has(link.ifname) &&
				(linkAddress(entry) || isBondMember(entry))
			)
				continue;
			notes.push({
				id: link.id,
				reasonKey: "live.check.linkLost",
				name: link.name,
				fix: "goWithout",
			});
		}
		return notes;
	}

	return {
		observe,
		/** The operator goes without this link; it counts again once it is back. */
		forget(noteId: string) {
			ready = ready.filter(({ id }) => id !== noteId);
		},
	};
}
