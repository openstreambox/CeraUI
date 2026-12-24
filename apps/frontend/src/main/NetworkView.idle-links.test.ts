// @vitest-environment jsdom
/**
 * "Stale" beside a link says that the box has stopped reporting it, on the
 * Network page and in the bar at the bottom. A link kept in reserve repeats
 * itself for minutes, the same signal and the same few keepalive bytes, and a
 * phone that slept gets back what it had: neither makes a link old.
 */
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	COMPILE_MS,
	compileTab,
	flushReplies,
	resetTab,
	ScriptedSocket,
	start,
} from "../tests/harness/scripted-socket";

vi.mock("$lib/env", () => ({ getRpcSocketUrl: () => "ws://test.local/ws" }));

/** How often the links were worked out: each time costs a redraw. */
const facts = vi.hoisted(() => ({ derived: 0 }));
vi.mock("$lib/stores/hud/derive", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("$lib/stores/hud/derive")>();
	return {
		...actual,
		deriveHudState: (...args: Parameters<typeof actual.deriveHudState>) => {
			facts.derived += 1;
			return actual.deriveHudState(...args);
		},
	};
});

const MODEM_STATUS = {
	connection: "connected",
	network: "Operator",
	network_type: "4G",
	signal: 72,
	roaming: false,
};
const MODEM = {
	ifname: "wwan0",
	name: "Modem A",
	network_type: { supported: ["4g"], active: "4g" },
};
const WIFI = {
	"0": {
		ifname: "wlan0",
		conn: "0b1f6a52-0000-4000-8000-000000000001",
		hw: "Wi-Fi radio",
		saved: {},
		available: [
			{ active: true, ssid: "Venue", signal: 61, security: "WPA2", freq: 5180 },
		],
	},
};

/** eth0 carries a stream or this page; the other two only stay reachable. */
function netif(second: number) {
	const reserve = { tp: 411, enabled: true, tx_bps: 657, rx_bps: 657 };
	return {
		eth0: {
			tp: 900_000 + second,
			enabled: true,
			ip: "192.0.2.10",
			ethRole: "uplink",
			tx_bps: 1_440_000 + second,
			rx_bps: 90_000,
		},
		wwan0: { ...reserve, ip: "198.51.100.7" },
		wlan0: { ...reserve, ip: "203.0.113.5" },
	};
}

/** Everything the box says of its links to a page that has just signed in. */
function linksAtSignIn(box: ScriptedSocket) {
	box.push({
		status: { modems: { "0": { ...MODEM, status: MODEM_STATUS } }, wifi: WIFI },
	});
	box.push({ netif: netif(0) });
}

/**
 * The box goes on for `seconds`, each list at its own pace: the interfaces
 * every 5 s, the modems every 30 s, the first of each a full interval after the
 * call. `without` names a list that has stopped.
 */
async function go(
	box: ScriptedSocket,
	seconds: number,
	{
		without,
		eachSecond,
	}: {
		without?: "interfaces" | "modems";
		eachSecond?: (second: number) => void;
	} = {},
) {
	for (let second = 1; second <= seconds; second += 1) {
		await vi.advanceTimersByTimeAsync(1_000);
		box.push({ sensors: { "SoC temperature": "48.1 °C" } });
		if (second % 5 === 0 && without !== "interfaces")
			box.push({ netif: netif(second) });
		if (second % 30 === 0 && without !== "modems")
			box.push({ status: { modems: { "0": { status: MODEM_STATUS } } } });
		await flushReplies();
		eachSecond?.(second);
	}
}

function streams(box: ScriptedSocket, streaming: boolean) {
	box.push({
		status: {
			is_streaming: streaming,
			stream_lifecycle: streaming ? "streaming" : "idle",
		},
	});
}

/** A signed-in page with the Network page and the bar on it. */
async function page(streaming: boolean) {
	const tab = await start();
	await tab.signIn();
	const { registerAllNamespaces } = await import("@ceraui/i18n/eager");
	registerAllNamespaces();
	const { render } = await import("@testing-library/svelte");
	const { default: NetworkView } = await import("./NetworkView.svelte");
	const { default: HudBar } = await import("./HudBar.svelte");
	render(NetworkView);
	render(HudBar);
	streams(tab.first, streaming);
	linksAtSignIn(tab.first);
	await flushReplies();
	expect(linksInBar()).toHaveLength(3);
	expect(oldLinks()).toEqual([]);
	return tab;
}

function linksInBar(): string[] {
	return [...document.querySelectorAll("[data-link-badge]")].map(
		(badge) => badge.getAttribute("aria-label") ?? "",
	);
}

/** Every link shown as old, by the page and by the bar. */
function oldLinks(): string[] {
	return [
		...[
			...document.querySelectorAll<HTMLElement>("[data-stale-interface]"),
		].map((mark) => mark.dataset.staleInterface ?? ""),
		...linksInBar()
			.filter((label) => label.includes("Stale"))
			.map((label) => `bar: ${label}`),
	].sort();
}

function setHidden(hidden: boolean) {
	Object.defineProperty(document, "hidden", {
		configurable: true,
		get: () => hidden,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeAll(async () => {
	await compileTab();
	await import("./NetworkView.svelte");
	await import("./HudBar.svelte");
}, COMPILE_MS);
beforeEach(resetTab);
afterEach(async () => {
	const { cleanup } = await import("@testing-library/svelte");
	cleanup();
	const { destroyHudStore } = await import("$lib/stores/hud.svelte");
	destroyHudStore();
	const { rpcClient } = await import("$lib/rpc/client");
	rpcClient.disconnect();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(document, "hidden");
});

describe("a link that says the same again", () => {
	it("is not old while a stream runs over another one", async () => {
		const { first } = await page(true);
		await go(first, 180, {
			eachSecond: (second) =>
				expect(oldLinks(), `after ${second} s`).toEqual([]),
		});
	});

	it("is not old once the box is heard again after the phone slept", async () => {
		const { first } = await page(false);
		await go(first, 30);
		setHidden(true);
		// The page stood still: the time went on, its timers did not.
		vi.setSystemTime(Date.now() + 600_000);
		setHidden(false);
		await go(first, 30);
		expect(oldLinks()).toEqual([]);
	});

	it("is not old once the box is back after a loss", async () => {
		const { first } = await page(false);
		await go(first, 30);
		first.close();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(oldLinks()).not.toEqual([]);

		const second = ScriptedSocket.instances.at(-1);
		if (second?.readyState !== ScriptedSocket.CONNECTING)
			throw new Error("The page has not dialled");
		second.open();
		await flushReplies();
		second.reply("auth.login", { success: true });
		await flushReplies();
		streams(second, false);
		linksAtSignIn(second);
		await flushReplies();
		expect(oldLinks()).toEqual([]);
	});

	it("draws nothing anew", async () => {
		const { first } = await page(false);
		await go(first, 30, { without: "interfaces" });
		const before = facts.derived;
		await go(first, 60, { without: "interfaces" });
		expect(facts.derived).toBe(before);
	});
});

describe("a list of links the box no longer sends", () => {
	it.each([
		["while a stream runs", true],
		["while nothing streams", false],
	])(
		"makes the modems old after three missed reports %s, until the next one",
		async (_when, streaming) => {
			const { first } = await page(streaming);
			await go(first, 30);
			await go(first, 89, {
				without: "modems",
				eachSecond: (second) =>
					expect(oldLinks(), `after ${second} s`).toEqual([]),
			});
			await go(first, 1, { without: "modems" });
			expect(oldLinks()).toEqual(["bar: Network L2: 72%, Stale", "wwan0"]);

			first.push({ status: { modems: { "0": { status: MODEM_STATUS } } } });
			await flushReplies();
			expect(oldLinks()).toEqual([]);
		},
	);

	it("makes every interface old after three missed reports of a stream", async () => {
		const { first } = await page(true);
		await go(first, 30);
		await go(first, 14, {
			without: "interfaces",
			eachSecond: (second) =>
				expect(oldLinks(), `after ${second} s`).toEqual([]),
		});
		await go(first, 1, { without: "interfaces" });
		expect(oldLinks()).toEqual([
			"bar: Network L1: 61%, Stale",
			"bar: Network L2: 72%, Stale",
			"bar: Network L3: No data, Stale",
			"eth0",
			"wlan0",
			"wwan0",
		]);

		first.push({ netif: netif(1) });
		await flushReplies();
		expect(oldLinks()).toEqual([]);
	});

	it("is no sign of anything while nothing streams: the box sends the interfaces on a change", async () => {
		const { first } = await page(false);
		await go(first, 120, { without: "interfaces" });
		// Looks the clock up again, as a phone taken out of a pocket does.
		setHidden(true);
		setHidden(false);
		await flushReplies();
		expect(oldLinks()).toEqual([]);

		// A stream moves bytes on them again, so its first report is still due.
		streams(first, true);
		await go(first, 4, {
			without: "interfaces",
			eachSecond: (second) =>
				expect(oldLinks(), `${second} s into the stream`).toEqual([]),
		});
	});
});

it("marks a non-responding modem stale in Network and the bar while another modem keeps reporting, and clears on recovery", async () => {
	const modemB = {
		ifname: "wwan1",
		name: "Modem B",
		network_type: { supported: ["4g"], active: "4g" },
	};
	const modemBStatus = { ...MODEM_STATUS, signal: 65 };
	const { first } = await page(true);
	first.push({
		status: {
			modems: {
				"0": {
					...MODEM,
					status: MODEM_STATUS,
					availability_reason: "modem_not_responding",
				},
				"1": { ...modemB, status: modemBStatus },
			},
		},
	});
	first.push({
		netif: {
			...netif(1),
			wwan1: {
				tp: 411,
				enabled: true,
				tx_bps: 657,
				rx_bps: 657,
				ip: "198.51.100.8",
			},
		},
	});
	await flushReplies();

	for (let second = 1; second <= 95; second += 1) {
		await vi.advanceTimersByTimeAsync(1_000);
		if (second % 5 === 0) {
			first.push({
				netif: {
					...netif(second + 1),
					wwan1: {
						tp: 411,
						enabled: true,
						tx_bps: 657,
						rx_bps: 657,
						ip: "198.51.100.8",
					},
				},
			});
		}
		if (second % 30 === 0) {
			first.push({
				status: {
					modems: {
						"0": {
							status: MODEM_STATUS,
							availability_reason: "modem_not_responding",
						},
						"1": { status: modemBStatus },
					},
				},
			});
		}
		await flushReplies();
	}

	const rows = [
		...document.querySelectorAll<HTMLElement>('[data-testid="modem-row"]'),
	];
	expect(rows.some((row) => row.dataset.modemState === "not-responding")).toBe(
		true,
	);
	expect(oldLinks()).toEqual(["bar: Network L2: 72%, Stale", "wwan0"]);

	first.push({
		status: {
			modems: {
				"0": { status: MODEM_STATUS, availability_reason: "" },
				"1": { status: modemBStatus },
			},
		},
	});
	await flushReplies();
	expect(oldLinks()).toEqual([]);
});
