/*
  The kernel's link notifications mark a Wi-Fi link that lost its access
  point; they never decide bond membership.

  The parser runs against the exact line shapes `ip -o monitor link` prints for
  a station radio (associated, carrier lost while the supplicant searches,
  administratively down, deleted) and must read RUNNING the way the kernel and
  `ifconfig` do. The watcher half drives a fake child and fake timers: a carrier
  loss that outlasts the hold marks the link once (after sysfs agrees, bound to
  its ifindex), a roam-length gap or a blip marks nothing, a returned carrier
  clears the mark after the settle, a stranded mark is cleared by the sysfs
  check, a deleted or replaced netdev drops its mark, the watch never samples
  the netif rows, and only Wi-Fi station interfaces are followed. The child's lifetime is checked too:
  a dead reader is reaped, buffered lines after a stop are ignored, and only a
  child that lived resets the restart delay.
*/

import { describe, expect, test } from "bun:test";

import type {
	ManagedProcess,
	WatcherHandle,
} from "../../helpers/spawn-policy.ts";
import {
	CARRIER_LOSS_HOLD_MS,
	EARLY_MARK_QUIET_MS,
	HEALTHY_CHILD_MS,
	MARK_CHECK_MS,
	parseLinkStateLine,
	READMIT_ADDRESS_RETRY_MS,
	READMIT_SETTLE_MS,
	RESTART_MIN_MS,
	sysfsOperational,
	WifiCarrierWatch,
	type WifiCarrierWatchDeps,
} from "./wifi-carrier-watch.ts";

const TAIL =
	"mtu 1500 qdisc noqueue state %S mode DORMANT group default \\    link/ether d8:44:89:74:ef:48 brd ff:ff:ff:ff:ff:ff";

function linkLine(
	ifname: string,
	flags: string,
	state: string,
	index = 3,
): string {
	return `${index}: ${ifname}: <${flags}> ${TAIL.replace("%S", state)}`;
}

const ASSOCIATED = "BROADCAST,MULTICAST,UP,LOWER_UP";
const NO_CARRIER = "NO-CARRIER,BROADCAST,MULTICAST,UP";

describe("parseLinkStateLine", () => {
	test("an associated station is running", () => {
		expect(
			parseLinkStateLine(linkLine("wlan0", ASSOCIATED, "UP")),
		).toMatchObject({
			ifname: "wlan0",
			running: true,
		});
	});

	test("a station that lost its AP is not running", () => {
		expect(
			parseLinkStateLine(linkLine("wlxd8448974ef48", NO_CARRIER, "DOWN")),
		).toMatchObject({ ifname: "wlxd8448974ef48", running: false });
		// Carrier back, WPA handshake not finished: the supplicant has not set
		// the link up yet, so RUNNING is still clear.
		expect(
			parseLinkStateLine(linkLine("wlan0", ASSOCIATED, "DORMANT")),
		).toMatchObject({ ifname: "wlan0", running: false });
	});

	test("UNKNOWN counts as running only with the carrier", () => {
		expect(
			parseLinkStateLine(linkLine("wlan0", ASSOCIATED, "UNKNOWN")),
		).toMatchObject({ ifname: "wlan0", running: true });
		expect(
			parseLinkStateLine(linkLine("wlan0", NO_CARRIER, "UNKNOWN")),
		).toMatchObject({ ifname: "wlan0", running: false });
	});

	test("an administratively down or deleted link is not running", () => {
		expect(
			parseLinkStateLine(linkLine("wlan0", "BROADCAST,MULTICAST", "DOWN")),
		).toMatchObject({ ifname: "wlan0", running: false });
		expect(
			parseLinkStateLine(
				`Deleted ${linkLine("wlan1", "BROADCAST,MULTICAST", "DOWN", 7)}`,
			),
		).toMatchObject({
			ifname: "wlan1",
			running: false,
			deleted: true,
			ifindex: 7,
		});
	});

	test("accepts a peer suffix and a bracketed object prefix", () => {
		expect(
			parseLinkStateLine(`[LINK]${linkLine("wlan0", ASSOCIATED, "UP")}`),
		).toMatchObject({ ifname: "wlan0", running: true });
		expect(
			parseLinkStateLine(
				"5: veth1@if4: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default",
			),
		).toMatchObject({ ifname: "veth1", running: true });
	});

	test("ignores lines that are not link state", () => {
		for (const line of [
			"",
			"    link/ether d8:44:89:74:ef:48 brd ff:ff:ff:ff:ff:ff",
			"3: wlan0    inet 192.168.178.20/24 brd 192.168.178.255 scope global dynamic wlan0",
			"Deleted 192.168.178.0/24 dev wlan0 proto kernel scope link",
			"3: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500",
		]) {
			expect(parseLinkStateLine(line)).toBeUndefined();
		}
	});
});

type Scheduled = {
	callback: () => void;
	at: number;
	ms: number;
	cleared: boolean;
};

type Child = {
	push: (text: string) => void;
	end: () => void;
	fail: () => void;
	aborted: () => boolean;
};

function harness(options: { stations?: string[] } = {}) {
	const stations = options.stations ?? ["wlan0", "wlan1"];
	const carrier = new Map<string, boolean>();
	let clock = 0;
	const scheduled: Scheduled[] = [];
	const spawned: string[][] = [];
	const marks: Array<[string, boolean]> = [];
	const markIndex = new Map<string, number | undefined>();
	const lost = new Set<string>();
	const down = new Set<string>();
	/** Interfaces that do not hold their bond row's addresses right now. */
	const noAddress = new Set<string>();
	const children: Child[] = [];

	const deps: WifiCarrierWatchDeps = {
		spawn: (argv) => {
			spawned.push(argv);
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			const stdout = new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				},
			});
			let exit!: (code: number) => void;
			const exited = new Promise<number>((resolve) => {
				exit = resolve;
			});
			let aborted = false;
			let exitCode: number | null = null;
			const proc: ManagedProcess = {
				stdout,
				stderr: null,
				exited,
				get exitCode() {
					return exitCode;
				},
				signalCode: null,
				kill: () => undefined,
			} as ManagedProcess;
			const end = () => {
				try {
					controller.close();
				} catch {
					/* already closed */
				}
				exitCode = 0;
				exit(0);
			};
			children.push({
				push: (text) => controller.enqueue(new TextEncoder().encode(text)),
				end,
				// The stream errors while the child itself keeps running.
				fail: () => controller.error(new Error("read failed")),
				aborted: () => aborted,
			});
			return {
				proc,
				abort: () => {
					if (aborted) return;
					aborted = true;
					exitCode = 143;
					exit(143);
				},
			} satisfies WatcherHandle;
		},
		isWifiStation: (ifname) => stations.includes(ifname),
		isOperational: (ifname) => carrier.get(ifname) !== false,
		rowAddressesHeld: (ifname) => !noAddress.has(ifname),
		setLost: (ifname, value, ifindex) => {
			marks.push([ifname, value]);
			markIndex.set(ifname, ifindex);
			if (value) lost.add(ifname);
			else lost.delete(ifname);
		},
		setDown: (ifname, value) => {
			if (value) down.add(ifname);
			else down.delete(ifname);
		},
		now: () => clock,
		setTimeout: (callback, ms) => {
			scheduled.push({ callback, at: clock + ms, ms, cleared: false });
			return scheduled.length - 1;
		},
		clearTimeout: (timer) => {
			const entry = scheduled[timer as number];
			if (entry) entry.cleared = true;
		},
	};
	/** Move the fake clock and run every timer that falls due, in order. */
	const advance = (ms: number) => {
		const until = clock + ms;
		for (;;) {
			const due = scheduled
				.filter((entry) => !entry.cleared && entry.at <= until)
				.sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			due.cleared = true;
			clock = due.at;
			due.callback();
		}
		clock = until;
	};
	const flush = async () => {
		for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
	};
	const watch = new WifiCarrierWatch(deps);
	/** The kernel changes a link's carrier and the monitor prints the edge. */
	const edge = (
		ifname: string,
		up: boolean,
		state = up ? "UP" : "DORMANT",
		index = 3,
	) => {
		carrier.set(ifname, up);
		watch.handleLine(
			linkLine(ifname, up ? ASSOCIATED : NO_CARRIER, state, index),
		);
	};
	return {
		deps,
		watch,
		stations,
		carrier,
		spawned,
		marks,
		markIndex,
		lost,
		down,
		noAddress,
		children,
		advance,
		flush,
		edge,
		pending: () => scheduled.filter((entry) => !entry.cleared),
		/** Pending holds and settles: everything but the periodic sweep. */
		work: () =>
			scheduled.filter((entry) => !entry.cleared && entry.ms !== MARK_CHECK_MS),
	};
}

describe("WifiCarrierWatch marks", () => {
	test("spawns the link monitor once and stops it", () => {
		const h = harness();
		h.watch.start();
		h.watch.start();
		expect(h.spawned).toEqual([["ip", "-o", "monitor", "link"]]);
		expect(h.watch.running).toBe(true);
		h.watch.stop();
		expect(h.children[0]?.aborted()).toBe(true);
		expect(h.watch.running).toBe(false);
	});

	test("a carrier loss that outlasts the hold marks the link once", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		// Repeated lines while the radio searches change nothing.
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.marks).toEqual([]);
		h.advance(1);
		expect(h.marks).toEqual([["wlan0", true]]);
		expect(h.markIndex.get("wlan0")).toBe(3);
		expect(h.down.has("wlan0")).toBe(true);
		h.advance(3 * MARK_CHECK_MS);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("the carrier back clears the mark after the settle", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS + 1_500);
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS - 1);
		expect(h.lost.has("wlan0")).toBe(true);
		h.advance(1);
		expect(h.marks).toEqual([
			["wlan0", true],
			["wlan0", false],
		]);
		expect(h.down.has("wlan0")).toBe(false);
		h.watch.stop();
	});

	test("a carrier lost again during the settle keeps the mark", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS / 2);
		h.edge("wlan0", false);
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		h.watch.stop();
	});

	test("a carrier back within the hold marks nothing", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		// Twenty roam-length gaps: authentication, association and handshake
		// with the next AP, each shorter than the hold.
		for (let roam = 0; roam < 20; roam++) {
			h.edge("wlan0", false);
			h.advance(CARRIER_LOSS_HOLD_MS - 50);
			h.edge("wlan0", true, "DORMANT");
			h.advance(20);
			h.edge("wlan0", true);
			h.advance(1_000);
		}
		expect(h.marks).toEqual([]);
		expect(h.work()).toEqual([]);
		h.watch.stop();
	});

	test("a flapping carrier never stays down for the hold", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		for (let i = 0; i < 50; i++) {
			h.edge("wlan0", false);
			h.advance(100);
			h.edge("wlan0", true);
			h.advance(100);
		}
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("one radio's timers never act on another radio", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan1", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS - 50);
		// wlan1 starts a short roam just before wlan0's hold expires.
		h.edge("wlan1", false);
		h.advance(50);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.advance(100);
		h.edge("wlan1", true);
		h.advance(10_000);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("sysfs must agree before a mark is set", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		// The monitor said down, but the kernel reports the link up.
		h.carrier.set("wlan0", true);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.marks).toEqual([]);
		expect(h.down.has("wlan0")).toBe(false);
		// The kernel's state was taken: the next real loss is an edge again.
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("the sysfs check leaves a settling radio to its settle", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		// The carrier returns 50 ms before the check is due.
		h.advance(MARK_CHECK_MS - 50);
		h.edge("wlan0", true);
		h.advance(50);
		expect(h.lost.has("wlan0")).toBe(true);
		// It drops again inside the settle: the mark was never cleared.
		h.advance(50);
		h.edge("wlan0", false);
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("an async sysfs answer is applied when it lands, and only if still current", async () => {
		const h = harness();
		let answer!: (value: boolean) => void;
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: () =>
				new Promise<boolean>((resolve) => {
					answer = resolve;
				}),
		});
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.marks).toEqual([]);
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		// A late answer for a radio that is back again changes nothing.
		watch.handleLine(
			`Deleted ${linkLine("wlan1", "BROADCAST,MULTICAST", "DOWN")}`,
		);
		watch.handleLine(linkLine("wlan1", ASSOCIATED, "UP", 4));
		watch.handleLine(linkLine("wlan1", NO_CARRIER, "DORMANT", 4));
		h.advance(CARRIER_LOSS_HOLD_MS);
		watch.handleLine(linkLine("wlan1", ASSOCIATED, "UP", 4));
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		watch.stop();
	});

	test("a late sysfs answer never acts on a newer edge", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: () =>
				new Promise<boolean>((resolve) => {
					answers.push(resolve);
				}),
		});
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		// While the first hold's read is in flight: back up, then down again.
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		answers[0]?.(false);
		await h.flush();
		// The second loss has not outlasted its own hold yet.
		expect(h.marks).toEqual([]);
		h.advance(CARRIER_LOSS_HOLD_MS);
		answers[1]?.(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		// A periodic check's late "up" for the old edge does not clear a newer loss.
		h.advance(MARK_CHECK_MS);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		answers[2]?.(true);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		watch.stop();
	});

	test("a mark whose carrier-up line was lost is cleared by the sysfs check", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		// The radio re-associates but no line reaches the watch.
		h.carrier.set("wlan0", true);
		h.advance(MARK_CHECK_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(h.work()).toEqual([]);
		// A second loss after the recovered line is still seen and marked.
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		h.watch.stop();
	});

	test("a deleted netdev drops its mark at once", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan1", true);
		h.edge("wlan1", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan1")).toBe(true);
		h.watch.handleLine(
			`Deleted ${linkLine("wlan1", "BROADCAST,MULTICAST", "DOWN")}`,
		);
		expect(h.lost.has("wlan1")).toBe(false);
		expect(h.down.has("wlan1")).toBe(false);
		// The sysfs check finds nothing left to check and lapses.
		h.advance(MARK_CHECK_MS);
		expect(h.pending()).toEqual([]);
		h.watch.stop();
	});

	test("a netdev gone without its deletion line leaves no track behind", () => {
		const h = harness();
		const present = new Map<string, number | false>([["wlan1", 3]]);
		const watch = new WifiCarrierWatch({
			...h.deps,
			netdevNow: (ifname) => present.get(ifname),
		});
		watch.start();
		watch.handleLine(linkLine("wlan1", ASSOCIATED, "UP"));
		h.carrier.set("wlan1", false);
		watch.handleLine(linkLine("wlan1", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan1")).toBe(true);
		// The USB radio is unplugged; the monitor's deletion line never comes.
		present.set("wlan1", false);
		h.advance(MARK_CHECK_MS);
		expect(h.lost.has("wlan1")).toBe(false);
		expect(h.down.has("wlan1")).toBe(false);
		h.advance(MARK_CHECK_MS);
		expect(h.pending()).toEqual([]);
		watch.stop();
	});

	test("an up track whose netdev went without a deletion line is retired too", () => {
		const h = harness();
		const present = new Map<string, number | false>([["wlan1", 3]]);
		const watch = new WifiCarrierWatch({
			...h.deps,
			netdevNow: (ifname) => present.get(ifname),
		});
		watch.start();
		watch.handleLine(linkLine("wlan1", ASSOCIATED, "UP"));
		// An up track alone arms the sweep.
		expect(h.pending().filter((t) => t.ms === MARK_CHECK_MS)).toHaveLength(1);
		present.set("wlan1", false);
		h.advance(MARK_CHECK_MS);
		// Nothing is tracked any more, so the sweep stops.
		h.advance(MARK_CHECK_MS);
		expect(h.pending()).toEqual([]);
		watch.stop();
	});

	test("another netdev under the name does not inherit the mark", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan1", true, "UP", 7);
		h.edge("wlan1", false, "DORMANT", 7);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.markIndex.get("wlan1")).toBe(7);
		// A replugged radio appears under the same name with a new ifindex.
		h.edge("wlan1", false, "DOWN", 9);
		expect(h.lost.has("wlan1")).toBe(false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.markIndex.get("wlan1")).toBe(9);
		h.watch.stop();
	});

	test("an up edge without a mark schedules nothing", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan1", false);
		h.edge("wlan1", true);
		h.advance(10_000);
		expect(h.marks).toEqual([]);
		expect(h.work()).toEqual([]);
		h.watch.stop();
	});

	test("cellular, Ethernet and hotspot interfaces are never followed", () => {
		const h = harness({ stations: ["wlan0"] });
		h.watch.start();
		for (const ifname of ["wwan0", "eth0", "usb0", "ap0", "wl-test"]) {
			h.watch.handleLine(linkLine(ifname, ASSOCIATED, "UP", 9));
			h.watch.handleLine(linkLine(ifname, NO_CARRIER, "DOWN", 9));
		}
		h.advance(10_000);
		expect(h.marks).toEqual([]);
		expect(h.pending()).toEqual([]);
		h.watch.stop();
	});

	test("a station reclassified as a hotspot during the hold is not marked", () => {
		const h = harness({ stations: ["wlan0"] });
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		// No further line arrives before the hold expires.
		h.stations.length = 0;
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("a marked station that turns into a hotspot loses its mark", () => {
		const h = harness({ stations: ["wlan0"] });
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.stations.length = 0;
		h.edge("wlan0", true);
		expect(h.marks).toEqual([
			["wlan0", true],
			["wlan0", false],
		]);
		h.watch.stop();
	});

	test("stopping clears every mark", () => {
		const h = harness();
		h.watch.start();
		for (const name of ["wlan0", "wlan1"]) {
			h.edge(name, true);
			h.edge(name, false);
		}
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect([...h.lost].sort()).toEqual(["wlan0", "wlan1"]);
		h.watch.stop();
		expect(h.lost.size).toBe(0);
		expect(h.pending()).toEqual([]);
	});
});

/*
  The supplicant tells a lost access point from a roam. Measured on rtw89 and
  rtw88 (T3U Plus) against an AP switched off: the kernel drops the carrier,
  and wpa_supplicant reports `disconnected` with reason 3 (the AP is leaving)
  80-150 ms later, then `scanning`. A forced roam starts `authenticating` with
  the next AP about a millisecond before the carrier drops and never reports
  `disconnected`; its carrier is back after 0.41-0.95 s.
*/
type Harness = ReturnType<typeof harness>;

/** The supplicant reports a disconnection: the state, then its reason (the feed's order). */
function disconnected(h: Harness, ifname: string, reason?: number): void {
	h.watch.noteSupplicantState(ifname, "disconnected");
	if (reason !== undefined)
		h.watch.noteSupplicantDisconnectReason(ifname, reason);
}

describe("WifiCarrierWatch and the supplicant's state", () => {
	test("an AP that leaves marks a down link at once", () => {
		const h = harness();
		h.watch.start();
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(120);
		expect(h.marks).toEqual([]);
		disconnected(h, "wlan0", 3);
		expect(h.marks).toEqual([["wlan0", true]]);
		expect(h.markIndex.get("wlan0")).toBe(3);
		// The hold it replaced never fires a second mark.
		h.watch.noteSupplicantState("wlan0", "scanning");
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("the reason arriving after the state still marks at once", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.watch.noteSupplicantState("wlan0", "disconnected");
		expect(h.marks).toEqual([]);
		h.watch.noteSupplicantDisconnectReason("wlan0", 3);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("a beacon loss keeps the hold, so a fade that recovers marks nothing", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", -4);
		h.watch.noteSupplicantState("wlan0", "scanning");
		h.advance(500);
		h.watch.noteSupplicantState("wlan0", "authenticating");
		h.advance(300);
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("a loss reported before the kernel's line marks on the carrier edge", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		disconnected(h, "wlan0", 3);
		h.watch.noteSupplicantState("wlan0", "scanning");
		expect(h.marks).toEqual([]);
		h.edge("wlan0", false);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("a roam keeps the hold, so a carrier back within it marks nothing", () => {
		const h = harness();
		h.watch.start();
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		for (let roam = 0; roam < 12; roam++) {
			h.watch.noteSupplicantState("wlan0", "authenticating");
			h.edge("wlan0", false);
			h.advance(400);
			h.watch.noteSupplicantState("wlan0", "associating");
			h.watch.noteSupplicantState("wlan0", "associated");
			h.advance(500);
			h.watch.noteSupplicantState("wlan0", "completed");
			h.edge("wlan0", true);
			h.advance(5_000);
		}
		expect(h.marks).toEqual([]);
		expect(h.work()).toEqual([]);
		h.watch.stop();
	});

	test("a pass through disconnected into a retry keeps the hold", () => {
		for (const reason of [undefined, -3, 15, -15, 1, 2, -4, 4]) {
			const h = harness();
			h.watch.start();
			h.edge("wlan0", true);
			// A rejected PMKID, a failed handshake or NetworkManager
			// reconnecting: disconnected for a while, then joined again.
			h.watch.noteSupplicantState("wlan0", "authenticating");
			h.edge("wlan0", false);
			h.advance(200);
			disconnected(h, "wlan0", reason);
			h.watch.noteSupplicantState("wlan0", "scanning");
			h.advance(300);
			h.watch.noteSupplicantState("wlan0", "authenticating");
			h.advance(300);
			h.watch.noteSupplicantState("wlan0", "completed");
			h.edge("wlan0", true);
			h.advance(CARRIER_LOSS_HOLD_MS * 2);
			expect(h.marks).toEqual([]);
			expect(h.work()).toEqual([]);
			h.watch.stop();
		}
	});

	test("a reason from an earlier disconnection never vouches for a later one", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		disconnected(h, "wlan0", 3);
		h.watch.noteSupplicantState("wlan0", "completed");
		// Later: a roam that fails into disconnected brings no new reason.
		h.watch.noteSupplicantState("wlan0", "authenticating");
		h.edge("wlan0", false);
		h.watch.noteSupplicantState("wlan0", "disconnected");
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.marks).toEqual([]);
		h.advance(1);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("a disconnect on a link whose carrier is up marks nothing", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		disconnected(h, "wlan0", 3);
		disconnected(h, "wlan1", 3);
		h.advance(CARRIER_LOSS_HOLD_MS * 3);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("sysfs must agree before an early mark", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		// The up line was lost: the kernel already reports the link operational.
		h.carrier.set("wlan0", true);
		disconnected(h, "wlan0", 3);
		expect(h.marks).toEqual([]);
		expect(h.down.has("wlan0")).toBe(false);
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	function asyncSysfs(h: Harness) {
		const answers: Array<(value: boolean) => void> = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: () =>
				new Promise<boolean>((resolve) => {
					answers.push(resolve);
				}),
		});
		return { watch, answer: (value: boolean) => answers.shift()?.(value) };
	}

	test("a feed reset while sysfs answers hands the loss back to the hold", async () => {
		const h = harness();
		const { watch, answer } = asyncSysfs(h);
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(100);
		watch.noteSupplicantState("wlan0", "disconnected");
		watch.noteSupplicantDisconnectReason("wlan0", 3);
		// The bus drops, and a new owner's census says scanning (no reason).
		watch.forgetSupplicantStates();
		watch.noteSupplicantState("wlan0", "scanning");
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([]);
		// The hold runs out where it would have without the supplicant.
		h.advance(CARRIER_LOSS_HOLD_MS - 100 - 1);
		expect(h.marks).toEqual([]);
		h.advance(1);
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		watch.stop();
	});

	test("moving on from disconnected to scanning while sysfs answers keeps the early mark", async () => {
		const h = harness();
		const { watch, answer } = asyncSysfs(h);
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		watch.noteSupplicantState("wlan0", "disconnected");
		watch.noteSupplicantDisconnectReason("wlan0", 3);
		watch.noteSupplicantState("wlan0", "scanning");
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		watch.stop();
	});

	test("a break in the supplicant's word while sysfs answers hands the loss back to the hold", async () => {
		const h = harness();
		const { watch, answer } = asyncSysfs(h);
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		watch.noteSupplicantState("wlan0", "disconnected");
		watch.noteSupplicantDisconnectReason("wlan0", 3);
		// A retry starts and fails again before sysfs answers.
		watch.noteSupplicantState("wlan0", "authenticating");
		watch.noteSupplicantState("wlan0", "scanning");
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([]);
		h.advance(CARRIER_LOSS_HOLD_MS);
		answer(false);
		await h.flush();
		expect(h.marks).toEqual([["wlan0", true]]);
		watch.stop();
	});

	test("a link readmitted from an early mark waits the hold on its next loss", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		// An AP that leaves, and the station joins another one shortly after.
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.advance(300);
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS);
		expect(h.marks).toEqual([
			["wlan0", true],
			["wlan0", false],
		]);
		// Sent away again ten seconds later: no early mark, and back within
		// the hold, nothing at all.
		h.advance(10_000);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		h.advance(500);
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toHaveLength(2);
		// A real loss inside the quiet window is still marked after the hold.
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.marks).toHaveLength(2);
		h.advance(1);
		expect(h.marks.at(-1)).toEqual(["wlan0", true]);
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS);
		// Quiet long enough: the next loss is marked early again.
		h.advance(EARLY_MARK_QUIET_MS);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		expect(h.marks.at(-1)).toEqual(["wlan0", true]);
		expect(h.marks).toHaveLength(5);
		h.watch.stop();
	});

	test("the quiet window is per radio", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan1", true, "UP", 4);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS);
		h.edge("wlan1", false, "DORMANT", 4);
		disconnected(h, "wlan1", 3);
		expect(h.marks.at(-1)).toEqual(["wlan1", true]);
		h.watch.stop();
	});

	test("a replaced netdev starts without the old one's quiet window", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		h.watch.noteSupplicantState("wlan0", "completed");
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS);
		expect(h.marks).toHaveLength(2);
		// Readmitted from an early mark, then replugged under the same name.
		h.edge("wlan0", true, "UP", 9);
		h.advance(5_000);
		h.edge("wlan0", false, "DORMANT", 9);
		disconnected(h, "wlan0", 3);
		expect(h.marks.at(-1)).toEqual(["wlan0", true]);
		expect(h.marks).toHaveLength(3);
		h.watch.stop();
	});

	test("a replaced netdev's mark going is no readmission", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		disconnected(h, "wlan0", 3);
		expect(h.marks).toEqual([["wlan0", true]]);
		// Replugged under the same name: a new netdev, loses its AP soon after.
		h.edge("wlan0", true, "UP", 9);
		h.advance(5_000);
		h.edge("wlan0", false, "DORMANT", 9);
		expect(h.marks).toEqual([
			["wlan0", true],
			["wlan0", false],
			["wlan0", true],
		]);
		h.watch.stop();
	});

	test("without the supplicant's word the hold applies", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		disconnected(h, "wlan0", 3);
		h.watch.forgetSupplicantStates();
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.marks).toEqual([]);
		h.advance(1);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("an interface the supplicant dropped has no state", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		disconnected(h, "wlan0", 3);
		h.watch.noteSupplicantState("wlan0", undefined);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("an interface that is not a station is never marked early", () => {
		const h = harness({ stations: ["wlan0"] });
		h.watch.start();
		disconnected(h, "ap0", 3);
		h.edge("ap0", true);
		h.edge("ap0", false);
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("states fed while stopped are ignored", () => {
		const h = harness();
		disconnected(h, "wlan0", 3);
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});
});

describe("WifiCarrierWatch readmission needs an address", () => {
	test("a radio back without its row's addresses stays out until it holds them", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		// Associated again; the address is gone for the moment (DHCP).
		h.noAddress.add("wlan0");
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS + READMIT_ADDRESS_RETRY_MS * 4);
		expect(h.lost.has("wlan0")).toBe(true);
		h.noAddress.delete("wlan0");
		h.advance(READMIT_ADDRESS_RETRY_MS);
		expect(h.marks).toEqual([
			["wlan0", true],
			["wlan0", false],
		]);
		expect(h.work()).toEqual([]);
		h.watch.stop();
	});

	test("waiting for the address ends with the carrier lost again", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.noAddress.add("wlan0");
		h.edge("wlan0", true);
		h.advance(READMIT_SETTLE_MS + READMIT_ADDRESS_RETRY_MS);
		h.edge("wlan0", false);
		h.noAddress.delete("wlan0");
		h.advance(READMIT_ADDRESS_RETRY_MS * 4);
		expect(h.lost.has("wlan0")).toBe(true);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("the sysfs check clears a lost up line's mark only with an address", () => {
		const h = harness();
		h.watch.start();
		h.edge("wlan0", true);
		h.edge("wlan0", false);
		h.advance(CARRIER_LOSS_HOLD_MS);
		// The up line is lost; the kernel reports the link up, address gone.
		h.carrier.set("wlan0", true);
		h.noAddress.add("wlan0");
		h.advance(MARK_CHECK_MS * 2);
		expect(h.lost.has("wlan0")).toBe(true);
		h.noAddress.delete("wlan0");
		h.advance(MARK_CHECK_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		h.watch.stop();
	});
});

describe("WifiCarrierWatch child lifetime", () => {
	test("reads lines across chunk boundaries from the child", async () => {
		const h = harness();
		h.watch.start();
		const child = h.children[0];
		if (!child) throw new Error("no child");
		h.carrier.set("wlan0", false);
		const down = `${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`;
		child.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n${down.slice(0, 20)}`);
		child.push(down.slice(20));
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.marks).toEqual([["wlan0", true]]);
		h.watch.stop();
	});

	test("lines a stopped child still had buffered arm nothing", async () => {
		const h = harness();
		h.watch.start();
		const child = h.children[0];
		if (!child) throw new Error("no child");
		h.watch.stop();
		h.carrier.set("wlan0", false);
		child.push(
			`${linkLine("wlan0", ASSOCIATED, "UP")}\n${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`,
		);
		await h.flush();
		expect(h.pending()).toEqual([]);
		h.advance(10_000);
		expect(h.marks).toEqual([]);
	});

	test("a reader that fails while the child lives is reaped and restarted", async () => {
		const h = harness();
		h.watch.start();
		const child = h.children[0];
		if (!child) throw new Error("no child");
		child.fail();
		await h.flush();
		expect(child.aborted()).toBe(true);
		expect(h.watch.running).toBe(false);
		h.advance(RESTART_MIN_MS);
		expect(h.spawned).toHaveLength(2);
		expect(h.watch.running).toBe(true);
		h.watch.stop();
	});

	/** A watch whose clears record whether they count as a readmission. */
	function counting(h: ReturnType<typeof harness>) {
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		return { watch, cleared };
	}

	test("a dead child keeps its marks; the next child's up line readmits, counted", async () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		h.carrier.set("wlan0", false);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		first.push(`${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		first.end();
		await h.flush();
		// Still out: the radio may be down, or back without its address.
		expect(h.lost.has("wlan0")).toBe(true);
		expect(cleared).toEqual([]);
		h.advance(RESTART_MIN_MS);
		const second = h.children[1];
		if (!second) throw new Error("no second child");
		// Back, but its address is not yet.
		h.noAddress.add("wlan0");
		h.carrier.set("wlan0", true);
		second.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		h.advance(READMIT_SETTLE_MS + READMIT_ADDRESS_RETRY_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		h.noAddress.delete("wlan0");
		h.advance(READMIT_ADDRESS_RETRY_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	/** Start a watch, mark wlan0 through the first child and return it. */
	async function markedThenDead(
		h: ReturnType<typeof harness>,
		watch: WifiCarrierWatch,
	) {
		watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		h.carrier.set("wlan0", false);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		first.push(`${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		return first;
	}

	test("no hold decides while no child reads; the next child gives a down radio a fresh hold", async () => {
		const h = harness();
		h.watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		first.push(`${linkLine("wlan1", ASSOCIATED, "UP", 4)}\n`);
		await h.flush();
		h.carrier.set("wlan1", false);
		first.push(`${linkLine("wlan1", NO_CARRIER, "DORMANT", 4)}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS / 2);
		first.end();
		await h.flush();
		// Still down, so no survivor for another radio's mark, and not marked.
		expect(h.down.has("wlan1")).toBe(true);
		h.advance(RESTART_MIN_MS - 1);
		expect(h.lost.has("wlan1")).toBe(false);
		h.advance(1);
		expect(h.spawned).toHaveLength(2);
		// Still down when the next child runs: a fresh hold.
		h.advance(CARRIER_LOSS_HOLD_MS - 1);
		expect(h.lost.has("wlan1")).toBe(false);
		h.advance(1);
		expect(h.lost.has("wlan1")).toBe(true);
		h.watch.stop();
	});

	test("two short losses around a dead child mark nothing", async () => {
		const h = harness();
		h.watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		first.push(`${linkLine("wlan1", ASSOCIATED, "UP", 4)}\n`);
		await h.flush();
		h.carrier.set("wlan1", false);
		first.push(`${linkLine("wlan1", NO_CARRIER, "DORMANT", 4)}\n`);
		await h.flush();
		h.advance(300);
		first.end();
		await h.flush();
		h.advance(200);
		h.carrier.set("wlan1", true);
		h.advance(600);
		// A second roam starts just before the next child runs.
		h.carrier.set("wlan1", false);
		h.advance(RESTART_MIN_MS - 800);
		expect(h.spawned).toHaveLength(2);
		h.advance(300);
		h.carrier.set("wlan1", true);
		h.children[1]?.push(`${linkLine("wlan1", ASSOCIATED, "UP", 4)}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS * 2);
		expect(h.marks).toEqual([]);
		h.watch.stop();
	});

	test("a dead child cancels a settle; a radio down again by the next child stays out, uncounted", async () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		const first = await markedThenDead(h, watch);
		h.carrier.set("wlan0", true);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		h.advance(READMIT_SETTLE_MS / 2);
		first.end();
		await h.flush();
		// Down again while no child reads.
		h.carrier.set("wlan0", false);
		h.advance(RESTART_MIN_MS + READMIT_SETTLE_MS * 4);
		expect(h.lost.has("wlan0")).toBe(true);
		expect(cleared).toEqual([]);
		watch.stop();
	});

	test("a dead child cancels a settle; a radio still up is readmitted after the next child's settle", async () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		const first = await markedThenDead(h, watch);
		h.carrier.set("wlan0", true);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		h.advance(READMIT_SETTLE_MS / 2);
		first.end();
		await h.flush();
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		h.advance(RESTART_MIN_MS - READMIT_SETTLE_MS);
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	test("a dead child during the address wait: the next child readmits once the address is back, counted", async () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		const first = await markedThenDead(h, watch);
		h.noAddress.add("wlan0");
		h.carrier.set("wlan0", true);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		h.advance(READMIT_SETTLE_MS + READMIT_ADDRESS_RETRY_MS);
		first.end();
		await h.flush();
		h.noAddress.delete("wlan0");
		h.advance(RESTART_MIN_MS + READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	test("while no child can be started, the sysfs check readmits a settling radio", async () => {
		const h = harness();
		let spawns = 0;
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			spawn: (argv) => {
				spawns++;
				if (spawns > 1) throw new Error("spawn failed");
				return h.deps.spawn(argv);
			},
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		const first = await markedThenDead(h, watch);
		h.carrier.set("wlan0", true);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		first.end();
		await h.flush();
		h.advance(MARK_CHECK_MS);
		expect(spawns).toBeGreaterThan(1);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	test("a reconcile answer is overruled by the new child's line, even a repeated one", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		let asyncSysfs = false;
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: (ifname) =>
				asyncSysfs
					? new Promise<boolean>((resolve) => answers.push(resolve))
					: h.deps.isOperational(ifname),
		});
		watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		first.push(`${linkLine("wlan1", ASSOCIATED, "UP", 4)}\n`);
		h.carrier.set("wlan1", false);
		first.push(`${linkLine("wlan1", NO_CARRIER, "DORMANT", 4)}\n`);
		await h.flush();
		first.end();
		await h.flush();
		asyncSysfs = true;
		h.advance(RESTART_MIN_MS);
		// The new child reports it down before the reconcile's answer (up) lands.
		h.children[1]?.push(`${linkLine("wlan1", NO_CARRIER, "DORMANT", 4)}\n`);
		await h.flush();
		for (const answer of answers.splice(0)) answer(true);
		await h.flush();
		expect(h.down.has("wlan1")).toBe(true);
		// The repeated line re-armed the hold the exit cancelled.
		h.advance(CARRIER_LOSS_HOLD_MS);
		for (const answer of answers.splice(0)) answer(false);
		await h.flush();
		expect(h.lost.has("wlan1")).toBe(true);
		watch.stop();
	});

	test("after a restart, the new child's up line readmits a marked radio through its settle", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		let asyncSysfs = false;
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: (ifname) =>
				asyncSysfs
					? new Promise<boolean>((resolve) => answers.push(resolve))
					: h.deps.isOperational(ifname),
		});
		const first = await markedThenDead(h, watch);
		h.carrier.set("wlan0", true);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		first.end();
		await h.flush();
		asyncSysfs = true;
		h.advance(RESTART_MIN_MS);
		// The exit treated it as down; the new child's line says up (an edge).
		h.children[1]?.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		await h.flush();
		for (const answer of answers.splice(0)) answer(true);
		await h.flush();
		h.advance(READMIT_SETTLE_MS);
		for (const answer of answers.splice(0)) answer(true);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(false);
		watch.stop();
	});

	test("a repeated down line after a restart fences a late sysfs-check answer", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		let asyncSysfs = false;
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: (ifname) =>
				asyncSysfs
					? new Promise<boolean>((resolve) => answers.push(resolve))
					: h.deps.isOperational(ifname),
		});
		const first = await markedThenDead(h, watch);
		first.end();
		await h.flush();
		asyncSysfs = true;
		// The restart's reading and the 5 s check both ask sysfs; the link is up
		// when they ask, down again when the new child speaks.
		h.advance(MARK_CHECK_MS);
		h.children.at(-1)?.push(`${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`);
		await h.flush();
		for (const answer of answers.splice(0)) answer(true);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(true);
		expect(h.down.has("wlan0")).toBe(true);
		watch.stop();
	});

	test("the sysfs check retires a netdev another one replaced while sysfs answered", async () => {
		const h = harness();
		let index = 3;
		const answers: Array<(value: boolean) => void> = [];
		let asyncSysfs = false;
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			netdevNow: () => index,
			isOperational: (ifname) =>
				asyncSysfs
					? new Promise<boolean>((resolve) => answers.push(resolve))
					: h.deps.isOperational(ifname),
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		watch.start();
		h.carrier.set("wlan0", false);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		asyncSysfs = true;
		h.advance(MARK_CHECK_MS);
		index = 9;
		for (const answer of answers.splice(0)) answer(true);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([false]);
		watch.stop();
	});

	test("the settle retires a netdev another one replaced meanwhile", async () => {
		const h = harness();
		let index = 3;
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			netdevNow: () => index,
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		watch.start();
		h.carrier.set("wlan0", false);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.carrier.set("wlan0", true);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		index = 9;
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([false]);
		watch.stop();
	});

	test("a netdev replaced while no child ran is retired at the restart, not readmitted", async () => {
		const h = harness();
		let index = 3;
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			netdevNow: () => index,
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		await markedThenDead(h, watch);
		h.children[0]?.end();
		await h.flush();
		// Replaced by another netdev under the name, which is up.
		index = 9;
		h.carrier.set("wlan0", true);
		h.advance(RESTART_MIN_MS + READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([false]);
		watch.stop();
	});

	test("a hold's sysfs answer that lands after the child died marks nothing", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: () =>
				new Promise<boolean>((resolve) => answers.push(resolve)),
		});
		watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		first.push(`${linkLine("wlan1", ASSOCIATED, "UP", 4)}\n`);
		first.push(`${linkLine("wlan1", NO_CARRIER, "DORMANT", 4)}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS);
		// The hold asked sysfs; the child dies before the answer.
		first.end();
		await h.flush();
		answers.shift()?.(false);
		await h.flush();
		expect(h.lost.has("wlan1")).toBe(false);
		watch.stop();
	});

	test("the settle re-checks the addresses after sysfs answers", async () => {
		const h = harness();
		const answers: Array<(value: boolean) => void> = [];
		const cleared: boolean[] = [];
		const watch = new WifiCarrierWatch({
			...h.deps,
			isOperational: () =>
				new Promise<boolean>((resolve) => answers.push(resolve)),
			setLost: (ifname, value, ifindex, back) => {
				h.deps.setLost(ifname, value, ifindex);
				if (!value) cleared.push(back === true);
			},
		});
		watch.start();
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		answers.shift()?.(false);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(true);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		h.advance(READMIT_SETTLE_MS);
		// DHCP drops the address while sysfs answers.
		h.noAddress.add("wlan0");
		answers.shift()?.(true);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(true);
		expect(cleared).toEqual([]);
		h.noAddress.delete("wlan0");
		h.advance(READMIT_ADDRESS_RETRY_MS);
		answers.shift()?.(true);
		await h.flush();
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	test("the settle asks sysfs: a missed down line keeps the mark", () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		watch.start();
		h.carrier.set("wlan0", false);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.carrier.set("wlan0", true);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		// Down again, and its line is lost.
		h.carrier.set("wlan0", false);
		h.advance(READMIT_SETTLE_MS);
		expect(h.lost.has("wlan0")).toBe(true);
		expect(h.down.has("wlan0")).toBe(true);
		expect(cleared).toEqual([]);
		watch.stop();
	});

	test("a dead child's mark on a link already back is readmitted by the sysfs check", async () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		watch.start();
		const first = h.children[0];
		if (!first) throw new Error("no child");
		h.carrier.set("wlan0", false);
		first.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
		first.push(`${linkLine("wlan0", NO_CARRIER, "DORMANT")}\n`);
		await h.flush();
		h.advance(CARRIER_LOSS_HOLD_MS);
		// It comes back while no child is reading.
		first.end();
		await h.flush();
		h.carrier.set("wlan0", true);
		h.advance(MARK_CHECK_MS);
		expect(h.lost.has("wlan0")).toBe(false);
		expect(cleared).toEqual([true]);
		watch.stop();
	});

	test("the sysfs check counts a station that is back, not one that stopped being a station", () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		watch.start();
		h.carrier.set("wlan0", false);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		// The up line was lost.
		h.carrier.set("wlan0", true);
		h.advance(MARK_CHECK_MS);
		expect(cleared).toEqual([true]);
		// wlan1 is marked, then becomes a hotspot.
		h.carrier.set("wlan1", false);
		watch.handleLine(linkLine("wlan1", ASSOCIATED, "UP", 4));
		watch.handleLine(linkLine("wlan1", NO_CARRIER, "DORMANT", 4));
		h.advance(CARRIER_LOSS_HOLD_MS);
		h.stations.splice(h.stations.indexOf("wlan1"), 1);
		h.advance(MARK_CHECK_MS);
		expect(cleared).toEqual([true, false]);
		watch.stop();
	});

	test("a stop clears marks without counting a readmission", () => {
		const h = harness();
		const { watch, cleared } = counting(h);
		watch.start();
		h.carrier.set("wlan0", false);
		watch.handleLine(linkLine("wlan0", ASSOCIATED, "UP"));
		watch.handleLine(linkLine("wlan0", NO_CARRIER, "DORMANT"));
		h.advance(CARRIER_LOSS_HOLD_MS);
		watch.stop();
		expect(cleared).toEqual([false]);
	});

	test("a dead child restarts with a growing delay", async () => {
		const h = harness();
		h.watch.start();
		h.children[0]?.end();
		await h.flush();
		expect(h.watch.running).toBe(false);
		h.advance(RESTART_MIN_MS);
		expect(h.spawned).toHaveLength(2);
		h.children[1]?.end();
		await h.flush();
		h.advance(RESTART_MIN_MS);
		expect(h.spawned).toHaveLength(2);
		h.advance(RESTART_MIN_MS);
		expect(h.spawned).toHaveLength(3);
		h.watch.stop();
	});

	test("a child that prints and dies does not reset the restart delay", async () => {
		const h = harness();
		h.watch.start();
		for (let k = 0; k < 4; k++) {
			const child = h.children[k];
			if (!child) throw new Error(`no child ${k}`);
			child.push(`${linkLine("wlan0", ASSOCIATED, "UP")}\n`);
			await h.flush();
			child.end();
			await h.flush();
			// 1 s, 2 s, 4 s, 8 s: output alone is no proof of health.
			h.advance(RESTART_MIN_MS * 2 ** k - 1);
			expect(h.spawned).toHaveLength(k + 1);
			h.advance(1);
			expect(h.spawned).toHaveLength(k + 2);
		}
		h.watch.stop();
	});

	test("a child that lived resets the restart delay", async () => {
		const h = harness();
		h.watch.start();
		h.children[0]?.end();
		await h.flush();
		h.advance(RESTART_MIN_MS);
		h.advance(HEALTHY_CHILD_MS);
		h.children[1]?.end();
		await h.flush();
		h.advance(RESTART_MIN_MS);
		expect(h.spawned).toHaveLength(3);
		h.watch.stop();
	});

	test("a spawn failure retries later instead of throwing", () => {
		const h = harness();
		let calls = 0;
		const watch = new WifiCarrierWatch({
			...h.deps,
			spawn: (argv) => {
				calls++;
				if (calls === 1) throw new Error("ENOENT ip");
				return h.deps.spawn(argv);
			},
		});
		expect(() => watch.start()).not.toThrow();
		expect(watch.running).toBe(false);
		h.advance(RESTART_MIN_MS);
		expect(watch.running).toBe(true);
		watch.stop();
	});

	test("sysfs that cannot be read never sets a mark", async () => {
		expect(await sysfsOperational("osb-no-such-netdev0")).toBe(true);
	});
});
