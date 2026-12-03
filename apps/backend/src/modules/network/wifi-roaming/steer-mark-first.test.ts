import { describe, expect, test } from "bun:test";
import {
	MARK_LIST_MS,
	MARK_READ_MS,
	type MarkPort,
	markFirst,
} from "./steer-mark-first.ts";
import {
	type PlannedBaseline,
	RECEIPT_MAX_MS,
	type ReceiptResult,
} from "./steer-receipt.ts";

const baseline = { mover: "wlan0" } as PlannedBaseline;
const OK: ReceiptResult = { ok: true, baseline };
const NO: ReceiptResult = { ok: false, reason: "delivery" };

type State = ReturnType<MarkPort["state"]>;
const marked = (withdrawal: "withdrawn" | "not-out"): State => ({
	state: "marked",
	phase: "pending",
	withdrawal,
});

/** Runs the steps on a fake clock; `at` sees each read before it happens. */
async function run(
	at: (n: number, w: World) => void,
	receipt: (sinceMs: number, w: World) => ReceiptResult = () => OK,
) {
	const w: World = {
		now: 1_000,
		state: marked("not-out"),
		dropped: null,
		log: [],
	};
	let n = 0;
	at(0, w);
	const result = await markFirst(
		{
			marks: {
				set: (iface, ifindex) => {
					w.log.push(`set ${iface} ${ifindex}`);
					return w.refuse ?? { ok: true };
				},
				renew: () => void w.log.push("renew"),
				release: () => void w.log.push("release"),
				cancel: () => void w.log.push("cancel"),
				state: () => w.state,
				holding: () => false,
			},
			monotonicMs: () => w.now,
			wait: async (ms) => {
				expect(ms).toBe(MARK_READ_MS);
				if (w.now === undefined) return;
				w.now += ms;
				n += 1;
				if (n > 200) throw new Error("endless");
				at(n, w);
			},
			receipt: (want) => {
				w.log.push(`receipt ${want.mover} ${want.path} ${want.sinceMs}`);
				return receipt(want.sinceMs, w);
			},
		},
		"wlan0",
		3,
		() => w.dropped,
	);
	return { result, w };
}
type World = {
	now: number | undefined;
	state: State;
	dropped: string | null;
	log: string[];
	refuse?: ReturnType<MarkPort["set"]>;
};

describe("taking the link out first", () => {
	test("waits until the sender dropped it, then for a report from after that", async () => {
		const { result, w } = await run(
			(n, w) => {
				if (n === 3) w.state = marked("withdrawn");
			},
			(_since, w) => ((w.now ?? 0) >= 2_500 ? OK : NO),
		);
		expect(result).toEqual({ ok: true, baseline });
		expect(w.log.slice(0, 4)).toEqual([
			"set wlan0 3",
			"renew",
			"renew",
			"renew",
		]);
		// Asked for nothing before it was out, and always from that moment on.
		expect(w.log.filter((l) => l.startsWith("receipt"))).toEqual(
			[1_750, 2_000, 2_250, 2_500].map(() => "receipt wlan0 mark-first 1750"),
		);
		expect(w.log).not.toContain("cancel");
		expect(w.now).toBe(2_500);
	});

	test("without such a report in time the link goes back", async () => {
		const { result, w } = await run(
			(_n, w) => {
				w.state = marked("withdrawn");
			},
			() => NO,
		);
		expect(result).toEqual({ ok: false, why: "no-receipt delivery" });
		expect(w.now).toBe(1_000 + RECEIPT_MAX_MS);
		expect(w.log.at(-1)).toBe("cancel");
	});

	test("a mark that ended, or is gone, sends nothing and leaves none behind", async () => {
		for (const [state, why] of [
			[{ state: "ended", reason: "survivor-lost" }, "survivor-lost"],
			[undefined, "mark-gone"],
		] as [State, string][]) {
			const { result, w } = await run((n, w) => {
				if (n === 2) w.state = state;
			});
			expect(result).toEqual({ ok: false, why });
			expect(w.log.at(-1)).toBe("cancel");
			expect(w.log.some((l) => l.startsWith("receipt"))).toBe(false);
		}
	});

	test("with no list written without the link it goes back", async () => {
		const { result, w } = await run(() => {});
		expect(result).toEqual({ ok: false, why: "no-withdrawal" });
		expect(w.now).toBe(1_000 + MARK_LIST_MS);
		expect(w.log.at(-1)).toBe("cancel");
	});

	test("a list just in time has its own five seconds", async () => {
		const late = MARK_LIST_MS / MARK_READ_MS - 1;
		const { result } = await run((n, w) => {
			if (n === late)
				w.state = { ...marked("not-out"), withdrawal: "out" } as State;
			if (n === late + 10) w.state = marked("withdrawn");
		});
		expect(result.ok).toBe(true);
	});

	test("a given-up move puts the link back, even with a good report there", async () => {
		const { result, w } = await run((n, w) => {
			if (n !== 1) return;
			w.state = marked("withdrawn");
			w.dropped = "wifi-busy";
		});
		expect(result).toEqual({ ok: false, why: "wifi-busy" });
		expect(w.log.at(-1)).toBe("cancel");
	});

	test("without a clock it ends too", async () => {
		const { result, w } = await run((n, w) => {
			if (n === 1) w.now = undefined;
		});
		expect(result).toEqual({ ok: false, why: "clock" });
		expect(w.log.at(-1)).toBe("cancel");
	});

	test("a refused mark was never set, so nothing is taken back", async () => {
		const { result, w } = await run((_n, w) => {
			w.refuse = { ok: false, reason: "no-session" };
		});
		expect(result).toEqual({ ok: false, why: "no-session" });
		expect(w.log).toEqual(["set wlan0 3"]);
	});
});
