import { afterEach, describe, expect, test } from "bun:test";
import {
	type NmV1Model,
	userData,
	withBssid,
	withUserData,
} from "../../../tests/helpers/nm-v1-model.ts";
import {
	baseline,
	checkModels,
	moveOf,
	O,
	Rig,
	readyToMove,
	X,
	Y,
} from "../../../tests/helpers/steer-rig.ts";
import { FENCE_KEY } from "./actuator-rules.ts";

import type { SteerIntent } from "./steer-policy.ts";
import type { LookLine, RunnerRule } from "./steer-runner.ts";

afterEach(checkModels);

const NOT_SENT = {
	event: "not-sent",
	intent: null as unknown as SteerIntent,
} as const;

type Call = Parameters<NonNullable<NmV1Model["afterEach"]>>[0];

const ticksOf = (r: Rig) =>
	r.nm.reapplies.filter((x) => x.device === r.counter.path).length;

/** Once, when the next counter tick is done and before the look after it. */
function duringTick(r: Rig, run: () => void): void {
	r.nm.afterEach = (c: Call) => {
		if (c.member !== "Reapply" || c.path !== r.counter.path) return;
		r.nm.afterEach = null;
		run();
	};
}

/** Once, when the radio's request is out and not yet carried out. */
function beforeCommit(r: Rig, iface: "wlan0" | "wlan1", run: () => void): void {
	r.nm.beforeEach = (c: Call) => {
		if (c.member !== "Reapply" || c.path !== r.dev(iface).path) return;
		r.nm.beforeEach = null;
		run();
	};
}

describe("a lock", () => {
	test("goes out on the BSS the radio is on, is proven, recorded and ends settled", async () => {
		const r = new Rig();
		r.policy.moved = () => {
			throw new Error("a lock is no move");
		};
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([O]);
		expect(r.owned("wlan0")).toBe(true);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.runner.openOn).toEqual([]);
	});

	test("on a radio that roamed since the decision is not sent", async () => {
		const r = new Rig();
		const i = r.intent("hold", "lock", "wlan0", O);
		r.nm.selfRoam(r.r0, Y);
		await r.offer(i);
		expect(r.writes("wlan0")).toEqual([]);
		expect(r.why()).toEqual(["origin-moved"]);
	});

	test("with a free partner is sent, with an unsettled one is not", async () => {
		const r = new Rig();
		r.nm.linkLoss(r.r1);
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		expect(r.why()).toEqual(["partner-not-settled"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("is recorded as soon as its reply is there, not at the next read", async () => {
		// A crash in between leaves a lock that nobody knows as ours.
		const r = new Rig();
		r.stepping = false;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		expect(r.writes("wlan0")).toEqual([O]);
		expect(r.owned("wlan0")).toBe(true);
		expect(r.last("proven")).toMatchObject({ op: "lock", replyMs: 0 });
		expect(r.ended()).toEqual([]);
	});

	test("that could not be recorded is not acted on before it is", async () => {
		const r = new Rig();
		r.failOwned = true;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(2_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		expect(r.ended()).toEqual([]);
		r.failOwned = false;
		await r.run(600);
		expect(r.owned("wlan0")).toBe(true);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("the client refuses gets one clear and stays off", async () => {
		const r = new Rig();
		r.nm.clientOf(r.r0).rejectSet = true;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.at(400, () => {
			r.nm.clientOf(r.r0).rejectSet = false;
		});
		await r.run(3_000);
		expect(r.writes("wlan0")).toEqual([O, null]);
		expect(r.last("undo")?.cause).toBe("rejected");
		expect(r.ended()).toEqual(["cleared"]);
	});

	test("the client refused, and NetworkManager its clear: asked again, not closed on the mismatch", async () => {
		for (const pinned of [false, true]) {
			const r = new Rig();
			r.nm.clientOf(r.r0).rejectSet = true;
			let refused = 0;
			r.nm.refuse = (c) => {
				const no =
					c.member === "Reapply" &&
					c.path === r.r0.path &&
					r.lock("wlan0") !== null;
				if (no) refused += 1;
				return no;
			};
			await r.offer(r.intent("hold", "lock", "wlan0", O));
			await r.run(2_500);
			// Once a second at most.
			expect(refused).toBeGreaterThan(1);
			expect(refused).toBeLessThan(4);
			expect(r.ended()).toEqual([]);
			expect(r.lock("wlan0")).toBe(O);
			r.nm.refuse = null;
			r.nm.clientOf(r.r0).rejectSet = false;
			if (pinned) r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
			await r.run(3_000);
			expect(r.ended()).toEqual([pinned ? "taken-over" : "cleared"]);
			expect(r.lock("wlan0")).toBe(pinned ? Y : null);
		}
	});

	test("that moved the radio off it before the commit is cleared, never locked elsewhere", async () => {
		const r = new Rig();
		beforeCommit(r, "wlan0", () => r.nm.selfRoam(r.r0, Y));
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([O, null]);
		expect(r.last("undo")?.cause).toBe("off-target");
		expect(r.ended()).toEqual(["cleared"]);
	});
});

describe("a move", () => {
	test("from a free radio, and from one of our locks, ends settled on the target", async () => {
		for (const own of [false, true]) {
			const r = await readyToMove();
			if (own) {
				await r.locked("wlan0");
				r.round();
			}
			await r.offer(moveOf(r));
			r.at(300, () => r.nm.runRoams());
			await r.run(1_500);
			expect(r.writes("wlan0").at(-1)).toBe(X);
			expect(r.nm.position(r.r0)).toBe(X);
			expect(r.owned("wlan0")).toBe(true);
			expect(r.last("ended")).toMatchObject({ ending: "settled", at: X });
		}
	});

	test("needs its partner settled on a lock of ours", async () => {
		const free = new Rig(O, Y);
		await free.offer(moveOf(free));
		expect(free.why()).toEqual(["partner-not-locked"]);
		const pinned = new Rig(O, Y);
		pinned.nm.operatorReapply(pinned.r1, (s) => withBssid(s, Y));
		await pinned.offer(moveOf(pinned));
		expect(pinned.why()).toEqual(["partner-not-locked"]);
		for (const r of [free, pinned]) expect(r.writes("wlan0")).toEqual([]);
	});

	test("of a radio somebody else locked is not sent", async () => {
		const r = await readyToMove();
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		const before = r.writes("wlan0").length;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["not-owned"]);
		expect(r.writes("wlan0").length).toBe(before);
	});

	test("is not sent while any radio of the box is in an attempt", async () => {
		const r = await readyToMove();
		const third = r.nm.addWifi({
			iface: "wlan2",
			permMac: "02:11:22:33:44:77",
			ifindex: 5,
			aps: [O],
			at: O,
		});
		r.nm.startAttempt(third, O);
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["attempt"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("that has not started is undone 1 s after its commit, and nothing roams back", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(990);
		expect(r.writes("wlan0")).toEqual([X]);
		await r.run(20);
		expect(r.last("undo")?.cause).toBe("not-started");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.policy.holds.active()).toEqual([]);
		r.nm.runRoams();
		await r.run(600);
		expect(r.nm.position(r.r0)).toBe(O);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("that landed just before the cancel stays there, free", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(950);
		let done = false;
		beforeCommit(r, "wlan0", () => {
			done = true;
			r.nm.runRoams();
		});
		await r.run(1_200);
		expect(done).toBe(true);
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: X });
	});

	test("that started just before runs to its end, with no clear", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(900, () => r.nm.startAttempt(r.r0, X));
		r.at(30_000, () => r.nm.finishAttempt(r.r0));
		await r.run(29_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		await r.run(2_000);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("a key renewal on the old AP is not a start", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(500, () => {
			r.nm.clientOf(r.r0).state = "group_handshake";
		});
		r.at(600, () => {
			r.nm.clientOf(r.r0).state = "completed";
		});
		await r.run(1_800);
		expect(r.last("undo")?.cause).toBe("not-started");
	});

	test("that fails loses its lock at the link-loss read, and its target is held", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => r.nm.startAttempt(r.r0, X));
		r.at(700, () => r.nm.linkLoss(r.r0));
		await r.run(1_200);
		expect(r.last("undo")?.cause).toBe("link-loss");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		expect(r.policy.holds.active()).toMatchObject([{ net: "net", bssid: X }]);
		r.nm.selfRoam(r.r0, O);
		await r.run(600);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("whose attempt the kernel refused (old AP still listed) loses its lock too", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => {
			r.nm.clientOf(r.r0).state = "scanning";
		});
		await r.run(700);
		expect(r.last("undo")?.cause).toBe("link-loss");
	});

	test("whose cancel NetworkManager refuses is cancelled on a later look, never a lock of another", async () => {
		for (const pinned of [false, true]) {
			const r = await readyToMove();
			await r.offer(moveOf(r));
			let refused = 0;
			r.nm.refuse = (c) => {
				const no = c.member === "Reapply" && c.path === r.r0.path;
				if (no) refused += 1;
				return no;
			};
			await r.run(1_200);
			expect(refused).toBe(1);
			expect(r.last("undo")?.cause).toBe("not-started");
			// It changed nothing: the lock is there, and still ours.
			expect(r.writes("wlan0")).toEqual([X]);
			r.nm.refuse = null;
			if (pinned) r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
			await r.run(3_000);
			expect(r.ended()).toEqual([pinned ? "taken-over" : "cleared"]);
			expect(r.writes("wlan0")).toEqual([X, pinned ? Y : null]);
		}
	});

	test("that lands on a third AP gets one clear and its target is held", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(200, () => r.nm.selfRoam(r.r0, Y));
		await r.run(2_000);
		expect(r.last("undo")?.cause).toBe("off-target");
		expect(r.writes("wlan0")).toEqual([X, null]);
		expect(r.policy.holds.active()).toMatchObject([{ bssid: X }]);
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: Y });
	});

	test("an operator's pin during it ends it at once, and nothing more is written", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y)));
		await r.run(5_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.writes("wlan0")).toEqual([X, Y]);
	});

	test("a write that kept our marker but changed the version is taken over, never recorded", async () => {
		const r = await readyToMove();
		// An edit of the BSSID that kept `user.data`, before the first read.
		r.nm.afterEach = (call) => {
			if (call.member !== "Reapply" || call.path !== r.r0.path) return;
			r.nm.afterEach = null;
			r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
		};
		await r.offer(moveOf(r));
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([X, Y]);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("an activation elsewhere inside its tick leaves the lock unproven and untouched", async () => {
		const r = await readyToMove();
		r.nm.afterEach = (call) => {
			if (
				call.member === "GetAppliedConnection" &&
				call.path === r.counter.path &&
				r.nm.reapplies.at(-1)?.device === r.counter.path
			)
				r.nm.failedActivation();
		};
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(5_000);
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a client write around NetworkManager ends it as a mismatch, with no clear", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(300);
		r.nm.clientDirect(r.r0, null);
		await r.run(3_000);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("ends with the activation, and with a NetworkManager restart", async () => {
		for (const how of [
			(r: Rig) => r.nm.reactivate(r.r0, Y),
			(r: Rig) => r.nm.restartNm(),
			(r: Rig) => r.nm.restartClientKeepingActivation(r.r0),
		]) {
			const r = await readyToMove();
			await r.offer(moveOf(r));
			r.at(400, () => how(r));
			await r.run(1_500);
			expect(r.ended()).toEqual(["teardown"]);
			expect(r.runner.openOn).toEqual([]);
		}
	});

	test("a bus that drops out does not end it", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(300, () => {
			r.nm.transport.connected = false;
			r.nm.transport.emit("disconnected");
		});
		r.at(500, () => r.nm.runRoams());
		r.at(3_000, () => {
			r.nm.transport.connected = true;
			r.nm.transport.emit("connected");
		});
		await r.run(2_500);
		expect(r.ended()).toEqual([]);
		await r.run(2_000);
		expect(r.ended()).toEqual(["settled"]);
	});

	test("a refusal opens no operation and settles the radio for the next clear", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		// The target left NetworkManager's list.
		r.r0.aps.splice(1, 1);
		await r.offer(moveOf(r));
		await r.run(300);
		expect(r.ended()).toEqual(["not-committed"]);
		expect(r.policy.holds.active()).toMatchObject([{ net: "net", bssid: X }]);
		await r.run(2_000);
		await r.offer(r.intent("lifetime", "clear", "wlan0", null));
		await r.run(600);
		expect(r.lock("wlan0")).toBeNull();
	});

	test("waits for its target to be seen again, with one scan, and gives up after 10 s", async () => {
		const r = await readyToMove();
		r.aps.set(X, 5_000);
		await r.offer(moveOf(r));
		await r.run(1_000);
		expect(r.nm.scans.length).toBe(1);
		expect(r.writes("wlan0")).toEqual([]);
		r.aps.set(X, 100);
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([X]);
		const late = await readyToMove();
		late.aps.set(X, 5_000);
		await late.offer(moveOf(late));
		await late.run(10_600);
		expect(late.why()).toEqual(["target-stale"]);
		expect(late.nm.scans.length).toBe(1);
	});

	test("its wait for the target ends at once when it is given up", async () => {
		const wait = async (marked: boolean) => {
			const r = await readyToMove();
			r.aps.set(X, 5_000);
			if (marked) {
				r.stream = { state: "streaming", epoch: 1 };
				r.receipt = { ok: false, reason: "share" };
				r.marks.onSet = () => r.marks.withdraw();
			}
			await r.offer(moveOf(r));
			await r.run(600);
			return r;
		};
		const busy = await wait(false);
		busy.work = { quiet: false, generation: 1 };
		await busy.run(600);
		expect(busy.why()).toEqual(["wifi-busy"]);
		const lost = await wait(true);
		const before = lost.marks.renewals;
		await lost.run(1_000);
		expect(lost.marks.renewals).toBeGreaterThan(before);
		lost.marks.current = { state: "ended", reason: "survivor-lost" };
		await lost.run(600);
		expect(lost.why()).toEqual(["survivor-lost"]);
		// A clear of another pair's lock is no reason to give it up.
		const other = await wait(false);
		other.admitClear("wlan9");
		other.aps.set(X, 0);
		await other.run(600);
		expect(other.writes("wlan0")).toEqual([X]);
	});

	test("a split needs the radios on one AP, and the partner still there", async () => {
		const r = new Rig(O, O);
		await r.locked("wlan1", "split");
		r.round();
		const i = r.intent("split", "move", "wlan0", X);
		r.nm.selfRoam(r.r1, X);
		await r.offer(i);
		expect(r.why()).toEqual(["not-shared"]);
		// Splitting is for a shared AP; a plain lock never makes one.
		const s = new Rig(O, O);
		await s.offer(s.intent("hold", "lock", "wlan0", O));
		expect(s.why()).toEqual(["shared"]);
	});

	test("needs its partner on the AP it is locked to", async () => {
		const r = await readyToMove();
		r.nm.selfRoam(r.r1, O);
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["partner-not-locked"]);
	});

	test("of an activation that is over is not sent, nor beside one", async () => {
		const r = await readyToMove();
		const i = moveOf(r);
		r.nm.reactivate(r.r0, O);
		await r.offer(i);
		expect(r.why()).toEqual(["activation-changed"]);
		const s = new Rig(O, Y);
		const l = s.intent("hold", "lock", "wlan0", O);
		s.nm.reactivate(s.r1, Y);
		await s.offer(l);
		expect(s.why()).toEqual(["activation-changed"]);
	});

	test("counts from its send: the spacing, the box's operations, the landing", async () => {
		const r = await readyToMove();
		const moved: string[] = [];
		const { moved: told } = r.policy;
		r.policy.moved = (id, now) => {
			moved.push(id);
			told.call(r.policy, id, now);
		};
		let busy: boolean | null = null;
		const call = r.nm.enqueue;
		r.nm.enqueue = (m) => {
			if (m.call.member === "Reapply" && m.call.path === r.r0.path)
				queueMicrotask(() => {
					busy = r.runner.busy;
				});
			call.call(r.nm, m);
		};
		await r.offer(moveOf(r));
		expect(busy as boolean | null).toBe(true);
		expect(r.policy.spacing.allows("wlan1", "lock", r.nm.now)).toBe(false);
		expect(moved).toEqual([]);
		r.nm.runRoams();
		await r.run(600);
		expect(moved).toEqual(["wlan0"]);
	});

	test("an operator's write that beats its cancel ends it as taken over", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(990);
		beforeCommit(r, "wlan0", () =>
			r.nm.operatorReapply(r.r0, (x) => withBssid(x, Y)),
		);
		await r.run(600);
		expect(r.last("undo")?.cause).toBe("not-started");
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.lock("wlan0")).toBe(Y);
	});

	test("a reply that comes after its cancel went out says nothing about the cancel", async () => {
		const r = await readyToMove();
		r.nm.loseReply = (c) => c.member === "Reapply" && c.path === r.r0.path;
		await r.offer(moveOf(r));
		const op = [...r.runnerOps().values()][0] as never as {
			write: unknown;
			reply: unknown;
		};
		const late = Promise.withResolvers<{ kind: "refused" }>();
		const first = { reply: late.promise };
		const { follow } = r.runner as unknown as {
			follow: (o: unknown, w: unknown, now: number) => void;
		};
		follow.call(r.runner, op, first, 0);
		follow.call(r.runner, op, { reply: new Promise(() => {}) }, 0);
		late.resolve({ kind: "refused" });
		await r.flush();
		expect(op.reply).toBeNull();
	});

	test("whose activation ends before its request was handled leaves the radio free to lock", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		r.nm.reactivate(r.r0, O);
		await r.run(600);
		expect(r.ended()).toEqual(["teardown"]);
		r.round();
		r.nm.now += 25_000;
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		await r.run(600);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("a read that breaks sends nothing and says so", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			throw new Error("broken");
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["error Error: broken"]);
		expect(r.runner.preparing).toBeNull();
		// The next round decides; this does not ask for one.
		expect(r.changes).toBe(0 + r.changesBefore);
	});
});

describe("late and lost replies", () => {
	test("a reply looks at the write once, while it still waits to be proven", async () => {
		type AnyOp = { phase: string; reading: boolean };
		const looks = async (
			kind: "success" | "refused",
			before: (op: AnyOp, r: Rig) => void,
		) => {
			const r = await readyToMove();
			r.stepping = false;
			r.nm.loseReply = (c) => c.member === "Reapply" && c.path === r.r0.path;
			await r.offer(moveOf(r));
			const op = [...r.runnerOps().values()][0] as never as AnyOp;
			const late = Promise.withResolvers<{ kind: string }>();
			const runner = r.runner as unknown as {
				follow: (o: unknown, w: unknown, now: number) => void;
				commit: (o: unknown) => Promise<void>;
			};
			let n = 0;
			runner.commit = async () => {
				n++;
			};
			runner.follow(op, { reply: late.promise }, 0);
			before(op, r);
			late.resolve({ kind });
			await r.flush();
			r.runnerOps().clear();
			return n;
		};
		expect(await looks("success", () => undefined)).toBe(1);
		expect(await looks("refused", () => undefined)).toBe(0);
		expect(
			await looks("success", (op) => {
				op.phase = "confirm";
			}),
		).toBe(0);
		expect(
			await looks("success", (op) => {
				op.reading = true;
			}),
		).toBe(0);
		expect(await looks("success", (_, r) => r.runnerOps().clear())).toBe(0);
	});

	test("the read that shows our marker stands in for a late reply", async () => {
		const r = await readyToMove();
		let lost = false;
		r.nm.loseReply = (c) => {
			lost = c.member === "Reapply" && c.path === r.r0.path;
			return lost;
		};
		await r.offer(moveOf(r));
		r.at(300, () => r.nm.runRoams());
		await r.run(1_200);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.owned("wlan0")).toBe(true);
	});

	test("the cancel runs from that read", async () => {
		const r = await readyToMove();
		r.nm.loseReply = (c) => c.member === "Reapply" && c.path === r.r0.path;
		await r.offer(moveOf(r));
		await r.run(900);
		expect(r.last("undo")).toBeUndefined();
		await r.run(600);
		expect(r.last("undo")?.cause).toBe("not-started");
	});

	test("without reply or commit the fence goes at 25 s, and the request cannot happen after it", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		const held = () => r.nm.held.filter((m) => m.call.path === r.r0.path);
		// Let the tick through, hold the station's request.
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		expect(held().length).toBe(1);
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		await r.run(24_000);
		expect(r.last("fence")).toBeUndefined();
		await r.run(1_800);
		expect(r.last("fence")).toMatchObject({ count: 1 });
		expect(r.ended()).toEqual(["not-committed"]);
		r.nm.releaseHeld();
		await r.run(500);
		expect(r.lock("wlan0")).toBeNull();
		expect(userData(r.r0.applied ?? []).get(FENCE_KEY)).toHaveLength(32);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a fence on our own lock keeps it ours, so it can still be cleared", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		r.nm.afterEach = null;
		await r.run(26_000);
		expect(r.ended()).toEqual(["not-committed"]);
		expect(r.lock("wlan0")).toBe(O);
		expect(r.owned("wlan0")).toBe(true);
		await r.offer(r.intent("lifetime", "clear", "wlan0", null));
		await r.run(600);
		expect(r.lock("wlan0")).toBeNull();
	});

	test("fences repeat every 25 s, each with its own tick and nonce; another write proves nothing", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			// Only the counter's ticks get through.
			const ticks = r.nm.held.filter((m) => m.call.path === r.counter.path);
			if (c.path === r.counter.path && ticks.length > 0) {
				const rest = r.nm.held.filter((m) => m.call.path !== r.counter.path);
				r.nm.held.splice(0, r.nm.held.length, ...ticks, ...rest);
				r.nm.releaseHeld(ticks.length);
			}
		};
		await r.offer(moveOf(r));
		await r.run(52_000);
		expect(r.last("fence")).toMatchObject({ count: 2 });
		expect(r.runner.openOn).toEqual(["wlan0"]);
		const nonces = r.nm.held
			.filter((m) => m.call.path === r.r0.path)
			.map((m) =>
				userData(
					(m.call.args as unknown as [Parameters<typeof userData>[0]])[0],
				).get(FENCE_KEY),
			);
		expect(new Set(nonces).size).toBe(3);
		// An operator keeps the first fence's nonce in a write of their own.
		r.nm.operatorReapply(r.r0, (s) =>
			withUserData(
				withBssid(s, Y),
				new Map([...userData(s), [FENCE_KEY, nonces[1] ?? ""]]),
			),
		);
		await r.run(600);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.owned("wlan0")).toBe(false);
	});

	test("a request that commits after the fence was sent is proven against its own tick", async () => {
		const r = await readyToMove();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			const ticks = r.nm.held.filter((m) => m.call.path === r.counter.path);
			if (c.path === r.counter.path && ticks.length > 0) {
				const rest = r.nm.held.filter((m) => m.call.path !== r.counter.path);
				r.nm.held.splice(0, r.nm.held.length, ...ticks, ...rest);
				r.nm.releaseHeld(ticks.length);
			}
		};
		await r.offer(moveOf(r));
		await r.run(26_000);
		expect(r.last("fence")).toMatchObject({ count: 1 });
		// Only the request, then nothing of the fence.
		r.nm.releaseHeld(1);
		r.at(100, () => r.nm.runRoams());
		await r.run(1_000);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.owned("wlan0")).toBe(true);
	});
});

describe("a lost link", () => {
	test("clears our lock at once, also while another radio's operation is open", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		await r.offer(moveOf(r));
		r.nm.startAttempt(r.r0, X);
		await r.run(300);
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		expect(r.lock("wlan1")).toBeNull();
		expect([...r.runner.openOn].sort()).toEqual(["wlan0", "wlan1"]);
		r.nm.selfRoam(r.r1, O);
		r.nm.finishAttempt(r.r0);
		await r.run(600);
		expect(r.ended().sort()).toEqual(["cleared", "settled"]);
	});

	test("on somebody else's lock is only watched until the radio is back", async () => {
		const r = new Rig(O, Y);
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		const before = r.writes("wlan0").length;
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		await r.look("wlan0");
		expect(r.events.filter((e) => e.event === "watching").length).toBe(1);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		await r.run(20_000);
		expect(r.writes("wlan0").length).toBe(before);
		r.nm.selfRoam(r.r0, O);
		await r.run(600);
		expect(r.ended()).toEqual(["rejoined"]);
	});

	test("beside a lock of its partner is watched, and steering waits for both", async () => {
		const r = new Rig(O, Y);
		await r.offer(r.intent("hold", "lock", "wlan0", O));
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		await r.run(600);
		expect(r.runner.openOn).toEqual(["wlan1"]);
		await r.offer(r.intent("hold", "lock", "wlan1", Y));
		expect(r.writes("wlan1")).toEqual([]);
	});

	test("opens nothing on a radio whose lock the client does not hold", async () => {
		const r = new Rig(O, Y);
		await r.locked("wlan0");
		r.mismatched.add("wlan0");
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual([]);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("in the gap before an in-attempt retry clears too; the radio rejoins unlocked", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.nm.clientOf(r.r0).state = "disconnected";
		await r.look("wlan0");
		expect(r.lock("wlan0")).toBeNull();
		r.nm.startAttempt(r.r0, O);
		await r.run(40_000);
		expect(r.runner.openOn).toEqual(["wlan0"]);
		r.nm.finishAttempt(r.r0);
		await r.run(600);
		expect(r.ended()).toEqual(["cleared"]);
	});
});

describe("clears", () => {
	test("are recorded as such: no pair is kept, the box's spacing runs, the policy hears of it", async () => {
		const told: unknown[] = [];
		for (const lost of [false, true]) {
			const r = await readyToMove();
			r.policy.cleared = (id) => void told.push(id);
			if (lost) {
				r.nm.linkLoss(r.r1);
				await r.look("wlan1");
				r.nm.selfRoam(r.r1, Y);
			} else await r.offer(r.intent("sweep", "clear", "wlan1", null));
			expect(r.policy.spacing.allows("wlan0", "lock", r.nm.now)).toBe(false);
			await r.run(600);
			expect(r.lock("wlan1")).toBeNull();
			expect(r.owned("wlan1")).toBe(false);
			expect(r.last("ended")?.from?.bssid ?? null).toBe(lost ? null : Y);
		}
		expect(told).toEqual(["wlan1", "wlan1"]);
	});

	test("wait for the radio's own attempt, and go out once", async () => {
		const r = await readyToMove();
		r.nm.startAttempt(r.r1, Y);
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["attempt"]);
		r.nm.finishAttempt(r.r1);
		const i = r.intent("sweep", "clear", "wlan1", null);
		r.runner.offer(i);
		await r.offer(i);
		expect(r.why()).toEqual(["attempt"]);
		expect(r.events.filter((e) => e.event === "sent").length).toBe(1);
	});

	test("of an activation that is over, or of a lost link by drift, are not sent", async () => {
		const r = await readyToMove();
		const i = r.intent("sweep", "clear", "wlan1", null);
		r.nm.linkLoss(r.r1);
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		r.nm.reactivate(r.r1, Y);
		await r.offer(i);
		expect(r.why()).toEqual(["no-drift", "activation-changed"]);
	});

	test("do nothing at all while another operation is open", async () => {
		const r = await readyToMove();
		r.runnerOps().set("wlan9", {});
		const ticks = r.nm.reapplies.length;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["operation-open"]);
		expect(r.nm.reapplies.length).toBe(ticks);
	});

	test("give way to an operation that opened while they were prepared", async () => {
		for (const lost of [false, true]) {
			const r = await readyToMove();
			if (lost) r.nm.linkLoss(r.r1);
			r.nm.afterEach = (c) => {
				if (c.member === "Reapply" && c.path === r.counter.path)
					r.runnerOps().set(lost ? "wlan1" : "wlan9", {});
			};
			if (lost) await r.look("wlan1");
			else await r.offer(r.intent("sweep", "clear", "wlan1", null));
			expect(r.lock("wlan1")).toBe(Y);
		}
	});

	test("wait for an open operation and for the pair's attempts", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		await r.offer(moveOf(r));
		await r.offer(r.intent("partner-gone", "clear", "wlan1", null));
		expect(r.why()).toEqual(["operation-open"]);
		r.at(100, () => r.nm.runRoams());
		await r.run(2_100);
		r.nm.startAttempt(r.r0, O);
		const requests = r.nm.reapplies.length;
		await r.offer(r.intent("lifetime", "clear", "wlan1", null));
		expect(r.why().at(-1)).toBe("attempt");
		// Not even a tick.
		expect(r.nm.reapplies.length).toBe(requests);
		expect(r.lock("wlan1")).toBe(Y);
		r.nm.finishAttempt(r.r0);
		await r.offer(r.intent("lifetime", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBeNull();
	});

	test("of a round go 2 s after the last send, of a stop or a lost link at once (G17)", async () => {
		const again = async (clear: (r: Rig) => Promise<unknown>) => {
			const r = await readyToMove();
			await r.locked("wlan0");
			r.policy.spacing.sent(r.nm.now);
			await clear(r);
			const at = r.nm.now;
			while (r.lock("wlan1") !== null && r.nm.now - at < 5_000)
				await r.run(100);
			return r;
		};
		for (const rule of ["drift", "lifetime", "partner-gone"] as const) {
			const r = await readyToMove();
			await r.locked("wlan0");
			const from = r.nm.now;
			r.policy.spacing.sent(from - 600);
			if (rule === "drift") r.nm.selfRoam(r.r1, O);
			const i = r.intent(rule, "clear", "wlan1", null);
			const requests = r.nm.reapplies.length;
			await r.run(1_399 - (r.nm.now - from));
			await r.offer(i);
			expect(r.why().at(-1)).toBe("spacing");
			expect(r.nm.reapplies.length).toBe(requests);
			expect(r.lock("wlan1")).toBe(Y);
			await r.run(1);
			await r.offer(i);
			await r.run(100);
			expect(r.lock("wlan1")).toBeNull();
		}
		for (const rule of ["stop", "restart", "start-sweep"] as const) {
			const r = await again((r) => r.runner.clearLeft(r.row("wlan1"), rule));
			expect(r.why()).toEqual([]);
			expect(r.lock("wlan1")).toBeNull();
		}
		const lost = await again(async (r) => {
			r.nm.linkLoss(r.r1);
			await r.look("wlan1");
			await r.flush();
			expect(r.lock("wlan1")).toBeNull();
		});
		expect(lost.last("sent")?.rule).toBe("link-loss");
	});

	for (const iface of ["wlan1", "wlan0"] as const)
		for (const rule of ["lifetime", "partner-gone", "restart"] as const)
			test(`of ${rule} gives way to an attempt of ${iface} that began during the tick`, async () => {
				const r = await readyToMove();
				duringTick(r, () => r.nm.startAttempt(r.dev(iface), O));
				if (rule === "restart") {
					const why = await r.runner.clearLeft(r.row("wlan1"), rule);
					expect(why).toBe("attempt");
				} else {
					await r.offer(r.intent(rule, "clear", "wlan1", null));
					expect(r.why()).toEqual(["attempt"]);
				}
				expect(r.lock("wlan1")).toBe(Y);
				expect(r.events.filter((e) => e.event === "sent")).toEqual([]);
				r.nm.finishAttempt(r.dev(iface));
			});

	test("are not sent on a look at the attempts that is too old or failed", async () => {
		for (const [change, why] of [
			[
				(r: Rig) => {
					r.nm.now += 101;
				},
				"reads-too-old",
			],
			[
				(r: Rig) => {
					r.nm.refuse = (c) => c.destination !== r.nm.owner;
				},
				"bus-error",
			],
			[
				(r: Rig) => {
					const other = r.nm.clientOf(r.r0).path;
					r.nm.refuse = (c) => c.path === other;
				},
				"client-unreadable",
			],
		] as const) {
			const r = await readyToMove();
			let ticked = false;
			r.nm.beforeEach = (c) => {
				if (ticked && c.destination !== r.nm.owner) {
					r.nm.beforeEach = null;
					change(r);
				}
				if (c.member === "Reapply") ticked = true;
			};
			await r.offer(r.intent("lifetime", "clear", "wlan1", null));
			expect(r.why()).toEqual([why]);
			expect(r.lock("wlan1")).toBe(Y);
		}
	});

	test("go only to a lock of ours", async () => {
		const r = await readyToMove();
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, X));
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		expect(r.why()).toEqual(["not-owned"]);
		expect(r.lock("wlan1")).toBe(X);
	});

	test("an operator's write between the read and the clear keeps their lock", async () => {
		const r = await readyToMove();
		beforeCommit(r, "wlan1", () =>
			r.nm.operatorReapply(r.r1, (s) => withBssid(s, X)),
		);
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBe(X);
		expect(r.ended()).toEqual(["not-committed"]);
	});

	test("a move refused because someone else wrote first holds nothing against the access point", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		beforeCommit(r, "wlan0", () =>
			r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y)),
		);
		await r.offer(moveOf(r));
		await r.run(600);
		expect(r.last("ended")).toMatchObject({
			ending: "not-committed",
			refused: "version-mismatch",
		});
		expect(r.policy.holds.active()).toEqual([]);
	});

	test("the client refuses is final: nothing more is written", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r1).rejectSet = true;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(5_000);
		expect(r.ended()).toEqual(["set-rejected"]);
		expect(r.writes("wlan1")).toEqual([Y, null]);
	});

	test("a pin right after a clear is a takeover, whatever the client holds", async () => {
		const r = await readyToMove();
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, X));
		await r.run(600);
		expect(r.ended()).toEqual(["taken-over"]);
	});

	test("of drift goes only while the radio is off its lock", async () => {
		const r = await readyToMove();
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		expect(r.why()).toEqual(["no-drift"]);
		r.nm.selfRoam(r.r1, O);
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		await r.run(600);
		expect(r.lock("wlan1")).toBeNull();
		expect(r.last("ended")).toMatchObject({ ending: "cleared", at: O });
	});

	test("stop what relies on that lock and is not sent yet", async () => {
		const r = await readyToMove();
		// The partner's link is lost between the move's reads and its send.
		r.reserved = async () => {
			r.nm.linkLoss(r.r1);
			await r.look("wlan1");
			return false;
		};
		await r.offer(moveOf(r));
		await r.run(300);
		expect(r.why()).toEqual(["lock-cleared"]);
		expect(r.writes("wlan0")).toEqual([]);
		expect(r.lock("wlan1")).toBeNull();
	});
});

describe("the last check before the send", () => {
	const cases: [string, (r: Rig) => void, string][] = [
		["stop", (r) => r.runner.stop("stopped"), "stopped"],
		[
			"a user's Wi-Fi command, even one already over",
			(r) => {
				r.work = { quiet: false, generation: 1 };
			},
			"wifi-busy",
		],
		[
			"the quiet time after one",
			(r) => {
				r.work = { quiet: true, generation: 0 };
			},
			"wifi-busy",
		],
		[
			"a closed box",
			(r) => {
				r.closed = "lock-mismatch";
			},
			"lock-mismatch",
		],
		[
			"a stream that started",
			(r) => {
				r.stream = { state: "starting", epoch: 2 };
			},
			"stream-started",
		],
		[
			"a recovery that opened",
			(r) =>
				void (r.runner as unknown as { ops: Map<string, unknown> }).ops.set(
					"wlan9",
					{},
				),
			"operation-open",
		],
		[
			"reads older than 100 ms",
			(r) => {
				r.nm.now += 101;
			},
			"reads-too-old",
		],
		[
			"a clear of any lock let through",
			(r) => r.admitClear("wlan9"),
			"cleared-meanwhile",
		],
		["the 2 s spacing", (r) => r.policy.spacing.sent(r.nm.now), "spacing"],
		[
			"the radio's own spacing",
			(r) => r.policy.spacing.moved("wlan0", r.nm.now - 10_000),
			"spacing",
		],
	];
	// What was read before the tick may be old: it is read again.
	for (const [name, change, why] of cases)
		for (const late of why === "reads-too-old" ? [true] : [false, true])
			test(`sends nothing after ${name}, ${late ? "after" : "before"} the tick`, async () => {
				const r = await readyToMove();
				const ticks = ticksOf(r);
				let ticked = false;
				r.nm.afterEach = (c) => {
					ticked ||= c.member === "Reapply" && c.path === r.counter.path;
				};
				r.reserved = async () => {
					if (ticked === late) change(r);
					return false;
				};
				await r.offer(moveOf(r));
				expect(r.why()).toEqual([why]);
				expect(r.writes("wlan0")).toEqual([]);
				// Not even a tick.
				expect(ticksOf(r) - ticks).toBe(late ? 1 : 0);
				r.runnerOps().delete("wlan9");
			});

	test("counts the 100 ms from before the reads, whichever is slow", async () => {
		const slow: Record<string, (r: Rig, c: Call) => boolean> = {
			state: (r, c) => c.destination !== r.nm.owner,
			"its own connection": (r, c) => c.path === r.r0.path,
			"the partner's connection": (r, c) => c.path === r.r1.path,
		};
		for (const [name, is] of Object.entries(slow))
			for (const ms of [100, 101]) {
				const r = await readyToMove();
				let ticked = false;
				r.nm.afterEach = (c) => {
					if (c.member === "Reapply") ticked = c.path === r.counter.path;
					else if (ticked && is(r, c)) {
						r.nm.afterEach = null;
						r.nm.now += ms;
					}
				};
				await r.offer(moveOf(r));
				expect([name, r.why()]).toEqual([
					name,
					ms === 100 ? [] : ["reads-too-old"],
				]);
				expect(r.writes("wlan0")).toEqual(ms === 100 ? [X] : []);
			}
	});

	test("a rescue may come 10 s after a move, a planned move 20 s after", async () => {
		for (const [rule, goes] of [
			["rescue", true],
			["let-go", false],
		] as const) {
			const r = await readyToMove();
			r.stream = { state: "streaming", epoch: 1 };
			r.policy.spacing.moved("wlan0", r.nm.now - 12_000);
			await r.offer(r.intent(rule, "move", "wlan0", X, { dead: {} as never }));
			expect(r.writes("wlan0")).toEqual(goes ? [X] : []);
		}
	});

	test("a target that fails another radio on the way is not moved to", async () => {
		const failed = (r: Rig) =>
			r.policy.holds.evidence(
				"net",
				X,
				{ association: "a", kind: "dead" },
				r.nm.now,
			);
		const early = await readyToMove();
		failed(early);
		const before = early.nm.reapplies.length;
		await early.offer(moveOf(early));
		expect(early.why()).toEqual(["target-held"]);
		// Seen right away: not even a tick.
		expect(early.nm.reapplies).toHaveLength(before);
		// And after that look, up to the send itself.
		const late = await readyToMove();
		late.reserved = async () => {
			failed(late);
			return false;
		};
		await late.offer(moveOf(late));
		expect(late.why()).toEqual(["target-held"]);
		expect(late.writes("wlan0")).toEqual([]);
		// Another access point's failure is none of its business.
		const other = await readyToMove();
		other.policy.holds.evidence(
			"net",
			Y,
			{ association: "a", kind: "dead" },
			other.nm.now,
		);
		await other.offer(moveOf(other));
		expect(other.writes("wlan0")).toEqual([X]);
	});

	test("a hotspot seen by the last look, or a look that failed, sends nothing", async () => {
		const r = await readyToMove();
		r.reserved = async () => true;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["reserved"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("exactly 100 ms is still fresh", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			r.nm.now += 100;
			return false;
		};
		await r.offer(moveOf(r));
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("without the counter connection nothing goes out", async () => {
		const r = await readyToMove();
		r.nm.actives.delete(r.counter.active ?? "");
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["no-counter"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("from 18 s of a fading lock's lifetime only a rescue still goes", async () => {
		for (const [rule, goes] of [
			["let-go", false],
			["rescue", true],
		] as const) {
			const r = await readyToMove();
			r.policy.cutOff = () => true;
			if (rule === "rescue") r.stream = { state: "streaming", epoch: 1 };
			await r.offer(r.intent(rule, "move", "wlan0", X, { dead: {} as never }));
			expect(r.writes("wlan0")).toEqual(goes ? [X] : []);
			if (!goes) expect(r.why()).toEqual(["cut-off"]);
		}
		// Once the clear is due it goes first, before a rescue too.
		const r = await readyToMove();
		r.policy.clearDue = () => true;
		r.stream = { state: "streaming", epoch: 1 };
		await r.offer(
			r.intent("rescue", "move", "wlan0", X, { dead: {} as never }),
		);
		expect(r.why()).toEqual(["clear-due"]);
	});
});

describe("what was seen before the tick proves nothing after it", () => {
	type Iface = "wlan0" | "wlan1";
	type Path = Readonly<{
		name: string;
		/** The radio written to. */
		iface: Iface;
		/** Up to right before the request; the returned step sends it. */
		ready: () => Promise<readonly [Rig, () => Promise<unknown>]>;
		/** Wi-Fi work holds it up; the hotspot's only a round's clear. */
		work: "any" | "hotspot" | "goes";
		/** It belongs to an operation, or is one beside all others. */
		alone?: true;
	}>;
	const steering = (rule: SteerIntent["rule"]): Path => ({
		name: `a ${rule} move`,
		iface: "wlan0",
		work: "any",
		ready: async () => {
			const r = await readyToMove();
			if (rule === "rescue" || rule === "probe")
				r.stream = { state: "streaming", epoch: 1 };
			const more = { dead: {} as never, outage: { sinceMs: 5 } as never };
			const i = { ...moveOf(r, rule), ...more };
			return [r, () => r.offer(i)];
		},
	});
	const round = (rule: SteerIntent["rule"]): Path => ({
		name: `a ${rule} clear`,
		iface: "wlan1",
		work: "hotspot",
		ready: async () => {
			const r = await readyToMove();
			if (rule === "drift") r.nm.selfRoam(r.r1, O);
			return [r, () => r.offer(r.intent(rule, "clear", "wlan1", null))];
		},
	});
	const left = (rule: RunnerRule, work: Path["work"]): Path => ({
		name: `a ${rule} clear`,
		iface: "wlan1",
		work,
		ready: async () => {
			const r = await readyToMove();
			return [
				r,
				async () => {
					const why = await r.runner.clearLeft(r.row("wlan1"), rule);
					if (why !== null) r.events.push({ ...NOT_SENT, why });
				},
			];
		},
	});
	const inside = (
		name: string,
		ready: (r: Rig) => Promise<unknown>,
		start = moveOf,
	): Path => ({
		name,
		iface: "wlan0",
		work: "goes",
		alone: true,
		ready: async () => {
			const r = await readyToMove();
			r.stepping = false;
			await r.offer(start(r));
			const step = async () => {
				await r.runner.step();
				await r.flush();
			};
			await step();
			await ready(r);
			return [r, step];
		},
	});
	const paths: Path[] = [
		{
			name: "a lock",
			iface: "wlan0",
			work: "any",
			ready: async () => {
				const r = await readyToMove();
				return [r, () => r.offer(r.intent("hold", "lock", "wlan0", O))];
			},
		},
		steering("let-go"),
		steering("rescue"),
		steering("probe"),
		round("drift"),
		round("lifetime"),
		round("partner-gone"),
		round("rescue"),
		round("sweep"),
		left("stop", "goes"),
		left("flag-off", "goes"),
		left("restart", "goes"),
		left("start-sweep", "any"),
		{
			name: "the clear of a lost link",
			iface: "wlan1",
			work: "goes",
			alone: true,
			ready: async () => {
				const r = await readyToMove();
				r.nm.linkLoss(r.r1);
				return [r, () => r.look("wlan1")];
			},
		},
		inside("the cancel of a move that did not start", async (r) => {
			r.nm.now += 1_000;
		}),
		inside("the clear of a move that landed elsewhere", async (r) =>
			r.nm.selfRoam(r.r0, Y),
		),
		inside("the clear of a move that lost its link", async (r) => {
			r.nm.startAttempt(r.r0, X);
			r.nm.linkLoss(r.r0);
		}),
		{
			...inside("the clear of a refused lock", async () => undefined),
			ready: async () => {
				const r = await readyToMove();
				r.stepping = false;
				const client = r.nm.clientOf(r.r0);
				client.rejectSet = true;
				const confirm = r.act.confirm;
				let hold = true;
				r.act.confirm = async (...a) =>
					hold ? { ok: false, reason: "unreadable" } : confirm(...a);
				await r.offer(r.intent("hold", "lock", "wlan0", O));
				await r.runner.step();
				hold = false;
				return [
					r,
					async () => {
						client.rejectSet = false;
						await r.runner.step();
						await r.flush();
					},
				];
			},
		},
	];

	/** Sends of the path's step: ticks, and requests to its radio. */
	async function sends(
		p: Path,
		change: (r: Rig) => void,
	): Promise<{ r: Rig; ticks: number; requests: number }> {
		const [r, go] = await p.ready();
		const on = () =>
			r.nm.reapplies.filter((x) => x.device === r.dev(p.iface).path).length;
		const before = { ticks: ticksOf(r), requests: on() };
		change(r);
		await go();
		return {
			r,
			ticks: ticksOf(r) - before.ticks,
			requests: on() - before.requests,
		};
	}
	/** A path whose radio has lost its link has no association to compare. */
	const lost = (p: Path) => p.name.includes("lost");
	const repairs = paths.filter((p) => /clear|cancel/.test(p.name));

	test("every clear is in the table", () => {
		expect(repairs).toHaveLength(14);
		expect(repairs.filter(lost).map((p) => p.name)).toEqual([
			"the clear of a lost link",
			"the clear of a move that lost its link",
		]);
	});

	for (const p of repairs) {
		test(`${p.name} is not sent when its radio has a new association by the end of the tick`, async () => {
			for (const at of ["elsewhere", "the same"]) {
				const { ticks, requests } = await sends(p, (r) =>
					duringTick(r, () => {
						const d = r.dev(p.iface);
						const here = r.nm.position(d) ?? O;
						const v = d.v;
						r.nm.selfRoam(d, at === "the same" ? here : here === Y ? X : Y);
						expect(d.v).toBe(v);
					}),
				);
				expect([at, ticks, requests]).toEqual([at, 1, 0]);
			}
		});

		test(`${p.name} is not sent when its activation or version is another by the end of the tick`, async () => {
			for (const other of ["activation", "version"]) {
				const { requests } = await sends(p, (r) =>
					duringTick(r, () => {
						const d = r.dev(p.iface);
						if (other === "version") d.v += 1_000n;
						else r.nm.reactivate(d, r.nm.position(d) ?? O);
					}),
				);
				expect([other, requests]).toEqual([other, 0]);
			}
		});

		test(`${p.name} goes when the link that was lost is lost again by then`, async () => {
			if (!lost(p)) return;
			const { requests } = await sends(p, (r) =>
				duringTick(r, () => {
					const d = r.dev(p.iface);
					r.nm.selfRoam(d, O);
					r.nm.linkLoss(d);
				}),
			);
			expect(requests).toBe(1);
		});
	}

	test("a round's clear goes only on what the round had read, and no tick either", async () => {
		for (const rule of [
			"drift",
			"lifetime",
			"partner-gone",
			"rescue",
			"sweep",
		] as const)
			for (const change of ["association", "version"]) {
				const r = await readyToMove();
				if (rule === "drift") r.nm.selfRoam(r.r1, O);
				const i = r.intent(rule, "clear", "wlan1", null);
				if (change === "association") r.nm.selfRoam(r.r1, X);
				const on = change === "version" ? { ...i.on, v: i.on.v - 1n } : i.on;
				const ticks = ticksOf(r);
				await r.offer({ ...i, on });
				expect([rule, change, r.why(), ticksOf(r) - ticks]).toEqual([
					rule,
					change,
					["association-changed"],
					0,
				]);
				expect(r.lock("wlan1")).toBe(Y);
			}
	});

	/** A read of the look after the tick takes this long. */
	const slowLook = (r: Rig, ms: number) => {
		duringTick(r, () => {
			r.nm.afterEach = (c: Call) => {
				// The tick's own check is not part of the look.
				if (c.path === r.counter.path) return;
				r.nm.afterEach = null;
				r.nm.now += ms;
			};
		});
	};
	const pathOf: Record<string, string> = {
		"a lock": "hold",
		"the clear of a lost link": "link-loss",
		"the cancel of a move that did not start": "not-started",
		"the clear of a move that landed elsewhere": "off-target",
		"the clear of a move that lost its link": "link-loss",
		"the clear of a refused lock": "rejected",
	};

	for (const p of paths) {
		const path = (pathOf[p.name] ?? p.name.split(" ")[1]) as LookLine["path"];
		const op = p.name.includes("lock") ? "lock" : "move";
		const kind = /clear|cancel/.test(p.name) ? "clear" : op;

		test(`${p.name} says how long its look took`, async () => {
			const { r, requests } = await sends(p, (r) => {
				r.looks.length = 0;
				slowLook(r, 37);
			});
			expect(requests).toBe(1);
			expect(r.looks).toEqual([{ path, op: kind, outcome: "sent", ms: 37 }]);
		});

		test(`${p.name} says so when its look took too long`, async () => {
			const { r, requests } = await sends(p, (r) => {
				r.looks.length = 0;
				slowLook(r, 101);
			});
			expect(requests).toBe(0);
			expect(r.looks).toEqual([
				{ path, op: kind, outcome: "reads-too-old", ms: 101 },
			]);
		});

		test(`${p.name}: the look, the send, and only then the line`, async () => {
			const order: string[] = [];
			const { requests } = await sends(p, (r) => {
				const target = r.dev(p.iface).path;
				r.nm.beforeEach = (c) => {
					if (c.member !== "Reapply") order.push("look");
					else order.push(c.path === target ? "send" : "tick");
				};
				r.onLook = () => void order.push("line");
			});
			expect(requests).toBe(1);
			const from = order.slice(order.indexOf("tick") + 1);
			const sent = from.indexOf("send");
			expect(new Set(from.slice(0, sent))).toEqual(new Set(["look"]));
			expect(from[sent + 1]).toBe("line");
			expect(order.filter((o) => o === "line")).toHaveLength(1);
		});
	}

	test("what never got to the look has no line", async () => {
		for (const p of paths) {
			const { r, requests } = await sends(p, (r) => {
				r.looks.length = 0;
				r.nm.actives.delete(r.counter.active ?? "");
			});
			expect([p.name, requests, r.looks]).toEqual([p.name, 0, []]);
		}
	});

	test("what the look refuses for another reason has its time too", async () => {
		const [cancel, lostLink] = [path(0), paths.find((p) => p.alone)] as Path[];
		const { r } = await sends(cancel as Path, (r) => {
			r.looks.length = 0;
			duringTick(r, () => r.nm.runRoams());
		});
		expect(r.looks).toMatchObject([{ path: "not-started", ms: 0 }]);
		expect(r.looks[0]?.outcome).not.toBe("sent");
		const back = await sends(lostLink as Path, (r) => {
			r.looks.length = 0;
			duringTick(r, () => r.nm.selfRoam(r.r1, Y));
		});
		expect(back.r.looks).toEqual([
			{ path: "link-loss", op: "clear", outcome: "association-changed", ms: 0 },
		]);
	});

	test("no network and no address is in the line", async () => {
		for (const p of paths) {
			const { r } = await sends(p, () => undefined);
			expect(Object.keys(r.looks.at(-1) ?? {}).sort()).toEqual([
				"ms",
				"op",
				"outcome",
				"path",
			]);
			expect(JSON.stringify(r.looks)).not.toMatch(
				/([0-9a-f]{2}:){5}|wlan|"net"/i,
			);
		}
	});

	const THIRD = {
		iface: "wlan2",
		permMac: "02:00:00:00:00:09",
		ifindex: 9,
		aps: [O, X, Y],
		at: O,
	};
	const addThird = (r: Rig) => r.nm.addWifi(THIRD);
	const dropThird = (r: Rig) => {
		const d = third(r);
		r.nm.clients.delete(d.client as string);
		r.nm.devices.delete(d.path);
	};
	const third = (r: Rig) => {
		for (const d of r.nm.devices.values())
			if (d.kind === "wifi" && d !== r.r0 && d !== r.r1) return d;
		throw new Error("no third radio");
	};
	const rosters: readonly {
		name: string;
		here: boolean;
		change: (r: Rig) => void;
	}[] = [
		{ name: "added", here: false, change: addThird },
		{ name: "removed", here: true, change: dropThird },
		{
			name: "renamed",
			here: true,
			change: (r) => {
				const d = third(r);
				d.iface = "wlan3";
				r.nm.clientOf(d).ifname = "wlan3";
			},
		},
		{
			name: "another device under its name",
			here: true,
			change: (r) => {
				third(r).ifindex = 10;
			},
		},
		{
			name: "another client interface under its name",
			here: true,
			change: (r) => {
				dropThird(r);
				addThird(r);
			},
		},
		{
			name: "the client itself is another",
			here: true,
			change: (r) => {
				r.nm.clientOwner = ":1.977";
			},
		},
	];

	for (const p of paths)
		for (const { name, here, change } of rosters)
			for (const trying of [false, true])
				test(`${p.name} is not sent with a third radio ${name} during the tick${trying ? ", in an attempt" : ""}`, async () => {
					const [r, go] = await p.ready();
					if (here) addThird(r);
					const at = r.dev(p.iface).path;
					const on = () => r.nm.reapplies.filter((x) => x.device === at).length;
					const [before, ticks] = [on(), ticksOf(r)];
					duringTick(r, () => {
						if (trying && name === "removed") r.nm.startAttempt(third(r), X);
						change(r);
						if (trying && name !== "removed")
							r.nm.clientOf(third(r)).state = "authenticating";
					});
					await go();
					expect({ ticks: ticksOf(r) - ticks, sent: on() - before }).toEqual({
						ticks: 1,
						sent: 0,
					});
				});

	test("a roster that differs is what the refusal names, before any attempt in it", async () => {
		for (const { name, here, change } of rosters) {
			if (name.startsWith("the client itself")) continue;
			const r = await readyToMove();
			if (here) addThird(r);
			duringTick(r, () => change(r));
			await r.offer(moveOf(r));
			expect([name, r.why()]).toEqual([name, ["roster-changed"]]);
		}
	});

	test("a third radio that stays what it was holds nothing up", async () => {
		for (const p of paths) {
			const [r, go] = await p.ready();
			addThird(r);
			const before = r.nm.reapplies.length;
			await go();
			expect([p.name, r.nm.reapplies.length - before]).toEqual([p.name, 2]);
		}
	});

	const work = (r: Rig) => {
		r.work = { quiet: true, generation: r.work.generation + 1 };
	};
	/** When the counter is looked up: the admission is over. */
	const beforeTick = (r: Rig, run: () => void) => {
		r.nm.beforeEach = (c: Call) => {
			if (c.member !== "GetAppliedConnection" || c.path !== r.counter.path)
				return;
			r.nm.beforeEach = null;
			run();
		};
	};

	for (const p of paths) {
		test(`${p.name} goes when nothing happens`, async () => {
			expect(await sends(p, () => undefined)).toMatchObject({
				ticks: 1,
				requests: 1,
			});
		});

		test(`${p.name} is not sent when its radio begins to move during the tick`, async () => {
			const { r, ticks, requests } = await sends(p, (r) =>
				duringTick(r, () => r.nm.startAttempt(r.dev(p.iface), X)),
			);
			expect({ ticks, requests }).toEqual({ ticks: 1, requests: 0 });
			r.nm.finishAttempt(r.dev(p.iface));
		});

		test(`${p.name}: another radio that begins to move during the tick`, async () => {
			const other = p.iface === "wlan0" ? "wlan1" : "wlan0";
			const { r, ticks, requests } = await sends(p, (r) =>
				duringTick(r, () => r.nm.startAttempt(r.dev(other), O)),
			);
			// A lost link's clear and those inside an operation do not wait.
			expect({ ticks, requests }).toEqual({
				ticks: 1,
				requests: p.alone ? 1 : 0,
			});
			r.nm.finishAttempt(r.dev(other));
		});

		test(`${p.name} is not sent when a user connects its radio during the tick`, async () => {
			const { requests } = await sends(p, (r) =>
				duringTick(r, () => r.nm.reactivate(r.dev(p.iface), Y)),
			);
			expect(requests).toBe(0);
		});

		test(`${p.name}: Wi-Fi work that begins during the tick or before it`, async () => {
			for (const [when, at] of [
				["during", duringTick],
				["before", beforeTick],
			] as const) {
				const { ticks, requests } = await sends(p, (r) => {
					r.reserved = async () => r.work.quiet;
					at(r, () => work(r));
				});
				const goes = p.work === "goes";
				// What has to wait does not even tick.
				expect([when, ticks, requests]).toEqual([
					when,
					goes || when === "during" ? 1 : 0,
					goes ? 1 : 0,
				]);
			}
		});
	}

	test("a lost link that is back by the end of the tick is not cleared", async () => {
		const r = await readyToMove();
		r.nm.linkLoss(r.r1);
		duringTick(r, () => r.nm.selfRoam(r.r1, Y));
		await r.look("wlan1");
		expect(r.lock("wlan1")).toBe(Y);
		expect(r.events).toEqual([]);
	});

	test("a drift that is over by the end of the tick is not cleared", async () => {
		const r = await readyToMove();
		r.nm.selfRoam(r.r1, O);
		duringTick(r, () => r.nm.selfRoam(r.r1, Y));
		await r.offer(r.intent("drift", "clear", "wlan1", null));
		expect(r.why()).toEqual(["association-changed"]);
		expect(r.lock("wlan1")).toBe(Y);
	});

	const CANCEL = paths.findIndex((p) => p.name.startsWith("the cancel"));
	const path = (more: number) => paths[CANCEL + more] as Path;

	test("a move that landed while its cancel ticked is kept", async () => {
		const { r, requests } = await sends(path(0), (r) =>
			duringTick(r, () => r.nm.runRoams()),
		);
		expect(requests).toBe(0);
		await r.runner.step();
		expect(r.last("undo")).toBeUndefined();
		expect(r.last("ended")).toMatchObject({ ending: "settled", at: X });
		expect(r.lock("wlan0")).toBe(X);
	});

	test("a move that failed while its cancel ticked is cleared as a lost link", async () => {
		const { r, requests } = await sends(path(0), (r) =>
			duringTick(r, () => r.nm.linkLoss(r.r0)),
		);
		expect(requests).toBe(0);
		await r.runner.step();
		expect(r.last("undo")?.cause).toBe("link-loss");
		expect(r.policy.holds.active()).toMatchObject([{ bssid: X }]);
	});

	test("a lock the client took after all is not cleared", async () => {
		const { r, requests } = await sends(path(3), (r) =>
			duringTick(r, () => r.nm.clientDirect(r.r0, O)),
		);
		expect(requests).toBe(0);
		r.stepping = true;
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.lock("wlan0")).toBe(O);
	});

	test("nothing inside an operation goes after the end, not even a tick", async () => {
		for (const more of [0, 1, 2, 3])
			for (const [at, ticks] of [
				[beforeTick, 0],
				[duringTick, 1],
			] as const)
				expect(
					await sends(path(more), (r) => at(r, () => r.runner.seal("over"))),
				).toMatchObject({ ticks, requests: 0 });
	});

	test("a hotspot that came up during the tick stops a move", async () => {
		const { r, requests } = await sends(steering("let-go"), (r) => {
			let up = false;
			r.reserved = async () => up;
			duringTick(r, () => {
				up = true;
			});
		});
		expect(requests).toBe(0);
		expect(r.why()).toEqual(["reserved"]);
	});

	test("a partner that let go of its lock during the tick stops a move", async () => {
		const r = await readyToMove();
		duringTick(r, () => r.nm.operatorReapply(r.r1, (s) => withBssid(s, null)));
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["partner-not-locked"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("work that began during the tick holds up a round's clear only on a hotspot's radio", async () => {
		const r = await readyToMove();
		duringTick(r, () => work(r));
		await r.offer(r.intent("lifetime", "clear", "wlan1", null));
		expect(r.lock("wlan1")).toBeNull();
	});
});

describe("what a request stands on", () => {
	const streaming = async () => {
		const r = await readyToMove();
		r.stream = { state: "streaming", epoch: 1 };
		return r;
	};

	test("mark first on a split: the shared AP falling silent sends the move without a receipt", async () => {
		const marked = async (at1: string, rule: "split" | "let-go") => {
			const r = new Rig(O, at1);
			await r.locked("wlan1", rule === "split" ? "split" : "hold");
			r.round();
			r.stream = { state: "streaming", epoch: 1 };
			r.receipt = { ok: false, reason: "share" };
			r.markReceipt = { ok: false, reason: "delivery" };
			r.marks.onSet = () => r.marks.withdraw();
			await r.offer(moveOf(r, rule));
			await r.run(600);
			r.marks.current = { state: "ended", reason: "survivor-lost" };
			return r;
		};
		const r = await marked(O, "split");
		await r.run(1_000);
		expect(r.last("rush")).toMatchObject({ why: "survivor-lost" });
		expect(r.fences.at(-1)).toEqual({ kind: "rush", epoch: 1, mover: "wlan0" });
		expect(r.writes("wlan0")).toEqual([X]);
		// A survivor that delivers again by the send: nothing is rushed.
		const back = await marked(O, "split");
		back.fence = (b) => (b.kind === "rush" ? "survivor-back" : null);
		await back.run(1_000);
		expect(back.why()).toEqual(["survivor-back"]);
		expect(back.writes("wlan0")).toEqual([]);
		// Off an AP the partner is not on: the link goes back where it carries.
		const own = await marked(Y, "let-go");
		await own.run(1_000);
		expect(own.last("rush")).toBeUndefined();
		expect(own.why()).toEqual(["survivor-lost"]);
		expect(own.writes("wlan0")).toEqual([]);
		expect(own.marks.log.at(-1)).toBe("cancel wlan0");
	});

	test("a rush goes on when the lost partner's lock is cleared beside it", async () => {
		const r = new Rig(O, O);
		await r.locked("wlan1", "split");
		r.round();
		r.stream = { state: "streaming", epoch: 1 };
		r.receipt = { ok: false, reason: "share" };
		r.markReceipt = { ok: false, reason: "delivery" };
		r.marks.onSet = () => r.marks.withdraw();
		await r.offer(moveOf(r, "split"));
		await r.run(600);
		r.marks.current = { state: "ended", reason: "survivor-lost" };
		// The shared AP is gone for the partner first: its link-loss clear runs
		// while the rushed move is on its way.
		r.onRefresh = () => {
			r.onRefresh = () => undefined;
			r.nm.linkLoss(r.r1);
			void r.look("wlan1");
		};
		await r.run(2_000);
		expect(r.last("rush")).toMatchObject({ why: "survivor-lost" });
		expect(r.why()).toEqual([]);
		expect(r.writes("wlan1").at(-1)).toBeNull();
		expect(r.writes("wlan0")[0]).toBe(X);
	});

	test("a partner clear between the mark's end and its next poll leaves the rush due", async () => {
		const r = new Rig(O, O);
		await r.locked("wlan1", "split");
		r.round();
		r.stream = { state: "streaming", epoch: 1 };
		r.receipt = { ok: false, reason: "share" };
		r.markReceipt = { ok: false, reason: "delivery" };
		r.marks.onSet = () => r.marks.withdraw();
		await r.offer(moveOf(r, "split"));
		await r.run(600);
		r.marks.current = { state: "ended", reason: "survivor-lost" };
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		await r.run(2_000);
		expect(r.last("rush")).toMatchObject({ why: "survivor-lost" });
		expect(r.why()).toEqual([]);
		expect(r.writes("wlan1").at(-1)).toBeNull();
		expect(r.writes("wlan0")[0]).toBe(X);
	});

	test("a rushed mover that lost the shared AP itself lets go of its lock at once", async () => {
		const r = new Rig(O, O);
		await r.locked("wlan0", "split");
		await r.locked("wlan1", "split");
		r.round();
		r.stream = { state: "streaming", epoch: 1 };
		r.receipt = { ok: false, reason: "share" };
		r.markReceipt = { ok: false, reason: "delivery" };
		r.marks.onSet = () => r.marks.withdraw();
		await r.offer(moveOf(r, "split"));
		await r.run(600);
		r.marks.current = { state: "ended", reason: "survivor-lost" };
		r.onRefresh = () => {
			r.onRefresh = () => undefined;
			r.nm.linkLoss(r.r0);
			r.nm.linkLoss(r.r1);
		};
		await r.run(2_000);
		expect(r.last("rush")).toMatchObject({ why: "released" });
		expect(r.why()).toEqual([]);
		expect(r.writes("wlan0")).toEqual([O, null]);
		// A mover without a lock of ours has nothing to let go of.
		const free = new Rig(O, O);
		await free.locked("wlan1", "split");
		free.round();
		free.stream = { state: "streaming", epoch: 1 };
		free.receipt = { ok: false, reason: "share" };
		free.markReceipt = { ok: false, reason: "delivery" };
		free.marks.onSet = () => free.marks.withdraw();
		await free.offer(moveOf(free, "split"));
		await free.run(600);
		free.marks.current = { state: "ended", reason: "survivor-lost" };
		free.onRefresh = () => {
			free.onRefresh = () => undefined;
			free.nm.linkLoss(free.r0);
		};
		await free.run(2_000);
		expect(free.why()).toEqual(["not-settled"]);
		expect(free.writes("wlan0")).toEqual([]);
	});

	test("idle: no receipt, and the stream must not start", async () => {
		const r = await readyToMove();
		r.receipt = { ok: false, reason: "no-report" };
		await r.offer(moveOf(r));
		// With the tick and with the send.
		expect(r.fences).toEqual([
			{ kind: "idle", epoch: 1 },
			{ kind: "idle", epoch: 1 },
		]);
		expect(r.refreshes).toBe(0);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("planned, while streaming: a receipt, a fresh sample and the send check", async () => {
		const r = await streaming();
		await r.offer(moveOf(r));
		expect(r.refreshes).toBe(1);
		expect(r.fences.at(-1)).toMatchObject({ kind: "planned", epoch: 1 });
		expect(r.writes("wlan0")).toEqual([X]);
		const no = await streaming();
		no.fence = () => "stayer-stale";
		await no.offer(moveOf(no));
		expect(no.why()).toEqual(["stayer-stale"]);
		expect(no.writes("wlan0")).toEqual([]);
	});

	test("planned: the partner must be one of the links that carry", async () => {
		const r = await streaming();
		r.receipt = {
			ok: true,
			baseline: { ...baseline("wlan0"), stayers: ["usb0"] },
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["partner-not-carrying"]);
	});

	test("a rescue and a probe need no receipt, a setup lock uses their check", async () => {
		const dead = { iface: "wlan0" } as never;
		const outage = { sinceMs: 5 } as never;
		const wants: [Partial<SteerIntent>, string][] = [
			[{ rule: "rescue", dead }, "rescue"],
			[{ rule: "probe", outage }, "probe"],
		];
		for (const [more, kind] of wants) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "settled" };
			await r.offer({ ...moveOf(r), ...more });
			expect(r.fences.at(-1)).toMatchObject(
				kind === "probe" ? { kind, mover: "wlan0" } : { kind },
			);
			expect(r.writes("wlan0")).toEqual([X]);
			const s = new Rig(O, Y);
			s.stream = { state: "streaming", epoch: 1 };
			s.receipt = { ok: false, reason: "settled" };
			await s.offer({
				...s.intent("rescue", "lock", "wlan0", O, { mover: "wlan1" }),
				...more,
			});
			expect(s.fences.at(-1)).toMatchObject(
				kind === "rescue"
					? { kind: "rescue-setup", partner: "wlan0" }
					: { kind: "probe", mover: "wlan1" },
			);
			expect(s.writes("wlan0")).toEqual([O]);
		}
	});

	test("a probe whose radio is gone does not lock its partner", async () => {
		const r = new Rig(O, Y);
		r.stream = { state: "streaming", epoch: 1 };
		await r.offer(
			r.intent("probe", "lock", "wlan0", O, {
				mover: "gone",
				outage: { sinceMs: 5 } as never,
			}),
		);
		expect(r.why()).toEqual(["radio-gone"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("no planned move while a link is not confirmed back; a rescue goes", async () => {
		const r = await streaming();
		r.marks.hold = true;
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["readmission-hold"]);
		// Not even a link was taken out for it.
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		expect(r.marks.log).toEqual([]);
		r.receipt = { ok: true, baseline: baseline("wlan0") };
		// A hold that begins after the receipt counts too.
		const late = await streaming();
		late.reserved = async () => {
			late.marks.hold = true;
			return false;
		};
		await late.offer(moveOf(late));
		expect(late.why()).toEqual(["readmission-hold"]);
		await r.offer({ ...moveOf(r, "rescue"), dead: {} as never });
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("no receipt: the link goes out first only when the stream is spread or too thin", async () => {
		for (const [reason, marked] of [
			["settled", true],
			["share", true],
			["first-minute", false],
			["delivery", false],
			["gate", false],
			["membership", false],
			["rate", false],
			["no-stayer", false],
		] as const) {
			const r = await streaming();
			r.receipt = { ok: false, reason };
			r.marks.onSet = () => r.marks.withdraw();
			await r.offer(moveOf(r));
			await r.run(100);
			expect([reason, r.marks.log.includes("set wlan0")]).toEqual([
				reason,
				marked,
			]);
			expect(r.writes("wlan0")).toEqual(marked ? [X] : []);
			if (!marked) expect(r.why()).toEqual([reason]);
		}
	});

	test("the move path setting: in-bond never marks, mark-first always does", async () => {
		const bond = await streaming();
		bond.path = "in-bond";
		bond.receipt = { ok: false, reason: "share" };
		await bond.offer(moveOf(bond));
		expect(bond.why()).toEqual(["share"]);
		expect(bond.marks.log).toEqual([]);
		const first = await streaming();
		first.path = "mark-first";
		first.marks.onSet = () => first.marks.withdraw();
		await first.offer(moveOf(first));
		expect(first.marks.log[0]).toBe("set wlan0");
		const early = await streaming();
		early.path = "mark-first";
		early.receipt = { ok: false, reason: "first-minute" };
		await early.offer(moveOf(early));
		expect(early.why()).toEqual(["first-minute"]);
		expect(early.marks.log).toEqual([]);
	});

	test("mark first: a fresh sample before the link is taken out", async () => {
		const r = await streaming();
		r.path = "mark-first";
		let before = -1;
		r.marks.onSet = () => {
			before = r.refreshes;
			r.marks.withdraw();
		};
		await r.offer(moveOf(r));
		expect(before).toBe(1);
		const dropped = await streaming();
		dropped.path = "mark-first";
		dropped.onRefresh = () => {
			dropped.work = { quiet: true, generation: 1 };
		};
		await dropped.offer(moveOf(dropped));
		expect(dropped.marks.log).toEqual([]);
		const gone = await streaming();
		gone.path = "mark-first";
		gone.receipt = { ok: false, reason: "first-minute" };
		await gone.offer(moveOf(gone));
		expect(gone.refreshes).toBe(0);
	});

	test("with no new sample nothing goes out, and no link is taken out", async () => {
		for (const [rule, path] of [
			["split", "in-bond"],
			["split", "mark-first"],
			["rescue", "in-bond"],
			["probe", "in-bond"],
		] as const) {
			const r = await streaming();
			r.path = path;
			r.sampleNew = false;
			await r.offer(
				r.intent(rule, "move", "wlan0", X, {
					dead: {} as never,
					outage: {} as never,
					...(rule === "probe" ? { partner: "wlan1" } : {}),
				}),
			);
			expect(r.why()).toEqual(["report-old"]);
			expect(r.nm.reapplies.filter((x) => x.device === r.r0.path)).toEqual([]);
			expect(r.marks.log).toEqual([]);
		}
	});

	test("mark first: kept through the move, and released when it ended", async () => {
		const r = await streaming();
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		await r.run(1_000);
		expect(r.writes("wlan0")).toEqual([]);
		r.marks.withdraw();
		await r.run(300);
		expect(r.writes("wlan0")).toEqual([X]);
		expect(r.marks.log.some((l) => l.startsWith("release"))).toBe(false);
		r.nm.runRoams();
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.marks.log.at(-1)).toBe("release wlan0");
	});

	test("mark first: no withdrawal, no receipt, a lost survivor or a user ends it with the link back", async () => {
		const ends: [(r: Rig) => void, string][] = [
			[
				(r) => {
					r.marks.current = { state: "ended", reason: "no-withdrawal" };
				},
				"no-withdrawal",
			],
			[
				(r) => {
					r.marks.withdraw();
					r.markReceipt = { ok: false, reason: "delivery" };
				},
				"no-receipt delivery",
			],
			[
				(r) => {
					r.marks.current = { state: "ended", reason: "survivor-lost" };
				},
				"survivor-lost",
			],
			[
				(r) => {
					r.work = { quiet: true, generation: 1 };
				},
				"wifi-busy",
			],
			[(r) => r.runner.stop("stopped"), "stopped"],
		];
		for (const [change, why] of ends) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "share" };
			await r.offer(moveOf(r));
			change(r);
			await r.run(10_500);
			expect(r.why()).toEqual([why]);
			expect(r.writes("wlan0")).toEqual([]);
			expect(r.marks.log.some((l) => l === "cancel wlan0")).toBe(true);
			expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		}
	});

	test("mark first: a refusal after the receipt sends nothing and puts the link back", async () => {
		for (const [change, why] of [
			[
				(r: Rig) => {
					r.marks.current = { state: "ended", reason: "survivor-lost" };
				},
				"survivor-lost",
			],
			[
				(r: Rig) => {
					r.marks.current = undefined;
				},
				"mark-gone",
			],
			[
				(r: Rig) => {
					r.closed = "lock-mismatch";
				},
				"lock-mismatch",
			],
		] as const) {
			const r = await streaming();
			r.receipt = { ok: false, reason: "share" };
			r.marks.onSet = () => r.marks.withdraw();
			r.reserved = async () => {
				change(r);
				return false;
			};
			await r.offer(moveOf(r));
			await r.run(300);
			expect(r.why()).toEqual([why]);
			expect(r.writes("wlan0")).toEqual([]);
			expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		}
	});

	test("mark first: giving up puts the link back at once, and it is renewed while the move runs", async () => {
		const r = await streaming();
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		r.runner.cancel("wifi-busy");
		expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		const s = await streaming();
		s.receipt = { ok: false, reason: "share" };
		s.marks.onSet = () => s.marks.withdraw();
		await s.offer(moveOf(s));
		expect(s.writes("wlan0")).toEqual([X]);
		const before = s.marks.renewals;
		s.nm.startAttempt(s.r0, X);
		await s.run(1_000);
		expect(s.marks.renewals).toBe(before + 4);
		s.nm.finishAttempt(s.r0);
		await s.run(300);
	});

	test("a stream that ended takes a rescue with it", async () => {
		const r = await readyToMove();
		await r.offer({ ...moveOf(r, "rescue"), dead: {} as never });
		expect(r.why()).toEqual(["stream-changed"]);
	});
});

describe("decisions made while something is open", () => {
	test("of three only the last is sent, and only if decided again on fresh reads", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		expect(r.writes("wlan0")).toEqual([X]);
		await r.offer(r.intent("let-go", "move", "wlan0", Y));
		await r.offer(r.intent("split", "move", "wlan0", Y));
		const last = r.intent("hold", "lock", "wlan0", X);
		await r.offer(last);
		expect(
			r.events.flatMap((e) =>
				e.event === "superseded" ? [e.intent.rule] : [],
			),
		).toEqual(["let-go", "split"]);
		r.nm.runRoams();
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		expect(r.writes("wlan0")).toEqual([X]);
		// The next round decides something else: the kept one is not sent.
		await r.offer(null);
		expect(r.last("superseded")?.intent.rule).toBe("hold");
		expect(r.writes("wlan0")).toEqual([X]);
		const told = r.events.length;
		await r.offer(null);
		expect(r.events.length).toBe(told);
	});

	test("a kept one decided again goes out as that round's decision", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.nm.runRoams();
		const again = r.intent("let-go", "move", "wlan0", Y, { origin: X });
		await r.offer(again);
		r.at(0, () => r.nm.selfRoam(r.r1, O));
		await r.run(600);
		expect(r.ended()).toEqual(["settled"]);
		await r.offer(again);
		expect(r.last("superseded")).toBeUndefined();
		expect(r.why()).toEqual(["partner-not-locked"]);
	});

	test("stop and a user's command empty them", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.offer(r.intent("let-go", "move", "wlan0", Y));
		r.runner.cancel("wifi-busy");
		r.nm.runRoams();
		await r.run(600);
		await r.offer(null);
		expect(r.last("superseded")).toBeUndefined();
		const s = await readyToMove();
		s.runner.stop("stopped");
		const { changes } = s;
		await s.offer(moveOf(s));
		expect(s.writes("wlan0")).toEqual([]);
		// Nothing is tried, so nothing is refused and decided again.
		expect(s.events).toEqual([]);
		expect(s.changes).toBe(changes);
	});

	test("a rescue does not wait for a planned move that is not sent yet", async () => {
		const r = await readyToMove();
		r.stream = { state: "streaming", epoch: 1 };
		r.receipt = { ok: false, reason: "share" };
		await r.offer(moveOf(r));
		const rescue = { ...moveOf(r, "rescue"), dead: {} as never };
		await r.offer(rescue);
		await r.run(300);
		expect(r.why()).toEqual(["superseded"]);
		expect(r.marks.log.at(-1)).toBe("cancel wlan0");
		expect(r.changes).toBe(r.changesBefore + 1);
		await r.offer(rescue);
		expect(r.writes("wlan0")).toEqual([X]);
	});

	test("the same decision again leaves the preparation alone", async () => {
		const r = await readyToMove();
		r.aps.set(X, 5_000);
		await r.offer(moveOf(r));
		await r.offer(moveOf(r));
		await r.offer(null);
		// Nor does another planned move push it aside.
		await r.offer(r.intent("split", "move", "wlan0", Y));
		expect(r.why()).toEqual([]);
		expect(r.runner.preparing).toMatchObject({ rule: "let-go" });
		r.aps.set(X, 0);
		await r.run(600);
		expect(r.writes("wlan0")).toEqual([X]);
		r.nm.runRoams();
		await r.run(600);
		await r.offer(null);
		expect(
			r.events.flatMap((e) =>
				e.event === "superseded" ? [e.intent.rule] : [],
			),
		).toEqual(["split"]);
	});

	test("every end asks for a new round", async () => {
		const r = await readyToMove();
		const before = r.changes;
		await r.offer(moveOf(r));
		r.nm.runRoams();
		await r.run(600);
		expect(r.changes).toBe(before + 1);
	});
});

describe("the box gate", () => {
	const gateRead = async (r: Rig, iface: "wlan0" | "wlan1") => {
		const { station, sample } = await r.sample(iface);
		const scanning = r.nm.clientOf(r.dev(iface)).scanning;
		r.gate.read(iface, {
			station,
			sample,
			scanning,
			open: r.runner.openOn.includes(iface),
			nowMs: r.nm.now,
		});
	};
	/** An activation elsewhere takes a version between our tick and its read. */
	const strangerInTick = (r: Rig) => {
		r.nm.afterEach = (call) => {
			if (
				call.member === "GetAppliedConnection" &&
				call.path === r.counter.path &&
				r.nm.reapplies.at(-1)?.device === r.counter.path
			)
				r.nm.failedActivation();
		};
	};
	/** The partner's own steering is refused, with this reason. */
	const refused = async (r: Rig) => {
		r.nm.now += 25_000;
		r.round();
		r.events.length = 0;
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, null));
		await r.offer(r.intent("hold", "lock", "wlan1", r.nm.position(r.r1)));
		await r.run(600);
		return r.why();
	};

	test("a move that ended unproven keeps the box shut, until the radio moved", async () => {
		const r = await readyToMove();
		strangerInTick(r);
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(600);
		expect(r.ended()).toEqual(["ambiguous"]);
		await gateRead(r, "wlan0");
		expect(await refused(r)).toEqual(["roam-pending"]);
		r.nm.startAttempt(r.r0, X);
		r.nm.finishAttempt(r.r0);
		await gateRead(r, "wlan0");
		expect(await refused(r)).toEqual([]);
	});

	test("an operator's pin during a move: the client took it, the box is open", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y)));
		await r.run(2_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.gate.why("wlan0")).toBe("roam-pending");
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toBeNull();
	});

	test("one the client refused: shut from the read that ended the move", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		r.at(400, () => {
			r.nm.clientOf(r.r0).rejectSet = true;
			r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
		});
		await r.run(2_000);
		expect(r.ended()).toEqual(["taken-over"]);
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
	});

	test("the same before the first read of the move, and before its read-back", async () => {
		for (const before of ["read", "read-back"]) {
			const r = await readyToMove();
			const pin = () => {
				r.nm.clientOf(r.r0).rejectSet = true;
				r.nm.operatorReapply(r.r0, (s) => withBssid(s, Y));
			};
			if (before === "read-back")
				r.nm.afterEach = () => {
					const op = r.runnerOps().get("wlan0") as
						| { phase: string }
						| undefined;
					if (op?.phase !== "confirm") return;
					r.nm.afterEach = null;
					pin();
				};
			await r.offer(moveOf(r));
			if (before === "read") pin();
			await r.run(2_000);
			expect(r.ended()).toEqual(["taken-over"]);
			expect(r.gate.why("wlan0")).toBe("lock-mismatch");
		}
	});

	test("a clear the client refused is marked as that, on the version it left", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r1).rejectSet = true;
		await r.offer(r.intent("sweep", "clear", "wlan1", null));
		await r.run(600);
		expect(r.gate.closed()).toEqual({ radio: "wlan1", why: "set-rejected" });
		await gateRead(r, "wlan1");
		expect(r.gate.why("wlan1")).toBe("set-rejected");
		r.nm.clientOf(r.r1).rejectSet = false;
		r.nm.operatorReapply(r.r1, (s) => withBssid(s, Y));
		await r.flush();
		await gateRead(r, "wlan1");
		expect(r.gate.closed()).toBeNull();
	});

	test("a move that ended unproven is looked at once more: the client may have refused it", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r0).rejectSet = true;
		strangerInTick(r);
		await r.offer(moveOf(r));
		r.nm.afterEach = null;
		await r.run(600);
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.gate.why("wlan0")).toBe("lock-mismatch");
	});

	test("so is one whose fence could not be proven", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.holdReapplies = true;
		r.nm.afterEach = (c) => {
			if (c.path === r.counter.path && r.nm.held.length > 0) r.nm.releaseHeld();
		};
		await r.offer(moveOf(r));
		r.nm.holdReapplies = false;
		strangerInTick(r);
		r.nm.clientDirect(r.r0, null);
		await r.run(26_000);
		r.nm.afterEach = null;
		expect(r.last("fence")).toMatchObject({ count: 1 });
		expect(r.ended()).toEqual(["ambiguous"]);
		expect(r.gate.why("wlan0")).toBe("lock-mismatch");
	});

	test("a client changed behind NetworkManager marks the radio as the move ends", async () => {
		const r = await readyToMove();
		await r.offer(moveOf(r));
		await r.run(300);
		r.nm.clientDirect(r.r0, null);
		await r.run(600);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
	});

	test("a refused write of another under a lost link is found, and no operation opens after", async () => {
		const r = new Rig(O, Y);
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, O));
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual(["wlan0"]);
		r.nm.clientOf(r.r0).rejectSet = true;
		r.nm.operatorReapply(r.r0, (s) => withBssid(s, null));
		await r.run(600);
		expect(r.ended()).toEqual(["lock-mismatch"]);
		expect(r.gate.marked("wlan0")).toBe(true);
		await r.look("wlan0");
		expect(r.runner.openOn).toEqual([]);
	});

	test("a client restarted under our lock shuts the box, and nothing is written", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		const before = r.writes("wlan0").length;
		r.nm.restartClientKeepingActivation(r.r0);
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		await r.run(600);
		expect(r.runner.openOn).toEqual([]);
		expect(r.writes("wlan0")).toHaveLength(before);
	});

	test("the partner's lost link is cleared while the box is shut", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		r.round();
		r.nm.clientDirect(r.r0, null);
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toEqual({ radio: "wlan0", why: "lock-mismatch" });
		r.nm.linkLoss(r.r1);
		await r.look("wlan1");
		expect(r.lock("wlan1")).toBeNull();
		r.nm.selfRoam(r.r1, Y);
		await r.run(600);
		expect(r.ended()).toEqual(["cleared"]);
	});

	test("a lost link on a radio with a roam to come opens its operation", async () => {
		const r = await readyToMove();
		await r.locked("wlan0");
		const { station } = await r.sample("wlan0");
		r.gate.pending("wlan0", station, { bssid: O, t: 1 }, X);
		r.nm.linkLoss(r.r0);
		await r.look("wlan0");
		expect(r.lock("wlan0")).toBeNull();
		expect(r.runner.openOn).toEqual(["wlan0"]);
	});

	test("a radio marked between the decision and the send stops it", async () => {
		const r = await readyToMove();
		r.reserved = async () => {
			r.nm.clientDirect(r.r1, null);
			await gateRead(r, "wlan1");
			return false;
		};
		await r.offer(moveOf(r));
		expect(r.why()).toEqual(["lock-mismatch"]);
		expect(r.writes("wlan0")).toEqual([]);
	});

	test("our own write on its way to the client marks nothing", async () => {
		const r = await readyToMove();
		r.nm.clientOf(r.r0).rejectSet = true;
		await r.offer(moveOf(r));
		await gateRead(r, "wlan0");
		expect(r.gate.closed()).toBeNull();
	});
});
