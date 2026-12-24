// @vitest-environment jsdom
/**
 * When the box was last heard, as the bar at the bottom and its "Status" sheet
 * tell it. A box in good order repeats itself: a board at a steady temperature
 * sends the same reading every second, and a stream that runs as asked reports
 * no change for hours. The same words again are news too: the box is there.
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
	type ScriptedSocket,
	start,
} from "../tests/harness/scripted-socket";

vi.mock("$lib/env", () => ({ getRpcSocketUrl: () => "ws://test.local/ws" }));

/** How often the bar's facts were worked out: each time costs a redraw. */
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

const READING = {
	sensors: { "SoC temperature": "48.1 °C", "Input voltage": "5.2 V" },
};
/** What a box without its own sound card says five times a second. */
const ANYTHING = {
	"audio-level": { unavailable: true, reason: "embedded_audio" },
};

function setHidden(hidden: boolean) {
	Object.defineProperty(document, "hidden", {
		configurable: true,
		get: () => hidden,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

/** A signed-in page with the bar on it, all of one fresh module registry. */
async function pageWithBar(streaming = false) {
	const { first, signIn } = await start();
	await signIn();
	const { registerAllNamespaces } = await import("@ceraui/i18n/eager");
	registerAllNamespaces();
	const { render } = await import("@testing-library/svelte");
	const { default: HudBar } = await import("./HudBar.svelte");
	render(HudBar);
	first.push({
		status: {
			is_streaming: streaming,
			stream_lifecycle: streaming ? "streaming" : "idle",
		},
	});
	first.push(READING);
	await flushReplies();
	expect(temperature()).toMatch(/48\.1/);
	expect(temperature()).not.toMatch(/Stale/);
	return first;
}

/** The box sends `message` once a second. */
async function repeat(box: ScriptedSocket, message: object, seconds: number) {
	for (let second = 0; second < seconds; second += 1) {
		await vi.advanceTimersByTimeAsync(1_000);
		box.push(message);
		await flushReplies();
	}
}

/** What the temperature in the bar is called: ", Stale" while it is grey. */
function temperature(): string {
	return (
		document
			.querySelector('[data-hud-region] [role="img"][aria-label^="Sensors"]')
			?.getAttribute("aria-label") ?? "no temperature"
	);
}

async function openStatusSheet() {
	const { fireEvent } = await import("@testing-library/svelte");
	const bar = document.querySelector<HTMLElement>("[data-hud-region]");
	if (!bar) throw new Error("The bar is not on the page");
	await fireEvent.click(bar);
	await vi.advanceTimersByTimeAsync(0);
}

function sheetText(testId: string): string {
	const element = document.querySelector(`[data-testid="${testId}"]`);
	return element?.textContent?.replace(/\s+/g, " ").trim() ?? `no ${testId}`;
}

beforeAll(async () => {
	await compileTab();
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

describe("the temperature in the bar", () => {
	it("stays fresh while the box repeats the same reading", async () => {
		const box = await pageWithBar();
		for (let second = 1; second <= 31; second += 1) {
			await repeat(box, READING, 1);
			expect(temperature(), `after ${second} s`).not.toMatch(/Stale/);
		}
	});

	it("turns grey five seconds after the last reading, and fresh with the same one", async () => {
		const box = await pageWithBar();
		await repeat(box, READING, 10);
		await vi.advanceTimersByTimeAsync(4_900);
		expect(temperature()).not.toMatch(/Stale/);
		await vi.advanceTimersByTimeAsync(100);
		expect(temperature()).toMatch(/48\.1.*Stale/);

		await repeat(box, READING, 1);
		expect(temperature()).toMatch(/48\.1/);
		expect(temperature()).not.toMatch(/Stale/);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(temperature()).toMatch(/Stale/);
	});

	it("is fresh with the same reading after the phone slept", async () => {
		const box = await pageWithBar();
		setHidden(true);
		// The page stood still: the time went on, its timers did not.
		vi.setSystemTime(Date.now() + 600_000);
		setHidden(false);
		await flushReplies();
		expect(temperature()).toMatch(/Stale/);

		box.push(READING);
		await flushReplies();
		expect(temperature()).not.toMatch(/Stale/);
	});

	it("works nothing out anew for a reading that says the same", async () => {
		const box = await pageWithBar();
		const before = facts.derived;
		await repeat(box, READING, 20);
		expect(facts.derived).toBe(before);
	});
});

describe("the age in the Status sheet", () => {
	it("is now while the box is heard, however long its stream has not changed", async () => {
		const box = await pageWithBar(true);
		await repeat(box, ANYTHING, 180);
		await openStatusSheet();
		expect(sheetText("hud-sheet-subtitle")).toBe("Last updated now");
	});

	it("is now the moment the sheet opens, also when nothing streams", async () => {
		const box = await pageWithBar();
		await repeat(box, READING, 180);
		await openStatusSheet();
		expect(sheetText("hud-sheet-subtitle")).toBe("Last updated now");
	});

	it("starts at the box's last word when the connection is lost", async () => {
		const box = await pageWithBar(true);
		await repeat(box, ANYTHING, 180);
		box.close();
		await vi.advanceTimersByTimeAsync(6_000);
		await openStatusSheet();
		expect(sheetText("hud-last-seen")).toBe("Last seen now");
	});

	it("goes on counting in the open sheet after a loss, also when nothing streamed", async () => {
		const box = await pageWithBar();
		await openStatusSheet();
		box.close();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(sheetText("hud-last-seen")).toBe("Last seen now");
		await vi.advanceTimersByTimeAsync(34_000);
		expect(sheetText("hud-last-seen")).toBe("Last seen 40 seconds ago");
		await vi.advanceTimersByTimeAsync(140_000);
		expect(sheetText("hud-last-seen")).toBe("Last seen 3 minutes ago");
	});

	it("counts only while the sheet is open", async () => {
		const box = await pageWithBar();
		box.close();
		await vi.advanceTimersByTimeAsync(10_000);
		const before = facts.derived;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(facts.derived).toBe(before);

		await openStatusSheet();
		expect(sheetText("hud-last-seen")).toBe("Last seen 1 minute ago");
	});

	it("stands still on an e-ink screen, with the age of the moment it was opened", async () => {
		const { setDisplayProfile } = await import(
			"$lib/stores/display-profile.svelte"
		);
		setDisplayProfile("eink");
		const box = await pageWithBar();
		box.close();
		await vi.advanceTimersByTimeAsync(40_000);
		await openStatusSheet();
		expect(sheetText("hud-last-seen")).toBe("Last seen 40 seconds ago");

		const before = facts.derived;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sheetText("hud-last-seen")).toBe("Last seen 40 seconds ago");
		expect(facts.derived).toBe(before);
	});

	it("keeps both ages still on e-ink even when the connection dropped while live", async () => {
		const { setDisplayProfile } = await import(
			"$lib/stores/display-profile.svelte"
		);
		setDisplayProfile("eink");
		const box = await pageWithBar(true);
		box.close();
		await vi.advanceTimersByTimeAsync(40_000);
		await openStatusSheet();
		expect(sheetText("hud-last-seen")).toBe("Last seen 40 seconds ago");
		expect(sheetText("hud-sensors-last-updated")).toBe(
			"Last updated 40 seconds ago",
		);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(sheetText("hud-last-seen")).toBe("Last seen 40 seconds ago");
		expect(sheetText("hud-sensors-last-updated")).toBe(
			"Last updated 40 seconds ago",
		);
	});
});
