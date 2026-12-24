/// <reference types="node" />

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

const source = (file: string) =>
	readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");
const html = source("index.html");
// Exercise the real post-mount handoff without starting the device client.
const handoff = source("src/main.ts").match(
	/window\.__ceraAppMounted = true;[\s\S]*?(?=export default app;)/,
)?.[0];

afterEach(() => {
	vi.useRealTimers();
});

function launch(standalone: boolean, onLine: boolean) {
	vi.useFakeTimers();
	const document = new DOMParser().parseFromString(html, "text/html");
	const navigator = { standalone, onLine };
	const window = Object.assign(new EventTarget(), {
		navigator,
		matchMedia: () => ({ matches: false }),
	});
	const entries: { initiatorType: string }[] = [];
	const performance = { getEntriesByType: () => entries };
	const context = { document, window, navigator, performance, setTimeout };
	for (const script of document.querySelectorAll("script:not([src])")) {
		runInNewContext(script.textContent, context);
	}
	return {
		navigator,
		fileArrives() {
			entries.push({ initiatorType: "script" });
		},
		probeEnds() {
			entries.push({ initiatorType: "fetch" });
		},
		visible: () =>
			["pwa-preloader", "offline-fallback", "js-failed"].filter(
				(id) => document.getElementById(id)?.style.display === "flex",
			),
		text: (id: string) => document.getElementById(id)?.textContent ?? "",
		mount() {
			if (!handoff) throw new Error("Missing main.ts mount handoff");
			runInNewContext(handoff, context);
		},
		scriptError() {
			window.dispatchEvent(
				new ErrorEvent("error", { filename: "/assets/index-test.js" }),
			);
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

it("keeps the online standalone timeout when the bundle stalls", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(1949);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	vi.advanceTimersByTime(1);
	expect(boot.visible()).toEqual(["offline-fallback"]);
});

it("sends an installed page's operator to the device's network, never to the internet", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(1950);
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

it("waits while files keep arriving and reports the load once they stop", () => {
	const boot = launch(false, true);
	for (let period = 0; period < 6; period++) {
		vi.advanceTimersByTime(4000);
		boot.fileArrives();
		vi.advanceTimersByTime(1000);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
	}
	vi.advanceTimersByTime(4999);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	vi.advanceTimersByTime(1);
	expect(boot.visible()).toContain("js-failed");
	boot.mount();
	expect(boot.visible()).toEqual([]);
});

it("does not take the repeated offline probe for progress", () => {
	const boot = launch(false, true);
	boot.fileArrives();
	vi.advanceTimersByTime(5000);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	boot.probeEnds();
	vi.advanceTimersByTime(5000);
	expect(boot.visible()).toContain("js-failed");
});

it("leaves no startup screen when a slow browser load mounts", () => {
	const boot = launch(false, true);
	boot.fileArrives();
	vi.advanceTimersByTime(5000);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	boot.mount();
	boot.fileArrives();
	vi.advanceTimersByTime(20_000);
	expect(boot.visible()).toEqual([]);
});

it("keeps the online standalone preloader while files keep arriving", () => {
	const boot = launch(true, true);
	for (let period = 0; period < 4; period++) {
		boot.fileArrives();
		vi.advanceTimersByTime(1950);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
	}
	vi.advanceTimersByTime(1950);
	expect(boot.visible()).toEqual(["offline-fallback"]);
});
