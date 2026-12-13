import { describe, expect, it } from "vitest";

import {
	draftFromPolicy,
	dropIndex,
	listedInterfaces,
	moveKind,
	orderFromPriorities,
	policyFromDraft,
	prioritiesFromOrder,
	resolveLinkName,
	sameDraft,
	setShare,
	summarize,
	tiers,
} from "./sharing-policy-view";

describe("order from the backend numbers", () => {
	it("reads equal numbers as one shared place, in the backend's tie-break order", () => {
		expect(orderFromPriorities({ wired: 0, cellular: 0, wifi: 0 })).toEqual({
			kinds: ["wired", "wifi", "cellular"],
			sharesWithAbove: [false, true, true],
		});
	});

	it("sorts by number, lowest first, whatever the spacing", () => {
		expect(orderFromPriorities({ wired: 100, cellular: 0, wifi: 37 })).toEqual({
			kinds: ["cellular", "wifi", "wired"],
			sharesWithAbove: [false, false, false],
		});
	});

	it("keeps a partial tie", () => {
		expect(orderFromPriorities({ wired: 5, cellular: 60, wifi: 5 })).toEqual({
			kinds: ["wired", "wifi", "cellular"],
			sharesWithAbove: [false, true, false],
		});
	});
});

describe("numbers from the order", () => {
	it("writes tiers 0, 10, 20 and repeats a tier for a shared place", () => {
		expect(
			prioritiesFromOrder({
				kinds: ["cellular", "wired", "wifi"],
				sharesWithAbove: [false, false, true],
			}),
		).toEqual({ cellular: 0, wired: 10, wifi: 10 });
	});

	it("round-trips every ordering a policy can express", () => {
		const values = [0, 10, 20];
		for (const wired of values)
			for (const cellular of values)
				for (const wifi of values) {
					const priorities = { wired, cellular, wifi };
					const back = prioritiesFromOrder(orderFromPriorities(priorities));
					// Same winner sets: equal stays equal, lower stays lower.
					for (const a of ["wired", "cellular", "wifi"] as const)
						for (const b of ["wired", "cellular", "wifi"] as const)
							expect(Math.sign(back[a] - back[b])).toBe(
								Math.sign(priorities[a] - priorities[b]),
							);
				}
	});
});

describe("moving and grouping", () => {
	const ordered = {
		kinds: ["wired", "wifi", "cellular"] as const,
		sharesWithAbove: [false, false, false],
	};
	const partial = {
		kinds: ordered.kinds,
		sharesWithAbove: [false, true, false],
	};

	it("keeps the group slots where they are and moves the kinds through them", () => {
		// Ethernet + Wi-Fi used first, Cellular as backup. Moving Cellular up puts
		// it in the first group and Wi-Fi drops into the backup slot.
		expect(moveKind(partial, 2, 1)).toEqual({
			kinds: ["wired", "cellular", "wifi"],
			sharesWithAbove: [false, true, false],
		});
	});

	it("swaps single-link groups", () => {
		expect(moveKind(ordered, 2, 0)).toEqual({
			kinds: ["cellular", "wired", "wifi"],
			sharesWithAbove: [false, false, false],
		});
	});

	it("ignores moves past either end", () => {
		expect(moveKind(ordered, 0, -1)).toBe(ordered);
		expect(moveKind(ordered, 2, 3)).toBe(ordered);
	});

	it("joins or splits only below the top", () => {
		expect(setShare(ordered, 0, true)).toBe(ordered);
		expect(setShare(ordered, 1, true).sharesWithAbove).toEqual([
			false,
			true,
			false,
		]);
	});

	it("lists the groups with their start index", () => {
		expect(tiers(partial)).toEqual([
			{ start: 0, kinds: ["wired", "wifi"] },
			{ start: 2, kinds: ["cellular"] },
		]);
		expect(tiers(ordered).map((tier) => tier.start)).toEqual([0, 1, 2]);
	});
});

describe("drafts", () => {
	const policy = {
		mode: "automatic" as const,
		priorities: { wired: 0, cellular: 70, wifi: 30 },
		administrativelyDown: ["wwan1", "eth0", "wwan1"],
	};

	it("normalises numbers and the down list on the way back", () => {
		expect(policyFromDraft(draftFromPolicy(policy))).toEqual({
			mode: "automatic",
			priorities: { wired: 0, wifi: 10, cellular: 20 },
			administrativelyDown: ["eth0", "wwan1"],
		});
	});

	it("treats spacing-only differences as the same policy", () => {
		const respaced = draftFromPolicy({
			...policy,
			priorities: { wired: 1, cellular: 3, wifi: 2 },
		});
		expect(sameDraft(draftFromPolicy(policy), respaced)).toBe(true);
		expect(
			sameDraft(draftFromPolicy(policy), { ...respaced, mode: "wired-only" }),
		).toBe(false);
		expect(
			sameDraft(draftFromPolicy(policy), { ...respaced, down: ["eth0"] }),
		).toBe(false);
	});
});

describe("summary", () => {
	const base = {
		mode: "automatic" as const,
		priorities: { wired: 0, cellular: 0, wifi: 0 },
		administrativelyDown: [],
	};

	it("says all links when every kind shares the first place", () => {
		expect(summarize(draftFromPolicy(base)).kind).toBe("all");
	});

	it("names the first place when there is an order", () => {
		const summary = summarize(
			draftFromPolicy({
				...base,
				priorities: { wired: 0, wifi: 0, cellular: 10 },
			}),
		);
		expect(summary.kind).toBe("ordered");
		expect(summary.groups[0]).toEqual(["wired", "wifi"]);
	});

	it("reports forced modes and switched-off links", () => {
		const summary = summarize(
			draftFromPolicy({
				...base,
				mode: "cellular-only",
				administrativelyDown: ["wwan1"],
			}),
		);
		expect(summary.kind).toBe("cellular-only");
		expect(summary.down).toEqual(["wwan1"]);
	});
});

describe("helpers", () => {
	it("lists live interfaces and keeps switched-off ones that are gone", () => {
		expect(listedInterfaces(["eth0", "wwan0"], ["wwan9", "eth0"])).toEqual([
			"eth0",
			"wwan0",
			"wwan9",
		]);
	});

	it("finds the drop place from row midpoints, skipping the dragged row", () => {
		const mids = [10, 30, 50];
		expect(dropIndex(5, mids, 2)).toBe(0);
		expect(dropIndex(35, mids, 0)).toBe(1);
		expect(dropIndex(60, mids, 0)).toBe(2);
		expect(dropIndex(20, mids, 1)).toBe(1);
	});
});

describe("link names", () => {
	const shared = (names: Record<string, string>) => (iface: string) =>
		names[iface] ?? iface;

	it("prefers the shared name the rest of the app uses", () => {
		expect(
			resolveLinkName(
				"wwan0",
				shared({ wwan0: "T-Mobile · RM520N" }),
				"Quectel RM520N-GL",
			),
		).toBe("T-Mobile · RM520N");
	});

	it("takes the uplink's own device name over a generic label", () => {
		expect(
			resolveLinkName(
				"wwan0",
				shared({ wwan0: "Modem 1" }),
				"Quectel RM520N-GL",
			),
		).toBe("Quectel RM520N-GL");
	});

	it("falls back to the generic label, and to nothing when only the kernel name is known", () => {
		expect(resolveLinkName("wwan0", shared({ wwan0: "Modem 1" }))).toBe(
			"Modem 1",
		);
		expect(resolveLinkName("odd0", shared({}))).toBeUndefined();
		expect(resolveLinkName("wwan0")).toBeUndefined();
	});
});
