import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { variant } from "@ceralive/modem-control/transport";

import {
	type Settings,
	userData,
	withBssid,
	withUserData,
} from "../../../tests/helpers/nm-v1-model.ts";
import { Box, type Iface, O, X, Y } from "../../../tests/helpers/steer-box.ts";
import { ID } from "../../../tests/helpers/steer-rig.ts";
import type { SteerStatus, UNSTEERABLE } from "./steer-coordinator.ts";

let boxes: Box[] = [];
const keep = (b: Box): Box => {
	boxes.push(b);
	return b;
};

afterEach(() => {
	for (const b of boxes) b.verify();
	boxes = [];
});

/** Another writer changes something that is not ours. */
const withOther = (s: Settings) =>
	withUserData(s, new Map(userData(s)).set("other", "1"));

const start = (at0 = O, at1 = O) => keep(new Box(at0, at1));
const split = async () => keep(await Box.split());

/** Streaming, split, and a minute of reports. */
async function carrying(): Promise<Box> {
	const b = await split();
	b.startStream();
	await b.run(75_000);
	b.lines.length = 0;
	return b;
}

const radioOf = (s: SteerStatus, ifname: string) =>
	s.radios.find((r) => r.ifname === ifname);

describe("the level as a whole", () => {
	test("with no stream, a shared pair is split and both are locked", async () => {
		const b = start();
		await b.run(8_000);
		expect(b.sent).toEqual(["split lock", "split move"]);
		expect(b.places).toEqual([
			[O, O],
			[X, X],
		]);
		expect(b.status).toMatchObject({ waiting: null, open: [], scans: 0 });
		expect(b.status.radios.map((r) => r.lock)).toEqual(["owned", "owned"]);
		// And then it stays quiet.
		b.lines.length = 0;
		await b.run(60_000);
		expect(b.lines).toEqual([]);
	});

	test("radios already apart are locked where they are", async () => {
		const b = start(O, Y);
		await b.run(8_000);
		expect(b.sent).toEqual(["hold lock", "hold lock"]);
		expect(b.places).toEqual([
			[O, O],
			[Y, Y],
		]);
	});

	test("while streaming, the radio that carries less moves, after the first minute", async () => {
		const b = start();
		b.startStream();
		await b.run(40_000);
		expect(b.sent).toEqual([]);
		expect(b.status.notSent).toMatchObject({
			rule: "split",
			why: "first-minute",
		});
		// The same refusal every second is one line.
		expect(b.events("steer-not-sent").map((l) => l.why)).toEqual([
			"first-minute",
		]);
		await b.run(60_000);
		expect(b.sent).toEqual(["split lock", "split move"]);
		expect(b.places).toEqual([
			[O, O],
			[X, X],
		]);
		expect(b.status.notSent).toBeNull();
	});

	test("the load of the last seconds says which radio moves", async () => {
		const b = start();
		for (const l of b.links) if (l.iface !== "usb0") l.rate = 60 - l.rate;
		b.startStream();
		await b.run(100_000);
		expect(b.places).toEqual([
			[X, X],
			[O, O],
		]);
	});

	test("an access point that drops all data: the radio is moved off it", async () => {
		const b = await carrying();
		b.dead.add(X);
		await b.run(6_000);
		expect(b.sent).toEqual(["rescue move"]);
		expect(b.places[1]).toEqual([Y, Y]);
		expect(b.status.holds).toMatchObject([{ net: "venue", bssid: X }]);
	});

	test("delivery there again releases the hold at once", async () => {
		const b = await carrying();
		b.dead.add(X);
		await b.run(6_000);
		expect(b.status.holds).toHaveLength(1);
		b.dead.delete(X);
		b.nm.operatorReapply(b.r1, (s) => withBssid(s, null));
		b.nm.selfRoam(b.r1, X);
		await b.run(3_000);
		expect(b.status.holds).toEqual([]);
	});

	test("nothing delivers on a shared access point: one radio probes another", async () => {
		const b = start();
		b.startStream();
		await b.run(20_000);
		b.dead.add(O).add("usb0");
		await b.run(8_000);
		expect(b.sent.filter((s) => s.startsWith("probe"))).toEqual([
			"probe lock",
			"probe move",
		]);
		expect(b.nm.position(b.r1)).toBe(X);
	});

	test("a link of neither radio that delivers lets a rescue lock the partner first", async () => {
		const b = start(O, X);
		b.startStream();
		await b.run(10_000);
		b.dead.add(X);
		await b.run(10_000);
		expect(b.sent).toEqual(["rescue lock", "rescue move"]);
		expect(b.places[0]).toEqual([O, O]);
		expect(b.places[1]?.[0]).toBe(Y);
	});

	test("a partner that is all there is, is not locked for a rescue", async () => {
		const b = start(O, X);
		b.links = b.links.filter((l) => l.iface !== "usb0");
		b.startStream();
		await b.run(10_000);
		b.dead.add(X);
		await b.run(10_000);
		expect(b.sent).toEqual([]);
	});

	test("a lost link frees the radio, and its access point is held", async () => {
		const b = await split();
		b.nm.linkLoss(b.r1);
		b.co.clientReason("wlan1", 3);
		await b.run(2_000);
		expect(b.sent).toEqual(["link-loss clear"]);
		expect(b.lock("wlan1")).toBeNull();
		expect(b.status.holds).toMatchObject([{ bssid: X }]);
	});

	test("a drifted radio is cleared as a repair, and locked again only by steering", async () => {
		const b = await split();
		b.nm.selfRoam(b.r1, Y);
		await b.run(8_000);
		expect(b.sent).toEqual(["drift clear", "hold lock"]);
		expect(b.places[1]).toEqual([Y, Y]);
	});

	test("the fading radio moves to a clearly better access point", async () => {
		const b = await split();
		b.air.set(X, 45);
		b.view.radios.set("wlan1", { signalDbm: -74 });
		await b.run(13_000);
		// Not within 20 s of its last move.
		expect(b.sent).toEqual([]);
		await b.run(8_000);
		expect(b.sent).toEqual(["let-go move"]);
		expect(b.places[1]).toEqual([Y, Y]);
	});

	test("a falling signal counts like a weak one", async () => {
		const b = await split();
		b.air.set(X, 60);
		b.view.radios.set("wlan1", { slopeDbPerS: -1 });
		await b.run(22_000);
		expect(b.sent).toEqual(["let-go move"]);
	});

	test("a fading lock with nowhere to go is cleared after 30 s", async () => {
		const b = await split();
		b.air.set(X, 45).set(Y, 46).set(O, 46);
		b.view.radios.set("wlan1", { signalDbm: -74 });
		await b.run(34_000);
		expect(b.sent).toEqual([]);
		await b.run(4_000);
		expect(b.sent).toEqual(["lifetime clear"]);
	});

	test("a let-go that commits late and fails late ends with the clear at its link loss (G32)", async () => {
		const b = await split();
		await b.run(25_000);
		b.lines.length = 0;
		b.air.set(X, 45).set(O, 46);
		b.view.radios.set("wlan1", { signalDbm: -74 });
		const from = b.nm.now;
		const since = () => (b.nm.now - from) / 1000;
		// NetworkManager takes the request only 23 s later.
		b.nm.holdReapplies = true;
		b.nm.afterEach = () => {
			if (b.nm.held[0]?.call.path === b.counter.path) b.nm.releaseHeld(1);
		};
		while (b.sent.length === 0 && since() < 24) await b.run(500);
		expect(b.sent).toEqual(["let-go move"]);
		expect(since()).toBeLessThan(5 + 18);
		await b.run(23_000);
		// Due long ago, and the request may still come: nothing else goes.
		expect(since()).toBeGreaterThan(28);
		expect(b.sent).toEqual(["let-go move"]);
		b.nm.holdReapplies = false;
		b.nm.afterEach = null;
		b.nm.runRoams = () => {
			b.nm.pendingRoams.length = 0;
			b.nm.startAttempt(b.r1, Y);
		};
		b.nm.releaseHeld();
		await b.run(35_000);
		expect(b.status.open).toHaveLength(1);
		expect(b.sent).toEqual(["let-go move"]);
		b.nm.linkLoss(b.r1);
		await b.run(1_500);
		expect(b.events("steer-undo")).toMatchObject([{ cause: "link-loss" }]);
		expect(b.lock("wlan1")).toBeNull();
		expect(since()).toBeLessThan(5 + 18 + 25 + 2 + 35);
	});

	test("a partner that is gone for 30 s gives the other one free", async () => {
		const b = await split();
		b.r1.state = 30;
		await b.run(29_000);
		expect(b.sent).toEqual([]);
		await b.run(3_000);
		expect(b.sent).toEqual(["partner-gone clear"]);
		expect(b.lock("wlan0")).toBeNull();
		expect(b.status.notes).toEqual([{ net: "venue wpa-psk", note: "single" }]);
	});

	test("a scan is asked for only when a rule finds nothing fresh", async () => {
		const b = start();
		b.scanToSee = true;
		await b.run(9_000);
		expect(b.status.scans).toBeGreaterThan(0);
		const { scans } = b.status;
		expect(b.nm.scans[0]?.ssids).toEqual([new TextEncoder().encode("venue")]);
		await b.run(20_000);
		expect(b.places[1]).toEqual([X, X]);
		expect(b.status.scans).toBe(scans);
	});

	test("a minute without one does not end the asking", async () => {
		const b = start();
		b.scanToSee = true;
		b.scanHears = false;
		await b.run(90_000);
		expect(b.status.waiting).toBe("ap-age-unreadable");
		const { scans } = b.status;
		b.scanHears = true;
		await b.run(30_000);
		expect(b.status.scans).toBeGreaterThan(scans);
		expect(b.status.waiting).toBeNull();
		expect(b.places[1]).toEqual([X, X]);
	});

	test("a scan may take longer than a sighting stays fresh by itself", async () => {
		// Heard 2 s into it, told 5.1 s into it, as a connected radio does.
		const b = start();
		b.scanToSee = true;
		b.scanMs = 5_100;
		await b.run(20_000);
		expect(b.places[1]).toEqual([X, X]);
	});

	test("also one that takes longer than requests are apart", async () => {
		const b = start();
		b.scanToSee = true;
		b.scanMs = 12_800;
		await b.run(40_000);
		expect(b.places[1]).toEqual([X, X]);
	});

	test("but not than 15 s: nothing is moved on it", async () => {
		const b = start();
		b.scanToSee = true;
		b.scanMs = 17_100;
		await b.run(60_000);
		expect(b.sent.filter((x) => x.includes("move"))).toEqual([]);
	});

	test("nor on a scan that ended without hearing anything", async () => {
		const b = start();
		b.scanToSee = true;
		b.scanMs = 5_100;
		b.scanHears = false;
		await b.run(60_000);
		expect(b.status.scans).toBeGreaterThan(2);
		expect(b.sent.filter((x) => x.includes("move"))).toEqual([]);
	});

	describe("heard early in a long scan, and gone before the move", () => {
		const longScan = async () => {
			const b = start();
			b.scanToSee = true;
			b.scanMs = 5_100;
			return b;
		};
		test("out of the list: refused, and held", async () => {
			const b = await longScan();
			b.nm.afterEach = (c) => {
				const locked = b.lock("wlan0") === O;
				if (locked && c.member === "Reapply" && c.path === b.counter.path)
					b.r1.aps.splice(1);
			};
			await b.run(20_000);
			expect(b.events("steer-ended").at(-1)).toMatchObject({
				refused: "incompatible",
				ending: "not-committed",
			});
			expect(b.status.holds).toMatchObject([{ bssid: X }]);
			expect(b.places.map(([at]) => at)).toEqual([O, O]);
			expect(b.lock("wlan1")).toBeNull();
		});
		test("in the list and silent: cancelled 1 s on, where it was", async () => {
			const b = await longScan();
			let sentAt = 0;
			b.nm.afterEach = (c) => {
				if (c.member !== "Reapply" || b.lock("wlan1") !== X) return;
				sentAt ||= b.nm.now;
				b.nm.pendingRoams = [];
			};
			let clearedAt = 0;
			for (let i = 0; i < 80 && clearedAt === 0; i++) {
				await b.run(250);
				if (sentAt > 0 && b.lock("wlan1") === null) clearedAt = b.nm.now;
			}
			expect(sentAt).toBeGreaterThan(0);
			expect(clearedAt - sentAt).toBeGreaterThanOrEqual(1_000);
			expect(clearedAt - sentAt).toBeLessThanOrEqual(1_750);
			expect(b.events("steer-undo")[0]).toMatchObject({ cause: "not-started" });
			expect(b.places.map(([at]) => at)).toEqual([O, O]);
		});
	});
});

describe("why nothing is moved", () => {
	test("a NetworkManager without the change (G40)", async () => {
		const b = start();
		b.nm.patched = false;
		await b.run(8_000);
		expect(b.status.waiting).toBe("no-actuator");
		expect(b.sent).toEqual([]);
		expect(b.nm.reapplies.every((r) => r.outcome !== "ok")).toBe(true);
	});

	test("the probe is asked again until it is answered, and then not any more", async () => {
		const b = start();
		b.nm.refuse = (c) => c.member === "Reapply" && c.path !== b.counter.path;
		await b.run(2_000);
		expect(b.status.waiting).toBe("no-actuator");
		b.nm.refuse = null;
		await b.run(20_000);
		expect(b.status.waiting).toBeNull();
		const probes = b.nm.reapplies.filter((r) => r.outcome.includes("Version"));
		await b.run(30_000);
		expect(
			b.nm.reapplies.filter((r) => r.outcome.includes("Version")),
		).toHaveLength(probes.length);
	});

	test("one radio's yes says nothing about the other (G40)", async () => {
		const b = start();
		b.nm.stock.add(b.r1.path);
		await b.run(8_000);
		expect(b.status.waiting).toBeNull();
		expect(radioOf(b.status, "wlan0")?.unsteerable).toBeNull();
		expect(radioOf(b.status, "wlan1")?.unsteerable).toBe("no-actuator");
		expect(b.sent.filter((s) => s.startsWith("split"))).toEqual([]);
		expect(b.lock("wlan1")).toBeNull();
		// Every request there was the probe.
		expect(
			b.nm.calls.filter((c) => c.member === "Reapply" && c.path === b.r1.path),
		).toHaveLength(1);
		// And it is asked again by itself.
		b.nm.stock.clear();
		await b.run(20_000);
		expect(radioOf(b.status, "wlan1")?.unsteerable).toBeNull();
		expect(b.sent).toContain("split move");
	});

	test("a radio that does not answer holds the start up, and gets nothing else", async () => {
		const b = start();
		b.nm.linkLoss(b.r1);
		await b.run(8_000);
		expect(b.status.waiting).toBe("restart");
		expect(b.status.waitingFor).toBe(radioOf(b.status, "wlan1")?.id ?? "");
		expect(b.sent).toEqual([]);
		expect(
			b.nm.calls.filter((c) => c.member === "Reapply" && c.path === b.r1.path),
		).toEqual([]);
		b.nm.selfRoam(b.r1, O);
		await b.run(20_000);
		expect(b.status.waiting).toBeNull();
		expect(b.sent).toEqual(["split lock", "split move"]);
	});

	test("a build that is not qualified, and no counter connection (G50)", async () => {
		const b = start();
		b.nm.packageVersion = "1.52.1-1";
		await b.run(8_000);
		expect(b.status.waiting).toBe("nm-unqualified");
		expect(b.nm.reapplies).toEqual([]);
		const c = start();
		c.counter.state = 30;
		c.nm.actives.delete(c.counter.active ?? "");
		await c.run(8_000);
		expect(c.status.waiting).toBe("no-counter");
		expect(c.nm.reapplies).toEqual([]);
	});

	test("the counter connection going down stops it within 10 s", async () => {
		const b = await split();
		b.counter.state = 30;
		b.nm.actives.delete(b.counter.active ?? "");
		await b.run(11_000);
		expect(b.status.waiting).toBe("no-counter");
	});

	test("a sender without the fields, and no feed from the Wi-Fi client", async () => {
		const b = start();
		b.fields = false;
		b.startStream();
		await b.run(5_000);
		expect(b.status.waiting).toBe("no-sender-receipts");
		expect(b.sent).toEqual([]);
		const c = start();
		c.feed = false;
		await c.run(8_000);
		expect(c.status.waiting).toBe("no-supplicant-feed");
		expect(c.sent).toEqual([]);
		c.feed = true;
		await c.run(8_000);
		expect(c.status.waiting).toBeNull();
		expect(c.sent).toEqual(["split lock", "split move"]);
	});

	test("a block raised between the decision and the request stops it", async () => {
		const feed = start();
		const fields = start();
		const build = start();
		for (const [b, why, raise] of [
			[
				feed,
				"no-supplicant-feed",
				() => {
					feed.feed = false;
				},
			],
			[
				fields,
				"no-sender-receipts",
				() => fields.co.senderReply({ mode: "enhanced" } as never),
			],
			[
				build,
				"nm-unqualified",
				() => {
					(build.co as unknown as { blocker: string }).blocker =
						"nm-unqualified";
				},
			],
		] as const) {
			// It comes up in the tick, after everything was read.
			b.nm.afterEach = (c) => {
				if (c.member === "Reapply" && c.path === b.counter.path) raise();
			};
			await b.run(4_000);
			expect(b.sent).toEqual([]);
			const refused = b.lines.filter((l) => l.event === "steer-not-sent");
			expect(refused[0]).toMatchObject({ why });
		}
	});

	test("a repair goes all the same", async () => {
		const b = await split();
		b.feed = false;
		b.nm.selfRoam(b.r1, Y);
		await b.run(3_000);
		expect(b.status.waiting).toBe("no-supplicant-feed");
		expect(b.sent).toEqual(["drift clear"]);
	});

	test("a report that stopped coming", async () => {
		const b = start();
		b.startStream();
		await b.run(2_000);
		b.sampling = false;
		await b.run(100_000);
		expect(b.status).toMatchObject({
			waiting: "no-report",
			stream: "unavailable",
		});
		expect(b.sent).toEqual([]);
	});

	test("a list the sender never took up", async () => {
		const b = start();
		b.lists = { adoptedMs: null, pending: true };
		b.startStream();
		await b.run(80_000);
		expect(b.sent).toEqual([]);
		expect(b.status.notSent).toMatchObject({ why: "list-unadopted" });
		b.lists = { adoptedMs: 100_000, pending: true };
		await b.run(2_000);
		expect(b.status.notSent).toMatchObject({ why: "list" });
	});

	test("Wi-Fi work by a person, and the radios moved once it is over", async () => {
		const b = start();
		b.work = { quiet: true, generation: 1 };
		await b.run(8_000);
		expect(b.status.waiting).toBe("wifi-busy");
		expect(b.sent).toEqual([]);
		b.work = { quiet: false, generation: 1 };
		await b.run(8_000);
		expect(b.sent).toEqual(["split lock", "split move"]);
	});

	test("Wi-Fi work that begins between the decision and the request", async () => {
		const b = start();
		let on = true;
		b.nm.afterEach = (c) => {
			// The tick for the request is on its way.
			if (c.member === "Reapply" && c.path === b.counter.path && on) {
				on = false;
				b.work = { quiet: true, generation: 1 };
			}
		};
		await b.run(6_000);
		expect(b.sent).toEqual([]);
		expect(b.status.notSent).toMatchObject({ why: "wifi-busy" });
	});

	test("access points that are not dated any more", async () => {
		const b = start();
		b.air.set(X, null).set(Y, null);
		await b.run(5_000);
		b.air.set(O, null);
		b.r0.lastScan = BigInt(b.nm.now);
		await b.run(5_000);
		b.r0.lastScan = BigInt(b.nm.now);
		await b.run(95_000);
		expect(b.status.waiting).toBe("ap-age-unreadable");
		b.air.set(O, 80).set(X, 80);
		await b.run(8_000);
		expect(b.status.waiting).toBeNull();
		expect(b.places[1]).toEqual([X, X]);
	});

	test("NetworkManager gone, then back with no lock of ours", async () => {
		const b = await split();
		const { owner } = b.nm;
		b.nm.owner = null;
		await b.run(3_000);
		expect(b.status.waiting).toBe("radios-unreadable");
		b.nm.owner = owner;
		b.nm.restartNm();
		b.lines.length = 0;
		await b.run(60_000);
		expect(b.status.waiting).toBeNull();
		expect(b.places).toEqual([
			[O, O],
			[X, X],
		]);
	});

	test("a client that forgot a lock closes the whole box (G49)", async () => {
		const b = await split();
		b.nm.restartClientKeepingActivation(b.r1);
		await b.run(5_000);
		expect(b.status).toMatchObject({
			waiting: "lock-mismatch",
			waitingFor: "02:11:22:33:44:66#4",
		});
		expect(radioOf(b.status, "wlan1")).toMatchObject({
			lock: "fixed",
			gate: "lock-mismatch",
		});
		expect(b.sent).toEqual([]);
		b.nm.reactivate(b.r1, X);
		await b.run(8_000);
		expect(b.status.waiting).toBeNull();
		expect(b.sent).toEqual(["hold lock"]);
	});

	test("an operator's lock is left alone, and its radio is not steered", async () => {
		const b = await split();
		b.nm.operatorReapply(b.r1, (s) => withBssid(s, Y));
		b.nm.runRoams();
		await b.run(40_000);
		expect(radioOf(b.status, "wlan1")).toMatchObject({
			lock: "fixed",
			lockBssid: Y,
		});
		expect(b.lock("wlan1")).toBe(Y);
		expect(b.lock("wlan0")).toBe(O);
		expect(b.sent).toEqual([]);
	});

	test("one radio's lost link is waited for before the other is moved (G51)", async () => {
		const b = start();
		// Lost after it answered, before its first restart step.
		const step = b.co.restart.step.bind(b.co.restart);
		b.co.restart.step = () => {
			b.nm.linkLoss(b.r0);
			b.co.restart.step = step;
			return step();
		};
		await b.run(8_000);
		expect(b.status).toMatchObject({
			waiting: "roam-pending",
			waitingFor: "02:11:22:33:44:55#3",
			open: ["02:11:22:33:44:55#3"],
		});
		expect(b.events("steer-watching")).toHaveLength(1);
		expect(b.sent).toEqual([]);
		b.nm.selfRoam(b.r0, O);
		await b.run(8_000);
		expect(b.sent).toEqual(["split lock", "split move"]);
	});
});

describe("which radios may be moved", () => {
	const eap = (b: Box) => {
		const profile = b.r1.profile.map(([name, props]): Settings[number] =>
			name === "802-11-wireless-security"
				? [name, [["key-mgmt", variant("s", "wpa-eap")]]]
				: [name, props],
		);
		b.r0.profile = profile;
		b.r1.profile = profile;
		b.nm.reactivate(b.r0, O);
		b.nm.reactivate(b.r1, O);
	};

	test("not on enterprise authentication (G33)", async () => {
		const b = start();
		eap(b);
		await b.run(8_000);
		expect(b.sent).toEqual([]);
		expect(b.status.radios.map((r) => r.unsteerable)).toEqual(["eap", "eap"]);
	});

	const cases: [string, (b: Box) => void][] = [
		["hotspot", (b) => b.reserved.add("wlan1")],
		["hotspot-mode", (b) => b.view.radios.set("wlan1", { hotspotMode: true })],
		["hotspot-unknown", (b) => b.view.radios.set("wlan1", { reserved: null })],
		[
			"excluded",
			(b) => {
				b.view.radios.set("wlan1", null);
				b.view.skipped = [{ ifname: "wlan1", reason: "excluded" }];
			},
		],
		[
			"twin",
			(b) => {
				b.view.radios.set("wlan1", null);
				b.view.skipped = [{ ifname: "wlan1", reason: "twin" }];
			},
		],
		[
			"not-admitted",
			(b) => {
				b.view.radios.set("wlan1", null);
				b.view.skipped = [{ ifname: "wlan1", reason: "not-admitted" }];
			},
		],
	];
	for (const [why, set] of cases)
		test(`${why}: not steered, and a lock of ours is taken off (G25)`, async () => {
			const b = start();
			set(b);
			await b.run(8_000);
			expect(b.sent).toEqual([]);
			expect(radioOf(b.status, "wlan1")?.unsteerable).toBe(
				why as (typeof UNSTEERABLE)[number],
			);

			const c = await split();
			set(c);
			c.work = { quiet: true, generation: 1 };
			await c.run(5_000);
			expect(c.lock("wlan1")).toBe(X);
			c.work = { quiet: false, generation: 1 };
			await c.run(2_000);
			expect(c.sent).toEqual(["sweep clear"]);
			expect(c.lock("wlan1")).toBeNull();
		});

	const unknown: [string, (b: Box) => void][] = [
		[
			"it changed while it was read",
			(b) => {
				b.view.skipped = [{ ifname: "wlan1", reason: "changed-during-read" }];
			},
		],
		[
			"the list of radios is being rebuilt",
			(b) => {
				b.view.skipped = [{ ifname: "wlan1", reason: "not-admitted" }];
				b.view.publishing = true;
			},
		],
		["nothing is said about it", () => undefined],
	];
	for (const [why, set] of unknown)
		test(`${why}: nothing is steered, and its lock stays`, async () => {
			const b = start();
			b.view.radios.set("wlan1", null);
			set(b);
			await b.run(8_000);
			expect(b.sent).toEqual([]);
			expect(b.status).toMatchObject({
				waiting: "admission",
				omitted: ["02:11:22:33:44:66#4"],
			});
			const c = await split();
			c.view.radios.set("wlan1", null);
			set(c);
			await c.run(10_000);
			expect(c.sent).toEqual([]);
			expect(c.lock("wlan1")).toBe(X);
		});

	test("a radio under another's name is not the admitted one", async () => {
		const b = start();
		b.view.radios.set("wlan1", { permanentMac: "02:11:22:33:44:77" });
		await b.run(8_000);
		expect(b.sent).toEqual([]);
		expect(b.status.waiting).toBe("admission");
	});

	test("a hotspot that starts right before the request (G25)", async () => {
		const b = start();
		b.nm.afterEach = (c) => {
			// The box's clients are read for the request; the look for a
			// hotspot comes after it.
			if (c.interface === "org.freedesktop.DBus.Properties") return;
			if (c.member === "Reapply" && c.path === b.counter.path)
				b.wrong.push("a tick went out");
		};
		b.at(50, () => b.reserved.add("wlan1"));
		b.view.radios.set("wlan1", { reserved: false });
		await b.run(8_000);
		expect(b.sent).toEqual([]);
		expect(b.status.notSent).toMatchObject({ why: "reserved" });
	});

	test("a candidate's security is compared with the radio's own access point", async () => {
		const b = start();
		for (const d of [b.r0, b.r1])
			for (const a of d.aps) if (a.bssid === X) a.flags = [0, 0, 0];
		await b.run(8_000);
		expect(b.places[1]).toEqual([Y, Y]);
	});

	test("a radio whose own access point was never listed has no candidate", async () => {
		const b = start();
		for (const d of [b.r0, b.r1]) d.aps.splice(0, 1);
		await b.run(8_000);
		expect(b.places).toEqual([
			[O, null],
			[O, null],
		]);
	});

	test("what it knew of that access point still stands when the list loses it", async () => {
		const b = start(O, O);
		b.work = { quiet: true, generation: 1 };
		await b.run(4_000);
		b.work = { quiet: false, generation: 1 };
		for (const d of [b.r0, b.r1]) d.aps.splice(0, 1);
		await b.run(8_000);
		expect(b.places[1]).toEqual([X, X]);
	});

	test("two networks are two pairs", async () => {
		const b = start();
		b.r1.profile = b.r1.profile.map(([name, props]) =>
			name === "802-11-wireless-security"
				? ([name, [["key-mgmt", variant("s", "sae")]]] as const)
				: ([name, props] as const),
		);
		b.nm.reactivate(b.r1, O);
		await b.run(8_000);
		expect(b.sent).toEqual([]);
		expect(b.status.notes.map((n) => n.note)).toEqual(["single", "single"]);
	});
});

describe("the Wi-Fi client's disconnects (G16)", () => {
	test("a disconnect by the AP and one by the radio itself hold it, others do not", async () => {
		for (const [reason, held] of [
			[3, 1],
			[-3, 1],
			[-4, 1],
			[4, 0],
			[0, 0],
		] as const) {
			const b = await split();
			b.co.clientReason("wlan1", reason);
			expect(b.status.holds).toHaveLength(held);
			if (held > 0) expect(b.status.holds[0]).toMatchObject({ bssid: X });
		}
	});

	test("one from before the last association says nothing", async () => {
		const b = await split();
		b.co.clientState("wlan1", "completed");
		b.co.clientReason("wlan1", 3);
		expect(b.status.holds).toEqual([]);
		// Until a round has seen where it is now.
		await b.run(1_500);
		b.co.clientState("wlan1", "disconnected");
		b.co.clientReason("wlan1", 3);
		expect(b.status.holds).toHaveLength(1);
	});

	test("an association while the radio is being read makes that read void", async () => {
		const b = await split();
		const at = b.r1.path;
		b.nm.afterEach = (c) => {
			if (c.member === "GetAppliedConnection" && c.path === at)
				b.co.clientState("wlan1", "completed");
		};
		await b.run(1_500);
		b.co.clientReason("wlan1", 3);
		expect(b.status.holds).toEqual([]);
	});

	test("a feed that starts over forgets where the radios were", async () => {
		const b = await split();
		b.co.clientReset();
		b.co.clientReason("wlan1", 3);
		expect(b.status.holds).toEqual([]);
	});

	test("a radio that leaves because we move it does not blame its access point", async () => {
		const b = start();
		const reasons: number[] = [];
		b.nm.afterEach = (c) => {
			if (
				c.member === "Reapply" &&
				c.path === b.r1.path &&
				b.lock("wlan1") === X
			)
				b.at(100, () => {
					reasons.push(-3);
					b.co.clientReason("wlan1", -3);
				});
		};
		await b.run(8_000);
		expect(reasons).toEqual([-3]);
		expect(b.places[1]).toEqual([X, X]);
		expect(b.status.holds).toEqual([]);
	});

	test("the access point's own disconnect does, whatever is open", async () => {
		const b = start();
		b.nm.afterEach = (c) => {
			if (
				c.member === "Reapply" &&
				c.path === b.r1.path &&
				b.lock("wlan1") === X
			)
				b.at(100, () => b.co.clientReason("wlan1", 3));
		};
		await b.run(4_000);
		expect(b.status.holds).toMatchObject([{ bssid: O }]);
	});

	test("the same dead link on ten rounds is one piece of evidence", async () => {
		const b = await carrying();
		b.air.set(Y, null).set(O, null);
		b.dead.add(X);
		const times = new Set<number>();
		for (let round = 0; round < 12; round++) {
			await b.run(1_000);
			for (const h of b.co["policy"].holds.active()) times.add(h.evidenceMs);
		}
		expect(times.size).toBe(1);
		expect(b.status.holds).toMatchObject([{ bssid: X, holdMs: 10_000 }]);
	});
});

describe("the journal", () => {
	test("says when the notes change, once", async () => {
		const b = start();
		b.air.set(X, null).set(Y, null);
		for (const d of [b.r0, b.r1]) d.aps.splice(1, 2);
		await b.run(5_000);
		expect(b.events("steer-notes")).toEqual([
			{
				event: "steer-notes",
				notes: [{ net: "venue wpa-psk", note: "one-bss" }],
			},
		]);
	});

	test("a refusal is told again when it changes or after a request went out", async () => {
		const b = start();
		b.startStream();
		b.lists = { adoptedMs: null, pending: true };
		await b.run(80_000);
		expect(b.events("steer-not-sent").map((l) => l.why)).toEqual([
			"first-minute",
			"list-unadopted",
		]);
		b.lists = { adoptedMs: b.nm.now, pending: false };
		await b.run(10_000);
		expect(b.sent).toEqual(["split lock", "split move"]);
		b.lists = { adoptedMs: null, pending: true };
		b.lines.length = 0;
		b.nm.operatorReapply(b.r1, (s) => withBssid(s, null));
		await b.run(8_000);
		expect(b.events("steer-not-sent").map((l) => l.why)).toEqual([
			"list-unadopted",
		]);
	});

	test("holds nothing but text and numbers", async () => {
		const b = await carrying();
		b.dead.add(X);
		await b.run(6_000);
		b.nm.operatorReapply(b.r1, (s) => withOther(s));
		await b.run(6_000);
		expect(b.lines.length).toBeGreaterThan(3);
		for (const l of b.lines) {
			expect(JSON.parse(JSON.stringify(l))).toEqual(l);
			expect(l).not.toHaveProperty("station");
			expect(l).not.toHaveProperty("intent");
		}
		expect(JSON.parse(JSON.stringify(b.status))).toEqual(b.status);
	});

	test("an access point that had gone although it was seen just now", async () => {
		const b = await split();
		await b.run(15_000);
		b.air.set(X, 45);
		b.view.radios.set("wlan1", { signalDbm: -74 });
		// It leaves the list after the last look and before the request.
		b.nm.afterEach = (c) => {
			if (c.member === "Reapply" && c.path === b.counter.path)
				b.r1.aps.splice(
					b.r1.aps.findIndex((a) => a.bssid === Y),
					1,
				);
		};
		b.air.set(O, null);
		await b.run(8_000);
		expect(b.events("steer-ended")[0]).toMatchObject({
			refused: "incompatible",
			ending: "not-committed",
		});
		expect(b.events("stale-sighting")).toMatchObject([
			{ target: Y, radio: "02:11:22:33:44:66#4" },
		]);
		expect(b.status.holds).toMatchObject([{ bssid: Y }]);
	});

	test("a link still out after a move shows, with how long it takes", async () => {
		const b = await split();
		b.out = [{ ifname: "wlan1", slow: true }];
		expect(b.status.readmissions).toEqual([{ ifname: "wlan1", slow: true }]);
	});
});

type Dice = (n: number) => number;

/** A small seeded generator. */
function dice(seed: number): Dice {
	let s = seed;
	return (n) => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return Math.floor((s / 2 ** 32) * n);
	};
}

describe("anything in any order", () => {
	const anyIf = (d: Dice): Iface => (d(2) === 0 ? "wlan0" : "wlan1");
	const anyAp = (d: Dice): string => [O, X, Y][d(3)] ?? O;
	const actions: Record<string, (b: Box, d: Dice) => void> = {
		selfRoam: (b, d) => b.nm.selfRoam(b.dev(anyIf(d)), anyAp(d)),
		linkLoss: (b, d) => {
			const i = anyIf(d);
			b.nm.linkLoss(b.dev(i));
			b.co.clientReason(i, d(2) === 0 ? 3 : -3);
		},
		comeBack: (b, d) => {
			const i = anyIf(d);
			const r = b.dev(i);
			if (r.state !== 100) return;
			b.nm.reactivate(r, anyAp(d));
			b.co.clientState(i, "completed");
		},
		userPin: (b, d) => {
			const to = [O, X, Y, null][d(4)] ?? null;
			b.nm.operatorReapply(b.dev(anyIf(d)), (s) => withBssid(s, to));
		},
		userWork: (b) => {
			b.work = { quiet: true, generation: b.work.generation + 1 };
			b.at(5_000, () => {
				b.work = { ...b.work, quiet: false };
			});
		},
		hotspot: (b, d) => {
			const i = anyIf(d);
			if (!b.reserved.delete(i)) b.reserved.add(i);
		},
		deadAp: (b, d) => {
			const a = anyAp(d);
			if (!b.dead.delete(a)) b.dead.add(a);
		},
		hidden: (b, d) => {
			const a = anyAp(d);
			b.air.set(a, b.air.get(a) === null ? 80 : null);
		},
		strength: (b, d) => {
			b.air.set(anyAp(d), 40 + d(50));
			b.view.radios.set(anyIf(d), { signalDbm: -85 + d(40) });
		},
		stream: (b) => {
			if (b.stream.state === "idle") b.startStream();
			else b.stopStream();
		},
		sampling: (b) => {
			b.sampling = !b.sampling;
		},
		lists: (b) => {
			b.lists = b.lists.pending
				? { adoptedMs: b.nm.now, pending: false }
				: { ...b.lists, pending: true };
		},
		feed: (b) => {
			b.feed = !b.feed;
			b.co.clientReset();
		},
		clientForgets: (b, d) =>
			b.nm.restartClientKeepingActivation(b.dev(anyIf(d))),
		nmRestart: (b) => b.nm.restartNm(),
		skipped: (b) => {
			b.view.skipped =
				b.view.skipped.length > 0
					? []
					: [{ ifname: "wlan1", reason: "not-admitted" }];
			b.view.radios.set("wlan1", b.view.skipped.length > 0 ? null : {});
		},
		unplug: (b, d) => {
			const r = b.dev(anyIf(d));
			r.state = r.state === 100 ? 30 : 100;
		},
	};
	const names = Object.keys(actions);

	const seeds = Array.from({ length: 40 }, (_, i) => 7_001 + i * 977);
	for (const seed of seeds)
		test(`seed ${seed}: no request breaks a rule, and a stop leaves nothing`, async () => {
			const d = dice(seed);
			const b = start(O, d(2) === 0 ? O : X);
			const done: string[] = [];
			for (let i = 0; i < 25; i++) {
				const name = names[d(names.length)] as string;
				done.push(name);
				actions[name]?.(b, d);
				await b.run(100 + d(40) * 250);
			}
			try {
				b.verify();
			} catch (e) {
				throw new Error(`${done.join(" ")}\n${e}`);
			}
			// Everything is calm again: nothing of ours stays after a stop.
			for (const i of IF) {
				const r = b.dev(i);
				if (r.state === 100 && b.nm.position(r) === null) b.nm.reactivate(r, O);
			}
			b.work = { ...b.work, quiet: false };
			await b.run(6_000);
			await b.stop();
			const file = JSON.parse(b.ownedText ?? "{}").devices ?? {};
			for (const i of IF) {
				const r = b.dev(i);
				const ours =
					file[r.path]?.versionId === r.v.toString() &&
					file[r.path]?.activeConnection === r.active &&
					b.lock(i) !== null;
				if (ours && r.state === 100)
					expect(b.status.leftover.map((l) => l.radio).join()).toContain(
						ID[i]?.permMac.toLowerCase() ?? "?",
					);
			}
		});
});

const IF = ["wlan0", "wlan1"] as [Iface, Iface] & Iface[];

describe("starting and stopping", () => {
	test("a stop takes every lock off, and nothing is sent after it", async () => {
		const b = await split();
		await b.stop();
		expect(b.places).toEqual([
			[O, null],
			[X, null],
		]);
		expect(b.status).toMatchObject({ waiting: "stopped", leftover: [] });
		expect(b.sent).toEqual(["stop clear", "stop clear"]);
	});

	test("a lock that cannot be taken off in time is named (leftover)", async () => {
		const b = await split();
		b.nm.startAttempt(b.r1, X);
		await b.stop();
		// A roam that is under way keeps the partner's lock too.
		expect(b.status.leftover).toEqual([
			{ radio: "02:11:22:33:44:55#3", why: "attempt" },
			{ radio: "02:11:22:33:44:66#4", why: "attempt" },
		]);
		expect(b.lock("wlan1")).toBe(X);
		expect(b.ownedText).toContain(b.r1.path);
	});

	test("a lock proven after the last round's reads is named too when it cannot be read", async () => {
		const b = await split();
		b.co["ownedIds"] = [];
		b.act.sample = async () => ({ ok: false, reason: "unreadable" });
		await b.stop();
		expect(b.status.leftover.map((l) => l.why)).toEqual(["unread", "unread"]);

		// One that was taken off again is not.
		const c = await split();
		c.work = { quiet: true, generation: 1 };
		c.nm.linkLoss(c.r1);
		await c.run(2_000);
		c.nm.startAttempt(c.r1, X);
		c.nm.finishAttempt(c.r1);
		await c.run(1_000);
		expect(c.status.open).toEqual([]);
		c.co["ownedIds"] = [];
		c.act.sample = async () => ({ ok: false, reason: "unreadable" });
		await c.stop();
		expect(c.status.leftover).toEqual([
			{ radio: "02:11:22:33:44:55#3", why: "unread" },
		]);
	});

	test("a stop while a round reads: that round decides nothing", async () => {
		const b = start();
		let done: Promise<void> | null = null;
		b.nm.afterEach = (c) => {
			if (c.member !== "GetAppliedConnection" || done !== null) return;
			if (b.co.restart.closed() !== null) return;
			b.stopped = true;
			done = b.co.stop("stop", 1_700);
		};
		await b.run(8_000);
		await done;
		expect(b.sent).toEqual([]);
	});

	test("the next backend clears what was left, fences the rest, then steers", async () => {
		const a = await split();
		const b = keep(new Box(O, O, a));
		a.nm.operatorReapply(a.r0, (s) => withBssid(s, null));
		await b.run(50);
		expect(b.status.waiting).toBe("restart");
		await b.run(20_000);
		expect(b.events("steer-restart").map((l) => l.step)).toEqual([
			"fence",
			"clear",
			"done",
			"done",
		]);
		expect(b.sent[0]).toBe("restart clear");
		expect(b.status.waiting).toBeNull();
		expect(b.places).toEqual([
			[O, O],
			[X, X],
		]);
	});

	test("a radio is not judged before its restart step is done (G36)", async () => {
		const a = await split();
		a.nm.restartClientKeepingActivation(a.r1);
		const b = keep(new Box(O, O, a));
		await b.run(3_000);
		// Judged first, it would have been marked and never cleared.
		expect(b.sent).toContain("restart clear");
		expect(b.lock("wlan1")).toBeNull();
	});

	test("what an earlier backend left waits for the restart steps (G35)", async () => {
		const a = await split();
		const b = keep(new Box(O, O, a));
		const step = spyOn(b.co.sweep, "step");
		const closed = b.co.restart.closed.bind(b.co.restart);
		b.co.restart.closed = () => closed() ?? { radio: null, why: "restart" };
		await b.run(8_000);
		expect(step).not.toHaveBeenCalled();
		b.co.restart.closed = closed;
		// However long that took, it has its two minutes from then.
		await b.run(2_000);
		expect(step).toHaveBeenCalled();
		expect(b.co.sweep.passed).toBe(true);
	});

	test("what an earlier backend left waits for a roam that is still to come", async () => {
		const a = await split();
		const b = keep(new Box(O, O, a));
		const step = spyOn(b.co.sweep, "step");
		let awaiting = true;
		Object.defineProperty(b.co.gate, "awaiting", { get: () => awaiting });
		await b.run(8_000);
		expect(b.co.restart.closed()).toBeNull();
		expect(step).not.toHaveBeenCalled();
		awaiting = false;
		await b.run(2_000);
		expect(b.co.sweep.passed).toBe(true);
	});

	test("without steering, what an earlier backend left is taken off and no more", async () => {
		const a = await split();
		const b = keep(new Box(O, O, a));
		await b.run(8_000, () => b.co.sweepOnly());
		expect(b.places).toEqual([
			[O, null],
			[X, null],
		]);
		expect(b.sent).toEqual(["start-sweep clear", "start-sweep clear"]);
		const before = b.nm.reapplies.length;
		await b.run(125_000, () => b.co.sweepOnly());
		expect(b.co.sweep.over).toBe(true);
		expect(b.nm.reapplies).toHaveLength(before);
	});

	test("without steering, a lock nobody recorded stays (G27)", async () => {
		const a = await split();
		a.nm.operatorReapply(a.r1, (s) => withOther(s));
		const b = keep(new Box(O, O, a));
		await b.run(30_000, () => b.co.sweepOnly());
		expect(b.lock("wlan0")).toBeNull();
		expect(b.lock("wlan1")).toBe(X);
	});

	test("an unplugged radio that comes back starts anew", async () => {
		const b = await split();
		b.nm.restartClientKeepingActivation(b.r1);
		await b.run(2_000);
		expect(b.status.waiting).toBe("lock-mismatch");
		b.r1.state = 30;
		await b.run(2_000);
		expect(b.status.waiting).toBeNull();
		expect(b.status.radios).toHaveLength(1);
	});
});
