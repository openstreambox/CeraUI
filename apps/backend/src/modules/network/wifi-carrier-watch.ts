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

/*
  A Wi-Fi radio that loses its access point stops carrying the stream at once,
  not at the next netif poll.

  WHY THE POLL WAS LATE. When an access point goes away, mac80211 drops the
  station's carrier the moment it handles the deauthentication or gives up on
  the beacon, and the kernel clears the netdev's RUNNING flag. NetworkManager
  does NOT leave `activated` for that: it keeps the device connected while the
  supplicant looks for the network again, so `nmcli monitor` prints nothing.
  The only reader of RUNNING was the 5 s `ifconfig` backstop poll, so the link
  stayed in the bond for 0-5 s after its radio had lost the AP, and the sender
  kept assigning packets to a socket bound to a radio that could not send them.
  On a two-radio box that cost frames even though the other radio was carrying.

  WHAT THIS DOES. It follows the kernel's link notifications (`ip -o monitor
  link`, RTM_NEWLINK) for Wi-Fi station interfaces. A carrier that stays down
  for {@link CARRIER_LOSS_HOLD_MS} marks the link (`wifi-carrier-lost.ts`), and
  a live bond refresh leaves a marked link out of the sender's list, unless no
  other entry in that list can carry. When the carrier comes back and has
  settled for {@link READMIT_SETTLE_MS}, the mark goes and the bond is
  republished with the link. A row the backstop poll withdrew meanwhile comes
  back through the existing readmission path (the poll and NetworkManager's
  events); this watch never samples the netif rows itself.

  A MARK, NOT A DECISION. Nothing here decides membership: bond toggles, radio
  admission and identity, hotspot, shared-LAN and modem gates, and the netif
  rows themselves are untouched. A mark is set only after sysfs confirms the
  link is not operational, it binds the netdev's ifindex, a deleted netdev
  drops it, and a 5 s check clears any mark whose link sysfs reports
  operational again, so a dropped monitor line cannot strand a link outside
  the bond. While no child reads, no hold or settle decides; marks and down
  states stay, and the next child starts by reconciling every track with
  sysfs through the usual rules. The settle itself asks sysfs before it
  readmits a link.

  NOT A BLIP. A carrier that returns within the hold cancels it, so a
  short blip changes nothing. A roam within one network also takes the
  carrier down, for the authentication and association with the next AP; the
  hold is sized from measured roams on the radios this runs on.

  THE SUPPLICANT SAYS WHICH ONE IT IS. The hold costs a radio that really lost
  its AP a second and more of originals sent into nothing. wpa_supplicant knows
  the difference: a roam starts authenticating with the next AP before the
  carrier drops and never passes through `disconnected`, while an AP that is
  switched off deauthenticates its stations with reason 3 ("AP leaving"), and
  the supplicant then reports `disconnected` and `scanning` (logged
  80-150 ms after the carrier loss on rtw89 and rtw88). So a down carrier whose
  supplicant reports one of {@link SUPPLICANT_NO_AP_STATES} after a
  disconnection with one of {@link EARLY_MARK_REASONS} is marked at once,
  after the same sysfs check, and only if the supplicant has said so without
  a break while sysfs answered. Every other case keeps the hold: a roam, a
  supplicant passing through `disconnected` into a retry (an SAE retry after a
  rejected PMKID, a failed handshake, NetworkManager reconnecting), which
  brings another reason or none, a beacon loss (local reason 4, which can
  recover within the hold), and no word from the supplicant at all
  (`wifi-supplicant-state.ts` not running, its bus gone, a new owner).

  NO THRASH. A radio readmitted from such an early mark less than
  {@link EARLY_MARK_QUIET_MS} ago waits the full hold again, so an access
  point that keeps sending a station away which re-associates at once costs at
  most one extra withdrawal per quiet window.

  READMISSION. The carrier back for the settle, which for a station means the
  supplicant has completed the association and handshake (it sets the
  operational state UP only then), and the interface holding every address its
  bond row lists again, bindable ({@link WifiCarrierWatchDeps.rowAddressesHeld}),
  so the sender is not handed a row whose address is gone for the moment (an
  IPv4 lease still pending behind an IPv6 one, an IPv6 address still in
  duplicate address detection after the carrier returned). A station that
  re-associates to another subnet's AP keeps its old address until
  NetworkManager's DHCP renewal replaces it, with or without a mark.

  ONLY WI-FI STATIONS. Cellular modems, Ethernet, tunnels, a hotspot's own AP
  interface and the concurrent-AP netdev are ignored.
*/

import { logger } from "../../helpers/logger.ts";
import {
	type ManagedProcess,
	spawnWatcher,
	type WatcherHandle,
} from "../../helpers/spawn-policy.ts";

/** How long a station's carrier must stay down before its link is marked. */
export const CARRIER_LOSS_HOLD_MS = 1200;
/**
 * wpa_supplicant `State` values that mean the station has no access point and
 * is not in the middle of joining one: a down carrier in one of them is a
 * loss, not a roam. A roam goes `authenticating`, `associating`,
 * `associated`, the handshakes and back to `completed`.
 */
export const SUPPLICANT_NO_AP_STATES: ReadonlySet<string> = new Set([
	"disconnected",
	"inactive",
	"scanning",
	"interface_disabled",
]);
/**
 * `DisconnectReason` values (negative: generated locally) that mean the AP is
 * gone: 3 sent by the AP, which deauthenticates its stations because it is
 * leaving (what hostapd sends when it stops). A local 4 (mac80211 gave up on
 * the AP's beacons or probes) is left to the hold: a fade can recover and the
 * station rejoin the same AP within it, and by then the beacon loss has
 * already cost seconds that an earlier mark cannot win back.
 */
export const EARLY_MARK_REASONS: ReadonlySet<number> = new Set([3]);
/** A radio readmitted from an early mark this recently waits the hold again. */
export const EARLY_MARK_QUIET_MS = 30_000;
/** How long a returned carrier settles before the mark goes. */
export const READMIT_SETTLE_MS = 250;
/** How often a settled radio without a usable address is checked again. */
export const READMIT_ADDRESS_RETRY_MS = 500;
/** How often marked links are checked against sysfs. */
export const MARK_CHECK_MS = 5_000;

export const RESTART_MIN_MS = 1_000;
export const RESTART_MAX_MS = 60_000;
/** A child that lived this long resets the restart delay. */
export const HEALTHY_CHILD_MS = 30_000;

export type LinkStateEvent = {
	readonly ifname: string;
	readonly ifindex: number;
	/** The kernel's own RUNNING: operational state UP (or UNKNOWN on an up link). */
	readonly running: boolean;
	/** RTM_DELLINK: the netdev is gone. */
	readonly deleted: boolean;
};

/*
  `ip -o monitor link` prints one line per RTM_NEWLINK / RTM_DELLINK:

    3: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DORMANT group default \    link/ether …
    3: wlan0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue state DORMANT mode DORMANT group default \    link/ether …
    Deleted 3: wlan0: <BROADCAST,MULTICAST> mtu 1500 …

  iproute2 hides IFF_RUNNING from the flag list and prints the operational
  state instead. The kernel sets RUNNING for operstate UP and UNKNOWN
  (`netif_oper_up`), which is what `ifconfig` shows, so the same rule is read
  here: UP is running, UNKNOWN is running only with the carrier (LOWER_UP),
  anything else (DORMANT, DOWN, LOWERLAYERDOWN, NOTPRESENT) is not.
*/
const LINK_LINE_RE =
	/^(?:\[[^\]]*\]\s*)?(Deleted\s+)?(\d+):\s+([A-Za-z0-9._-]{1,15})(?:@[^:\s]+)?:\s+<([A-Z0-9_,-]*)>.*?\sstate\s+([A-Z]+)\b/;

export function parseLinkStateLine(line: string): LinkStateEvent | undefined {
	const match = LINK_LINE_RE.exec(line.trim());
	if (!match?.[2] || !match[3] || match[4] === undefined || !match[5])
		return undefined;
	const ifname = match[3];
	const ifindex = Number(match[2]);
	if (match[1]) return { ifname, ifindex, running: false, deleted: true };
	const flags = match[4].split(",");
	const running = isRunningState(flags.includes("UP"), match[5], () =>
		flags.includes("LOWER_UP"),
	);
	return { ifname, ifindex, running, deleted: false };
}

/** One rule for the monitor line and sysfs: UP, or UNKNOWN with a carrier. */
function isRunningState(
	adminUp: boolean,
	operstate: string,
	carrier: () => boolean,
): boolean {
	const state = operstate.toUpperCase();
	return adminUp && (state === "UP" || (state === "UNKNOWN" && carrier()));
}

async function readSysfs(path: string): Promise<string | undefined> {
	try {
		return (await Bun.file(path).text()).trim();
	} catch {
		return undefined;
	}
}

/**
 * sysfs, read with the monitor's rule. Unreadable counts as operational, so a
 * read failure never sets or keeps a mark.
 */
export async function sysfsOperational(ifname: string): Promise<boolean> {
	const operstate = await readSysfs(`/sys/class/net/${ifname}/operstate`);
	if (operstate === undefined) return true;
	const carrier =
		operstate.toUpperCase() === "UNKNOWN"
			? (await readSysfs(`/sys/class/net/${ifname}/carrier`)) === "1"
			: false;
	return isRunningState(true, operstate, () => carrier);
}

type Timer = ReturnType<typeof setTimeout> | number;

export type WifiCarrierWatchDeps = {
	readonly spawn: (argv: string[]) => WatcherHandle;
	/** A Wi-Fi station interface (not a hotspot AP, not the concurrent AP). */
	readonly isWifiStation: (ifname: string) => boolean;
	/** sysfs says the link is operational ({@link sysfsOperational}). */
	readonly isOperational: (ifname: string) => boolean | Promise<boolean>;
	/**
	 * Set or clear a mark. `readmitted`: the mark clears because the link is
	 * back (not because its netdev went or the watch stopped).
	 */
	readonly setLost: (
		ifname: string,
		lost: boolean,
		ifindex?: number,
		readmitted?: boolean,
	) => void;
	readonly setDown: (ifname: string, down: boolean, ifindex?: number) => void;
	/**
	 * The interface holds every address its bond row lists, bindable, right
	 * now (`kernel-addresses.ts`). A marked radio is readmitted only then.
	 */
	readonly rowAddressesHeld?: (ifname: string) => boolean;
	/**
	 * The netdev under `ifname` now: `false` when sysfs says it is gone, its
	 * ifindex when readable, `undefined` when unreadable. Lets the periodic
	 * check retire a track whose deletion line was lost.
	 */
	readonly netdevNow?: (ifname: string) => number | false | undefined;
	readonly now: () => number;
	readonly setTimeout: (callback: () => void, ms: number) => Timer;
	readonly clearTimeout: (timer: Timer) => void;
};

/** What the supplicant last said about one interface. */
type SupplicantWord = {
	state: string | undefined;
	/** The reason of the disconnection since the last completed association. */
	reason: number | undefined;
	/** Counts unbroken runs of no-AP states, so a break is seen. */
	noApSpell: number;
};

type LinkTrack = {
	ifindex: number;
	/** Counts edges, so an async sysfs answer only acts on the edge it was asked for. */
	edges: number;
	running: boolean | undefined;
	downSince: number | undefined;
	hold: Timer | undefined;
	settle: Timer | undefined;
	marked: boolean;
	/**
	 * Set when the child died: the next child's first line, or the restart's
	 * sysfs reading, whichever lands first, re-arms what the exit cancelled.
	 */
	resync: boolean;
	/** The mark was set on the supplicant's word, before the hold ran out. */
	early: boolean;
};

export class WifiCarrierWatch {
	#wanted = false;
	#handle: WatcherHandle | undefined;
	#restartTimer: Timer | undefined;
	#markCheck: Timer | undefined;
	#restartDelayMs = RESTART_MIN_MS;
	readonly #links = new Map<string, LinkTrack>();
	/** The supplicant's last reported state per interface, while its feed is up. */
	readonly #supplicant = new Map<string, SupplicantWord>();
	/** When a radio last came back from an early mark. */
	readonly #earlyReadmittedAt = new Map<string, number>();

	constructor(private readonly deps: WifiCarrierWatchDeps) {}

	get running(): boolean {
		return this.#handle !== undefined;
	}

	start(): void {
		if (this.#wanted) return;
		this.#wanted = true;
		this.#restartDelayMs = RESTART_MIN_MS;
		this.#start();
	}

	stop(): void {
		this.#wanted = false;
		if (this.#restartTimer !== undefined) {
			this.deps.clearTimeout(this.#restartTimer);
			this.#restartTimer = undefined;
		}
		this.#forgetAll();
		this.#supplicant.clear();
		const handle = this.#handle;
		this.#handle = undefined;
		handle?.abort();
	}

	/** Act on one line of `ip -o monitor link`. Exported for the tests. */
	handleLine(line: string): void {
		if (!this.#wanted) return;
		const event = parseLinkStateLine(line);
		if (event === undefined) return;
		const { ifname, ifindex, running } = event;
		let track = this.#links.get(ifname);
		// A deleted netdev, another netdev under the name, or a name that is no
		// longer a station keeps no pending work or mark from before.
		if (
			track &&
			(event.deleted ||
				track.ifindex !== ifindex ||
				!this.deps.isWifiStation(ifname))
		) {
			this.#forget(ifname, track);
			track = undefined;
		}
		if (event.deleted || !this.deps.isWifiStation(ifname)) return;
		if (!track) {
			track = {
				ifindex,
				edges: 0,
				running: undefined,
				downSince: undefined,
				hold: undefined,
				settle: undefined,
				marked: false,
				resync: false,
				early: false,
			};
			this.#links.set(ifname, track);
			this.#armMarkCheck();
		}
		// The new child's first word on a link after a restart stands, even a
		// repeat: it re-arms the hold or settle the exit cancelled.
		if (track.resync) {
			track.resync = false;
			if (track.running === running) {
				// Fences every sysfs answer asked before this line.
				track.edges++;
				if (running) this.#onCarrierUp(ifname, track);
				else this.#onCarrierDown(ifname, track);
				return;
			}
		}
		// Wireless events, statistics and flag changes that keep the state
		// repeat the same line: only an edge does anything.
		if (track.running === running) return;
		this.#applyEdge(ifname, track, running);
	}

	#applyEdge(ifname: string, track: LinkTrack, running: boolean): void {
		track.running = running;
		track.edges++;
		this.deps.setDown(ifname, !running, track.ifindex);
		if (running) this.#onCarrierUp(ifname, track);
		else this.#onCarrierDown(ifname, track);
	}

	#onCarrierDown(ifname: string, track: LinkTrack): void {
		if (track.settle !== undefined) {
			this.deps.clearTimeout(track.settle);
			track.settle = undefined;
		}
		track.downSince = this.deps.now();
		this.#armMarkCheck();
		if (track.marked || track.hold !== undefined) return;
		track.hold = this.deps.setTimeout(() => {
			track.hold = undefined;
			this.#confirmAndMark(ifname, track, false);
		}, CARRIER_LOSS_HOLD_MS);
		// The supplicant may have reported the loss before the kernel's line.
		this.#maybeMarkEarly(ifname, track);
	}

	/**
	 * Feed one wpa_supplicant `State` for `ifname` (`undefined`: the
	 * supplicant no longer has the interface). A down station whose
	 * supplicant reports no AP after a disconnect that means the AP is gone
	 * ({@link EARLY_MARK_REASONS}) is marked without waiting for the rest of
	 * the hold.
	 */
	noteSupplicantState(ifname: string, state: string | undefined): void {
		if (!this.#wanted || ifname === "") return;
		if (state === undefined) {
			this.#supplicant.delete(ifname);
			return;
		}
		const word: SupplicantWord = this.#supplicant.get(ifname) ?? {
			state: undefined,
			reason: undefined,
			noApSpell: 0,
		};
		const wasNoAp =
			word.state !== undefined && SUPPLICANT_NO_AP_STATES.has(word.state);
		// Each unbroken run of no-AP states is one spell.
		if (SUPPLICANT_NO_AP_STATES.has(state) && !wasNoAp) word.noApSpell++;
		word.state = state;
		// A reason belongs to the disconnection it came with: an association
		// that completed ends it.
		if (state === "completed") word.reason = undefined;
		this.#supplicant.set(ifname, word);
		const track = this.#links.get(ifname);
		if (track) this.#maybeMarkEarly(ifname, track);
	}

	/**
	 * The supplicant's `DisconnectReason` for `ifname`, as it signalled it
	 * (negative: generated locally). Kept until the next completed
	 * association, so an old disconnection never vouches for a new one.
	 */
	noteSupplicantDisconnectReason(ifname: string, reason: number): void {
		if (!this.#wanted || ifname === "" || !Number.isInteger(reason)) return;
		const word = this.#supplicant.get(ifname);
		if (!word) {
			this.#supplicant.set(ifname, {
				state: undefined,
				reason,
				noApSpell: 0,
			});
			return;
		}
		word.reason = reason;
		const track = this.#links.get(ifname);
		if (track) this.#maybeMarkEarly(ifname, track);
	}

	/** The supplicant feed lost the bus or the supplicant: nothing is known. */
	forgetSupplicantStates(): void {
		this.#supplicant.clear();
	}

	/** The supplicant says the AP is gone: no AP now, after such a reason. */
	#apGone(ifname: string): SupplicantWord | undefined {
		const word = this.#supplicant.get(ifname);
		if (
			word?.state === undefined ||
			!SUPPLICANT_NO_AP_STATES.has(word.state) ||
			word.reason === undefined ||
			!EARLY_MARK_REASONS.has(word.reason)
		)
			return undefined;
		return word;
	}

	#maybeMarkEarly(ifname: string, track: LinkTrack): void {
		if (track.running !== false || track.marked || track.hold === undefined)
			return;
		const word = this.#apGone(ifname);
		if (!word) return;
		const readmitted = this.#earlyReadmittedAt.get(ifname);
		if (
			readmitted !== undefined &&
			this.deps.now() - readmitted < EARLY_MARK_QUIET_MS
		) {
			logger.debug("Wi-Fi station lost its AP again soon after; holding", {
				ifname,
				state: word.state,
			});
			return;
		}
		this.deps.clearTimeout(track.hold);
		track.hold = undefined;
		this.#confirmAndMark(ifname, track, { word, spell: word.noApSpell });
	}

	#confirmAndMark(
		ifname: string,
		track: LinkTrack,
		early: { readonly word: SupplicantWord; readonly spell: number } | false,
	): void {
		if (!this.#wanted || track.running !== false) return;
		if (!this.deps.isWifiStation(ifname)) return;
		// The monitor said down; the kernel must still agree. If it does
		// not, a line was lost: take the kernel's word for the state.
		const edges = track.edges;
		this.#withOperational(ifname, (operational) => {
			if (!this.#current(ifname, track) || track.edges !== edges) return;
			if (track.running !== false || track.marked) return;
			if (operational) {
				this.#markRunning(ifname, track);
				return;
			}
			// The supplicant must still say what it said, without a break
			// (a retry, a feed reset, a new owner) while sysfs answered; else
			// the hold decides again, for the time it had left.
			if (
				early &&
				(this.#apGone(ifname) !== early.word ||
					early.word.noApSpell !== early.spell)
			) {
				this.#rearmHold(ifname, track);
				return;
			}
			this.#setMark(ifname, track, early !== false);
		});
	}

	#rearmHold(ifname: string, track: LinkTrack): void {
		if (track.hold !== undefined) return;
		const downFor = this.deps.now() - (track.downSince ?? this.deps.now());
		track.hold = this.deps.setTimeout(
			() => {
				track.hold = undefined;
				this.#confirmAndMark(ifname, track, false);
			},
			Math.max(0, CARRIER_LOSS_HOLD_MS - downFor),
		);
	}

	#setMark(ifname: string, track: LinkTrack, early: boolean): void {
		track.marked = true;
		track.early = early;
		logger.info("Wi-Fi station lost its carrier; leaving it out of the bond", {
			ifname,
			down_ms: this.deps.now() - (track.downSince ?? this.deps.now()),
			...(early
				? {
						supplicant: this.#supplicant.get(ifname)?.state,
						reason: this.#supplicant.get(ifname)?.reason,
					}
				: {}),
		});
		this.deps.setLost(ifname, true, track.ifindex);
		this.#armMarkCheck();
	}

	/** The track is still the one this watch follows for `ifname`. */
	#current(ifname: string, track: LinkTrack): boolean {
		return this.#wanted && this.#links.get(ifname) === track;
	}

	/** A sync answer (tests) is applied at once, an async one when it lands. */
	#withOperational(
		ifname: string,
		apply: (operational: boolean) => void,
	): void {
		let answer: boolean | Promise<boolean>;
		try {
			answer = this.deps.isOperational(ifname);
		} catch {
			answer = true;
		}
		if (typeof answer === "boolean") apply(answer);
		else void answer.then(apply, () => apply(true));
	}

	#onCarrierUp(ifname: string, track: LinkTrack): void {
		if (track.hold !== undefined) {
			this.deps.clearTimeout(track.hold);
			track.hold = undefined;
			logger.debug("Wi-Fi station carrier returned within the hold", {
				ifname,
				down_ms: this.deps.now() - (track.downSince ?? this.deps.now()),
			});
		}
		track.downSince = undefined;
		if (!track.marked || track.settle !== undefined) return;
		this.#armSettle(ifname, track, READMIT_SETTLE_MS, false);
	}

	/** Readmit once the carrier has settled and the radio has an address. */
	#armSettle(
		ifname: string,
		track: LinkTrack,
		ms: number,
		waited: boolean,
	): void {
		track.settle = this.deps.setTimeout(() => {
			track.settle = undefined;
			if (!this.#current(ifname, track) || track.running !== true) return;
			if (!track.marked) return;
			if (!this.#addressesHeld(ifname)) {
				if (!waited)
					logger.debug("Wi-Fi station is back without its address; waiting", {
						ifname,
					});
				this.#armSettle(ifname, track, READMIT_ADDRESS_RETRY_MS, true);
				return;
			}
			// The kernel must still say the link is up: a down edge may have
			// been missed (no child was reading).
			const edges = track.edges;
			this.#withOperational(ifname, (operational) => {
				if (!this.#current(ifname, track) || track.edges !== edges) return;
				if (track.running !== true || !track.marked) return;
				if (!operational) {
					this.#applyEdge(ifname, track, false);
					return;
				}
				// Another netdev may hold the name by now: retired, not readmitted.
				const now = this.deps.netdevNow?.(ifname);
				if (now === false || (now !== undefined && now !== track.ifindex)) {
					this.#forget(ifname, track);
					return;
				}
				// The address may have gone while sysfs answered.
				if (!this.#addressesHeld(ifname)) {
					this.#armSettle(ifname, track, READMIT_ADDRESS_RETRY_MS, true);
					return;
				}
				logger.info("Wi-Fi station carrier is back; returning it to the bond", {
					ifname,
				});
				this.#unmark(ifname, track, true);
			});
		}, ms);
	}

	/**
	 * The child died: no timer decides while nobody reads the links. Holds
	 * and settles are cancelled; marks and down states stay, and a marked
	 * link counts as down, so only the 5 s check (which asks sysfs) can
	 * readmit it meanwhile. {@link #reconcile} picks every track up again
	 * when the next child runs.
	 */
	#suspend(): void {
		for (const [ifname, track] of this.#links) {
			if (track.hold !== undefined) this.deps.clearTimeout(track.hold);
			if (track.settle !== undefined) this.deps.clearTimeout(track.settle);
			track.hold = undefined;
			track.settle = undefined;
			// A pending sysfs answer belongs to the dead child's edge.
			track.edges++;
			track.resync = true;
			if (track.marked && track.running !== false) {
				track.running = false;
				track.downSince ??= this.deps.now();
				this.deps.setDown(ifname, true, track.ifindex);
			}
		}
		this.#armMarkCheck();
	}

	/**
	 * A new child runs: each track takes the kernel's state now, through the
	 * usual edge rules. A link that is down gets a fresh hold (or the early
	 * path); a marked link that is up goes through the settle. A line from
	 * the new child that lands first wins.
	 */
	#reconcile(): void {
		for (const [ifname, track] of [...this.#links]) {
			// Another netdev under the name now: retired, never readmitted.
			const now = this.deps.netdevNow?.(ifname);
			if (now === false || (now !== undefined && now !== track.ifindex)) {
				this.#forget(ifname, track);
				continue;
			}
			const edges = track.edges;
			this.#withOperational(ifname, (operational) => {
				if (!this.#current(ifname, track) || track.edges !== edges) return;
				// The new child spoke for the link first: its line stands.
				if (!track.resync) return;
				track.resync = false;
				if (!this.deps.isWifiStation(ifname)) return;
				if (track.running !== operational) {
					this.#applyEdge(ifname, track, operational);
					return;
				}
				if (operational) this.#onCarrierUp(ifname, track);
				else this.#onCarrierDown(ifname, track);
			});
		}
	}

	/** Unknown or unreadable counts as held, as before the check existed. */
	#addressesHeld(ifname: string): boolean {
		if (!this.deps.rowAddressesHeld) return true;
		try {
			return this.deps.rowAddressesHeld(ifname);
		} catch {
			return true;
		}
	}

	/** The kernel reports the link operational although no up line came. */
	#markRunning(ifname: string, track: LinkTrack): void {
		track.running = true;
		track.edges++;
		track.downSince = undefined;
		this.deps.setDown(ifname, false);
	}

	#unmark(ifname: string, track: LinkTrack, readmitted = false): void {
		if (!track.marked) return;
		track.marked = false;
		if (track.early) this.#earlyReadmittedAt.set(ifname, this.deps.now());
		track.early = false;
		this.deps.setLost(ifname, false, undefined, readmitted);
	}

	/**
	 * Every mark is checked against sysfs, so no lost line can strand one, and
	 * every down or marked track against the netdev, so a lost deletion line
	 * leaves nothing behind. Runs while any track exists (a few stats per
	 * radio every 5 s).
	 */
	#armMarkCheck(): void {
		if (this.#markCheck !== undefined) return;
		this.#markCheck = this.deps.setTimeout(() => {
			this.#markCheck = undefined;
			if (!this.#wanted) return;
			let anyLeft = false;
			for (const [ifname, track] of [...this.#links]) {
				// A netdev that went without its deletion line keeps no track.
				const now = this.deps.netdevNow?.(ifname);
				if (now === false || (now !== undefined && now !== track.ifindex)) {
					this.#forget(ifname, track);
					continue;
				}
				anyLeft = true;
				if (!track.marked) continue;
				// An up line was seen: its settle decides, not this check.
				if (track.running !== false) continue;
				const edges = track.edges;
				const clear = (needsAddress: boolean) => {
					if (!this.#current(ifname, track) || track.edges !== edges) return;
					if (track.running !== false) return;
					// Back without an address: the next check looks again.
					if (needsAddress && !this.#addressesHeld(ifname)) return;
					// Another netdev may hold the name by now: retired, not counted.
					const now = this.deps.netdevNow?.(ifname);
					if (now === false || (now !== undefined && now !== track.ifindex)) {
						this.#forget(ifname, track);
						return;
					}
					logger.info("Wi-Fi carrier mark cleared by the sysfs check", {
						ifname,
					});
					// A station back up is a readmission; one that stopped being
					// a station is not.
					this.#unmark(ifname, track, needsAddress);
					// The up line was lost: the next down line is a real edge.
					this.#markRunning(ifname, track);
				};
				if (!this.deps.isWifiStation(ifname)) clear(false);
				else
					this.#withOperational(ifname, (operational) => {
						if (operational) clear(true);
					});
			}
			if (anyLeft) this.#armMarkCheck();
		}, MARK_CHECK_MS);
	}

	/** A deleted or replaced netdev, or a stop: its mark goes, no readmission. */
	#forget(ifname: string, track: LinkTrack): void {
		// The netdev went or changed: its quiet window too.
		track.early = false;
		this.#earlyReadmittedAt.delete(ifname);
		if (track.hold !== undefined) this.deps.clearTimeout(track.hold);
		if (track.settle !== undefined) this.deps.clearTimeout(track.settle);
		track.hold = undefined;
		track.settle = undefined;
		this.#unmark(ifname, track);
		this.deps.setDown(ifname, false);
		this.#links.delete(ifname);
	}

	#forgetAll(): void {
		for (const [ifname, track] of [...this.#links]) this.#forget(ifname, track);
		this.#earlyReadmittedAt.clear();
		if (this.#markCheck !== undefined) {
			this.deps.clearTimeout(this.#markCheck);
			this.#markCheck = undefined;
		}
	}

	#start(): void {
		if (!this.#wanted || this.#handle !== undefined) return;
		let handle: WatcherHandle;
		try {
			handle = this.deps.spawn(["ip", "-o", "monitor", "link"]);
		} catch (err) {
			logger.debug(`wifi carrier watch: spawn failed: ${err}`);
			this.#scheduleRestart(false);
			return;
		}
		this.#handle = handle;
		const startedAt = this.deps.now();
		this.#reconcile();
		void this.#read(handle).finally(() => {
			if (this.#handle !== handle) return;
			this.#handle = undefined;
			// Marks and down states stay; nothing decides until the next child
			// runs and the tracks are reconciled with sysfs. A mark is readmitted
			// only the usual way (settled, addresses back, counted).
			this.#suspend();
			this.#scheduleRestart(this.deps.now() - startedAt >= HEALTHY_CHILD_MS);
		});
	}

	async #read(handle: WatcherHandle): Promise<void> {
		const stdout = handle.proc.stdout;
		if (stdout) {
			const decoder = new TextDecoder();
			let buffer = "";
			try {
				for await (const chunk of stdout) {
					// Lines a stopped or replaced child still had buffered are not ours.
					if (this.#handle !== handle) break;
					buffer += decoder.decode(chunk, { stream: true });
					let newline = buffer.indexOf("\n");
					while (newline !== -1 && this.#handle === handle) {
						this.handleLine(buffer.slice(0, newline));
						buffer = buffer.slice(newline + 1);
						newline = buffer.indexOf("\n");
					}
					// One link line is a few hundred bytes; a longer tail is drift.
					if (buffer.length > 8_192) buffer = "";
				}
				buffer += decoder.decode();
				if (buffer.length > 0 && this.#handle === handle)
					this.handleLine(buffer);
			} catch (err) {
				logger.debug(`wifi carrier watch: stream ended: ${err}`);
			}
		}
		// A reader that stopped while the child lives would leave the watch
		// deaf with no restart: end the child so the supervisor sees an exit.
		handle.abort();
		await handle.proc.exited.catch(() => undefined);
	}

	#scheduleRestart(healthy: boolean): void {
		if (!this.#wanted || this.#restartTimer !== undefined) return;
		if (healthy) this.#restartDelayMs = RESTART_MIN_MS;
		const delay = this.#restartDelayMs;
		this.#restartDelayMs = Math.min(delay * 2, RESTART_MAX_MS);
		this.#restartTimer = this.deps.setTimeout(() => {
			this.#restartTimer = undefined;
			this.#start();
		}, delay);
	}
}

let watcher: WifiCarrierWatch | undefined;

/** Start the watcher on a device (main.ts calls it only without mocks). */
export function startWifiCarrierWatch(
	deps: Omit<
		WifiCarrierWatchDeps,
		"spawn" | "now" | "setTimeout" | "clearTimeout"
	>,
): void {
	if (watcher) return;
	watcher = new WifiCarrierWatch({
		// stdout only: an unread stderr pipe (ENOBUFS notices under netlink
		// overrun) would be buffered for the child's whole life.
		spawn: (argv) =>
			spawnWatcher(argv, {
				spawn: (cmd) =>
					Bun.spawn(cmd, {
						stdin: "ignore",
						stdout: "pipe",
						stderr: "ignore",
					}) as unknown as ManagedProcess,
			}),
		now: () => Date.now(),
		setTimeout: (callback, ms) => setTimeout(callback, ms),
		clearTimeout: (timer) => clearTimeout(timer),
		...deps,
	});
	watcher.start();
}

/** The supplicant feed's sink (`wifi-supplicant-state.ts`). */
export function noteWifiSupplicantState(
	ifname: string,
	state: string | undefined,
): void {
	watcher?.noteSupplicantState(ifname, state);
}

export function noteWifiSupplicantDisconnectReason(
	ifname: string,
	reason: number,
): void {
	watcher?.noteSupplicantDisconnectReason(ifname, reason);
}

export function forgetWifiSupplicantStates(): void {
	watcher?.forgetSupplicantStates();
}

/** Shutdown hook: kill the child with the backend and clear its marks. */
export function stopWifiCarrierWatch(): void {
	watcher?.stop();
	watcher = undefined;
}
