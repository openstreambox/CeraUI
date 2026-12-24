/// <reference types="node" />

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

const source = (file: string) =>
	readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");
const html = source("index.html");
// Exercise the real steps around the mount without starting the device client.
const mainScript = source("src/main.ts");
const gate = mainScript.match(
	/if \(window\.__ceraReloadPending\)[\s\S]*?(?=\/\/ Mount the app)/,
)?.[0];
const handoff = mainScript.match(
	/window\.__ceraAppMounted = true;[\s\S]*?(?=export default app;)/,
)?.[0];

afterEach(() => {
	vi.useRealTimers();
});

/** What a tab keeps across reloads. */
const tabStorage = (entries: [string, string][] = []) => {
	const kept = new Map(entries);
	return {
		getItem: (key: string) => kept.get(key) ?? null,
		setItem: (key: string, value: string) => void kept.set(key, value),
	};
};
// The app's own reload after a lost language file uses the same reservation.
const reservation = source("src/lib/i18n/reload-once.ts").match(
	/RELOAD_KEY = "([^"]+)"/,
)?.[1] as string;
const reloadedTab = () => tabStorage([[reservation, "1"]]);

function launch(
	standalone: boolean,
	onLine: boolean,
	onLineAtBody = onLine,
	sessionStorage = tabStorage(),
) {
	vi.useFakeTimers();
	const reload = vi.fn();
	const fetch = vi.fn(async (_url: string) => ({ ok: true }));
	const document = new DOMParser().parseFromString(html, "text/html");
	const navigator = { standalone, onLine };
	const window = Object.assign(new EventTarget(), {
		__ceraReloadPending: false,
		navigator,
		matchMedia: () => ({ matches: false }),
	});
	const entries: { initiatorType: string; responseEnd: number }[] = [];
	const started = Date.now();
	const now = () => Date.now() - started;
	const performance = { now, getEntriesByType: () => entries };
	const context = {
		document,
		window,
		navigator,
		performance,
		setTimeout,
		sessionStorage,
		fetch,
		AbortSignal,
		location: { reload },
	};
	for (const script of document.querySelectorAll("script:not([src])")) {
		// Stylesheets hold the body's scripts back, so the connection can change first.
		if (script.closest("body")) navigator.onLine = onLineAtBody;
		runInNewContext(script.textContent, context);
	}
	return {
		window,
		navigator,
		reload,
		fetch,
		requestEnds(initiatorType: string) {
			entries.push({ initiatorType, responseEnd: now() });
		},
		visible: () =>
			["pwa-preloader", "offline-fallback", "js-failed"].filter(
				(id) => document.getElementById(id)?.style.display === "flex",
			),
		text: (id: string) => document.getElementById(id)?.textContent ?? "",
		mount() {
			if (!gate || !handoff) throw new Error("Missing main.ts mount handoff");
			runInNewContext(`(async () => { ${gate} ${handoff} })()`, context);
		},
		scriptError() {
			window.dispatchEvent(
				new ErrorEvent("error", { filename: "/assets/index-test.js" }),
			);
		},
		loadError(tagName: string, rel?: string) {
			const event = new Event("error");
			Object.defineProperty(event, "target", { value: { tagName, rel } });
			window.dispatchEvent(event);
		},
	};
}

it.each([false, true])(
	"keeps offline retry past 5 s (online: %s)",
	(online) => {
		const boot = launch(true, false);
		vi.advanceTimersByTime(499);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
		vi.advanceTimersByTime(1);
		expect(boot.visible()).toEqual(["offline-fallback"]);
		boot.navigator.onLine = online;
		vi.advanceTimersByTime(5000);
		expect(boot.visible()).toEqual(["offline-fallback"]);
	},
);

it("offers retry at 500 ms after an offline launch that reconnects first", () => {
	const boot = launch(true, false);
	vi.advanceTimersByTime(250);
	boot.navigator.onLine = true;
	vi.advanceTimersByTime(250);
	expect(boot.visible()).toEqual(["offline-fallback"]);
});

it("keeps the online standalone preloader until the bundle stalls", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(20_000);
	boot.requestEnds("script");
	vi.advanceTimersByTime(29_000);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	vi.advanceTimersByTime(10_000);
	expect(boot.visible()).toEqual(["offline-fallback"]);
	boot.scriptError();
	vi.advanceTimersByTime(1000);
	expect(boot.visible()).toContain("js-failed");
});

it.each([false, true])(
	"keeps loading through a short connection loss (standalone: %s)",
	(standalone) => {
		const boot = launch(standalone, true);
		vi.advanceTimersByTime(1900);
		boot.requestEnds("script");
		boot.navigator.onLine = false;
		vi.advanceTimersByTime(4000);
		boot.navigator.onLine = true;
		vi.advanceTimersByTime(20_000);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
	},
);

it.each([false, true])(
	"does not take a loss before the body for an offline launch (standalone: %s)",
	(standalone) => {
		const boot = launch(standalone, true, false);
		vi.advanceTimersByTime(6000);
		boot.navigator.onLine = true;
		vi.advanceTimersByTime(10_000);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
	},
);

it.each([false, true])(
	"leaves a failure to the page's own reload (standalone: %s)",
	(standalone) => {
		const boot = launch(standalone, true);
		vi.advanceTimersByTime(6400);
		boot.window.__ceraReloadPending = true;
		boot.loadError("SCRIPT");
		vi.advanceTimersByTime(1000);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
		// The reload itself can hang as well.
		vi.advanceTimersByTime(30_000);
		expect(boot.visible()).toContain(
			standalone ? "offline-fallback" : "js-failed",
		);
	},
);

it("lets a browser tab that started offline load once it is connected", () => {
	const boot = launch(false, false);
	vi.advanceTimersByTime(2000);
	boot.navigator.onLine = true;
	vi.advanceTimersByTime(10_000);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
});

it("sends an installed page's operator to the device's network, never to the internet", () => {
	const boot = launch(true, true);
	boot.scriptError();
	expect(boot.visible()).toEqual(["offline-fallback"]);
	const text = boot.text("offline-fallback");
	expect(text).toContain("Waiting for the device");
	expect(text).toContain("on the device's network or hotspot");
	expect(text).not.toMatch(/internet|offline/i);
});

it.each([100, 700, 6000])("retires offline startup on mount at %i ms", (ms) => {
	const boot = launch(true, false);
	vi.advanceTimersByTime(ms);
	expect(boot.visible()).toEqual([
		ms < 500 ? "pwa-preloader" : "offline-fallback",
	]);
	boot.mount();
	expect(boot.visible()).toEqual([]);
	vi.advanceTimersByTime(6000);
	boot.scriptError();
	expect(boot.visible()).toEqual([]);
});

it("keeps online standalone error recovery until a late mount", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(500);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	boot.scriptError();
	expect(boot.visible()).toEqual(["offline-fallback"]);
	vi.advanceTimersByTime(4500);
	expect(boot.visible()).toContain("js-failed");
	boot.mount();
	expect(boot.visible()).toEqual([]);
});

it("leaves an offline browser tab on the regular watchdog", () => {
	const boot = launch(false, false);
	vi.advanceTimersByTime(4999);
	expect(boot.visible()).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(boot.visible()).toEqual(["js-failed"]);
	boot.mount();
	expect(boot.visible()).toEqual([]);
});

it("says that a slow browser load is still loading", () => {
	const boot = launch(false, true);
	vi.advanceTimersByTime(4999);
	expect(boot.visible()).toEqual([]);
	vi.advanceTimersByTime(1);
	for (const file of ["link", "script", "script", "script"]) {
		expect(boot.visible()).toEqual(["pwa-preloader"]);
		vi.advanceTimersByTime(20_000);
		boot.requestEnds(file);
	}
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	boot.mount();
	vi.advanceTimersByTime(60_000);
	expect(boot.visible()).toEqual([]);
});

it("reports a browser load 30 s after the last file, whatever the app fetches", () => {
	const boot = launch(false, true);
	vi.advanceTimersByTime(4000);
	boot.requestEnds("script");
	vi.advanceTimersByTime(29_000);
	boot.requestEnds("fetch");
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	vi.advanceTimersByTime(2000);
	expect(boot.visible()).toContain("js-failed");
});

type Boot = ReturnType<typeof launch>;

it.each([
	["an uncaught error", (boot: Boot) => boot.scriptError(), "js-failed"],
	[
		"a script lost again after the reload",
		(boot: Boot) => boot.loadError("SCRIPT"),
		"js-failed",
	],
	["a lost image", (boot: Boot) => boot.loadError("IMG"), "pwa-preloader"],
])("answers %s without waiting for a stall", (_, fail, screen) => {
	const early = launch(false, true, true, reloadedTab());
	fail(early);
	vi.advanceTimersByTime(5000);
	expect(early.visible()).toEqual([screen]);

	const late = launch(false, true, true, reloadedTab());
	vi.advanceTimersByTime(12_000);
	expect(late.visible()).toEqual(["pwa-preloader"]);
	fail(late);
	vi.advanceTimersByTime(1000);
	expect(late.visible()).toContain(screen);
});

it.each([
	["SCRIPT", undefined, false],
	["SCRIPT", undefined, true],
	["LINK", "stylesheet", false],
] as const)(
	"reloads once when the device answers after a lost %s (rel: %s, standalone: %s)",
	async (tagName, rel, standalone) => {
		const tab = tabStorage();
		const boot = launch(standalone, true, true, tab);
		boot.fetch.mockRejectedValue(new TypeError("Failed to fetch"));
		boot.loadError(tagName, rel);
		boot.loadError(tagName, rel);
		// Without its stylesheet the app could still open before the reload.
		boot.mount();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(boot.reload).not.toHaveBeenCalled();
		expect(boot.visible()).toEqual(["pwa-preloader"]);

		boot.fetch.mockResolvedValue({ ok: false });
		await vi.advanceTimersByTimeAsync(2000);
		expect(boot.reload).not.toHaveBeenCalled();

		boot.fetch.mockResolvedValue({ ok: true });
		await vi.advanceTimersByTimeAsync(500);
		expect(boot.reload).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(5000);
		expect(boot.reload).toHaveBeenCalledTimes(1);
		// The device's own address: its hotspot may have no internet.
		expect(new Set(boot.fetch.mock.calls.map(([url]) => url))).toEqual(
			new Set(["/?reachable"]),
		);

		const again = launch(standalone, true, true, tab);
		again.loadError(tagName, rel);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(again.fetch).not.toHaveBeenCalled();
		expect(again.reload).not.toHaveBeenCalled();
		again.mount();
		expect(again.visible()).toEqual([]);
	},
);

it.each([
	["an uncaught error", (boot: Boot) => boot.scriptError()],
	["a lost image", (boot: Boot) => boot.loadError("IMG")],
	["a lost preload", (boot: Boot) => boot.loadError("LINK", "modulepreload")],
	[
		"a lost stylesheet of a running app",
		(boot: Boot) => {
			boot.mount();
			boot.loadError("LINK", "stylesheet");
		},
	],
])("does not reload after %s", async (_, fail) => {
	const boot = launch(false, true);
	fail(boot);
	await vi.advanceTimersByTimeAsync(5000);
	expect(boot.fetch).not.toHaveBeenCalled();
	expect(boot.reload).not.toHaveBeenCalled();
});

it("does not reload when the tab cannot remember it", async () => {
	const boot = launch(false, true, true, {
		getItem: () => null,
		setItem: () => {
			throw new DOMException("Storage is blocked", "QuotaExceededError");
		},
	});
	boot.loadError("SCRIPT");
	await vi.advanceTimersByTimeAsync(5000);
	expect(boot.reload).not.toHaveBeenCalled();
	expect(boot.visible()).toEqual(["js-failed"]);
});
