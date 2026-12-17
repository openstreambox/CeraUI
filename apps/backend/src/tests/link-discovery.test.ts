import { afterEach, describe, expect, test } from "bun:test";
import {
	type LinkLookingStatus,
	linkLookingStatus,
	MODEMS_LOOKING_UPTIME_S,
	noteLinksListed,
	RESTART_LOOKING_MS,
	resetLinkDiscoveryForTest,
	settleLinkDiscoveryForTest,
	WIFI_LOOKING_UPTIME_S,
} from "../modules/network/link-discovery.ts";

const NONE = { wifi: {}, modems: {} };
const A_RADIO = { wlan0: {} };
const A_MODEM = { "7": {} };

// One clock drives both the kernel's uptime and this process's age, and runs
// the timers that fall due as it moves.
function boot(start: { uptimeS: number; processAgeMs: number }) {
	let elapsedMs = 0;
	const published: Partial<LinkLookingStatus>[] = [];
	const timers = new Map<object, { at: number; run: () => void }>();
	resetLinkDiscoveryForTest({
		kernelUptimeS: () => start.uptimeS + elapsedMs / 1000,
		processAgeMs: () => start.processAgeMs + elapsedMs,
		setTimer: (run, ms) => {
			const handle = {};
			timers.set(handle, { at: elapsedMs + ms, run });
			return handle as ReturnType<typeof setTimeout>;
		},
		clearTimer: (handle) => {
			timers.delete(handle);
		},
		publish: (status) => {
			published.push(status);
		},
	});
	return {
		published,
		pendingTimers: () => timers.size,
		advance(ms: number) {
			const target = elapsedMs + ms;
			for (;;) {
				const due = [...timers.entries()]
					.filter(([, timer]) => timer.at <= target)
					.sort(([, a], [, b]) => a.at - b.at)[0];
				if (!due) break;
				timers.delete(due[0]);
				elapsedMs = due[1].at;
				due[1].run();
			}
			elapsedMs = target;
		},
	};
}

afterEach(() => settleLinkDiscoveryForTest());

describe("an empty list while the device starts", () => {
	test("both kinds are looked for early in a boot, each up to its own uptime", () => {
		const clock = boot({ uptimeS: 12, processAgeMs: 2_000 });
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: true,
			modems_looking: true,
		});

		// One second before the Wi-Fi bound, then at it.
		clock.advance((WIFI_LOOKING_UPTIME_S - 12 - 1) * 1000);
		expect(linkLookingStatus(NONE).wifi_looking).toBe(true);
		expect(clock.published).toEqual([]);
		clock.advance(1000);
		expect(clock.published).toEqual([{ wifi_looking: false }]);
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: false,
			modems_looking: true,
		});

		clock.advance((MODEMS_LOOKING_UPTIME_S - WIFI_LOOKING_UPTIME_S) * 1000);
		expect(clock.published).toEqual([
			{ wifi_looking: false },
			{ modems_looking: false },
		]);
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: false,
			modems_looking: false,
		});
		expect(clock.pendingTimers()).toBe(0);
	});

	test("a backend started on a device that is long up looks for a short while only", () => {
		const clock = boot({ uptimeS: 86_400, processAgeMs: 1_000 });
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: true,
			modems_looking: true,
		});
		clock.advance(RESTART_LOOKING_MS - 1_000 - 1);
		expect(clock.published).toEqual([]);
		clock.advance(1);
		expect(clock.published).toEqual([
			{ wifi_looking: false },
			{ modems_looking: false },
		]);
	});

	test("a device that is long up, with a backend that is too, is not looking", () => {
		const clock = boot({ uptimeS: 86_400, processAgeMs: 3_600_000 });
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: false,
			modems_looking: false,
		});
		expect(clock.pendingTimers()).toBe(0);
		expect(clock.published).toEqual([]);
	});

	test("the later of the two clocks decides", () => {
		// Up for 40 s, backend restarted 1 s ago: the restart window outlasts the
		// Wi-Fi uptime bound.
		const clock = boot({ uptimeS: 40, processAgeMs: 1_000 });
		linkLookingStatus(NONE);
		clock.advance((WIFI_LOOKING_UPTIME_S - 40) * 1000);
		expect(clock.published).toEqual([]);
		clock.advance(RESTART_LOOKING_MS - 1_000 - 5_000);
		expect(clock.published).toEqual([{ wifi_looking: false }]);
	});
});

describe("the first radio or modem row", () => {
	test("ends looking for its kind at once, and tells the clients that were told", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		linkLookingStatus(NONE);

		noteLinksListed("wifi", A_RADIO);
		expect(clock.published).toEqual([{ wifi_looking: false }]);
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: false,
			modems_looking: true,
		});

		noteLinksListed("modems", A_MODEM);
		expect(clock.published).toEqual([
			{ wifi_looking: false },
			{ modems_looking: false },
		]);
		expect(clock.pendingTimers()).toBe(0);

		// Nothing more when the bounds pass.
		clock.advance(120_000);
		expect(clock.published).toHaveLength(2);
	});

	test("ends it for good: a list that empties later is empty, not looked for", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		expect(linkLookingStatus({ wifi: A_RADIO, modems: A_MODEM })).toEqual({
			wifi_looking: false,
			modems_looking: false,
		});
		// Unplugged again, still inside both bounds.
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: false,
			modems_looking: false,
		});
		expect(clock.published).toEqual([]);
	});

	test("says nothing when no client was told it was looking", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		noteLinksListed("wifi", A_RADIO);
		noteLinksListed("modems", A_MODEM);
		expect(clock.published).toEqual([]);
	});

	test("an empty frame changes nothing", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		linkLookingStatus(NONE);
		noteLinksListed("wifi", {});
		noteLinksListed("modems", {});
		expect(clock.published).toEqual([]);
		expect(linkLookingStatus(NONE)).toEqual({
			wifi_looking: true,
			modems_looking: true,
		});
	});
});

describe("what a snapshot owes its client", () => {
	test("every snapshot carries both flags as booleans, never a missing field", () => {
		boot({ uptimeS: 86_400, processAgeMs: 3_600_000 });
		const status = linkLookingStatus(NONE);
		expect(Object.keys(status).sort()).toEqual([
			"modems_looking",
			"wifi_looking",
		]);
		expect(status.wifi_looking).toBe(false);
		expect(status.modems_looking).toBe(false);
	});

	test("several snapshots that answered looking get one closing frame per kind", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		linkLookingStatus(NONE);
		linkLookingStatus(NONE);
		linkLookingStatus(NONE);
		expect(clock.pendingTimers()).toBe(2);
		clock.advance(120_000);
		expect(clock.published).toEqual([
			{ wifi_looking: false },
			{ modems_looking: false },
		]);
	});

	test("a snapshot that lists the first radio tells no other client; the frame that lists it does", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		// One client was told "looking" and holds an empty list.
		linkLookingStatus(NONE);
		// A second client's snapshot is built with the radio already known.
		expect(linkLookingStatus({ wifi: A_RADIO, modems: {} }).wifi_looking).toBe(
			false,
		);
		expect(clock.published).toEqual([]);
		// The frame that lists the radio to every client has gone out.
		noteLinksListed("wifi", A_RADIO);
		expect(clock.published).toEqual([{ wifi_looking: false }]);
		noteLinksListed("wifi", A_RADIO);
		expect(clock.published).toHaveLength(1);
	});

	test("when that frame never comes, the bound still ends it for the first client", () => {
		const clock = boot({ uptimeS: 10, processAgeMs: 1_000 });
		linkLookingStatus(NONE);
		linkLookingStatus({ wifi: {}, modems: A_MODEM });
		expect(clock.published).toEqual([]);
		clock.advance(120_000);
		expect(clock.published).toEqual([
			{ wifi_looking: false },
			{ modems_looking: false },
		]);
	});

	test("a timer that fires ahead of its clocks waits for them", () => {
		let uptimeS = 10;
		const published: Partial<LinkLookingStatus>[] = [];
		const runs: Array<() => void> = [];
		resetLinkDiscoveryForTest({
			kernelUptimeS: () => uptimeS,
			processAgeMs: () => 3_600_000,
			setTimer: (run) => {
				runs.push(run);
				return {} as ReturnType<typeof setTimeout>;
			},
			clearTimer: () => {},
			publish: (status) => {
				published.push(status);
			},
		});
		expect(linkLookingStatus({ wifi: {}, modems: A_MODEM }).wifi_looking).toBe(
			true,
		);
		expect(runs).toHaveLength(1);
		// Fired with the uptime still a moment short of the bound.
		uptimeS = WIFI_LOOKING_UPTIME_S - 0.01;
		runs[0]?.();
		expect(published).toEqual([]);
		expect(runs).toHaveLength(2);
		uptimeS = WIFI_LOOKING_UPTIME_S;
		runs[1]?.();
		expect(published).toEqual([{ wifi_looking: false }]);
	});
});

test("a test that sets no clocks sees a device that is long up", () => {
	// The clocks the test preload installs, not ones this file sets.
	resetLinkDiscoveryForTest();
	expect(linkLookingStatus(NONE)).toEqual({
		wifi_looking: false,
		modems_looking: false,
	});
});
