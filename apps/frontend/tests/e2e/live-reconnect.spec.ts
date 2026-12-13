import type { StatusResponse } from "@ceraui/rpc/schemas";
import type { Locator, Page, WebSocketRoute } from "@playwright/test";

import { CATALOG_LOCALES, readMergedCatalog } from "../../../../packages/i18n/scripts/catalog-overlay.js";
import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo, setLocale } from "./helpers/index.js";
import { probeTextFit } from "./helpers/text-fit.js";

/**
 * Live after every link was lost. While the device reconnects, the cockpit holds
 * the session with "Reconnecting the stream · m:ss left", Keep trying and Stop;
 * while it waits for the camera on the network input it says so; after the
 * window ran out it says what was missing (a link, or the camera on the network
 * input) and whether anything still retries, still with Keep trying and Stop. All of them fit a phone
 * in every locale (the header chip on one line, no sideways scroll), and Keep
 * trying reaches the device, which refuses a window it does not have. Injected
 * frames replace the backend's stream facts.
 *
 * A window that began with a Start (`first_start`) had no stream before it. The
 * same band and chip then say that the box waits for video, or for a link, to
 * start, and never that it reconnects. Those texts fit a phone the same way.
 */

const COPY = Object.fromEntries(
	CATALOG_LOCALES.map((locale) => [locale, readMergedCatalog(locale) as Record<string, string>]),
);
const VIEWPORTS = [
	{ width: 320, height: 800 },
	{ width: 390, height: 800 },
	{ width: 1280, height: 800 },
];
const LIVE: StatusResponse = { is_streaming: true, stream_lifecycle: "streaming", connection_restarting: false, stream_reconnect: null };
const RECONNECTING: StatusResponse = {
	is_streaming: false,
	stream_lifecycle: "idle",
	connection_restarting: true,
	stream_reconnect: { state: "reconnecting", remaining_ms: 84_000, token: "window-e2e" },
};
const EXPIRED: StatusResponse = {
	is_streaming: false,
	stream_lifecycle: "idle",
	connection_restarting: false,
	stream_reconnect: { state: "expired", reason: "no_link", token: "window-e2e" },
};
const WAITING_FOR_INPUT: StatusResponse = {
	...RECONNECTING,
	stream_reconnect: { state: "reconnecting", remaining_ms: 84_000, input: "rtmp", token: "window-e2e" },
};
const EXPIRED_NO_INPUT: StatusResponse = {
	...EXPIRED,
	stream_reconnect: { state: "expired", reason: "no_input", input: "rtmp", resumes: true, token: "window-e2e" },
};
const ENDED_NO_INPUT: StatusResponse = {
	...EXPIRED,
	stream_reconnect: { state: "expired", reason: "no_input", input: "rtmp", token: "window-e2e" },
};
const first = (status: StatusResponse): StatusResponse =>
	status.stream_reconnect ? { ...status, stream_reconnect: { ...status.stream_reconnect, first_start: true } } : status;
const START_FAILED: StatusResponse = {
	...EXPIRED,
	stream_reconnect: { state: "expired", reason: "start_failed", token: "window-e2e" },
};
const INJECTED = ["is_streaming", "stream_lifecycle", "connection_restarting", "stream_reconnect"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function openLive(page: Page, locale: string): Promise<void> {
	await page.goto("/");
	await ensureAuthenticated(page);
	await setLocale(page, locale);
	await page.goto("/");
	await ensureAuthenticated(page);
	await expect(page.locator("html")).toHaveAttribute("lang", locale);
	await navigateTo(page, "live");
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function resize(page: Page, viewport: { width: number; height: number }): Promise<void> {
	await page.setViewportSize(viewport);
	await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

function pageOverflow(page: Page): Promise<number> {
	return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

type Held = readonly [label: string, state: "reconnecting" | "expired", status: StatusResponse, chip: string, title: string, body: string];

/**
 * Every state holds the session: its own chip, title and body, Keep trying and
 * Stop, on one chip line and with no sideways scroll at every width. A window
 * that began with a Start shows none of the words of a reconnect.
 */
async function holds(page: Page, header: Locator, copy: Record<string, string>, locale: string, states: readonly Held[]): Promise<void> {
	for (const [label, name, status, chipText, title, body] of states) {
		send(status);
		const banner = page.getByTestId("live-reconnect-banner");
		await expect(banner).toHaveAttribute("data-state", name);
		await expect(banner).toContainText(title);
		await expect(banner).toContainText(body);
		await expect(header.getByTestId("live-header-restarting")).toHaveText(chipText);
		await expect(header.getByText(copy["live.notStreaming"], { exact: true })).toHaveCount(0);
		await expect(page.getByTestId("live-reconnect-keep-trying")).toHaveText(copy["notifications.keepTrying"]);
		await expect(page.getByRole("button", { name: copy["live.stopStream"] })).toBeVisible();
		if (name === "reconnecting") await expect(page.getByTestId("live-reconnect-left")).toContainText("1:2");
		if (status.stream_reconnect?.first_start === true) {
			await expect(banner).toHaveAttribute("data-first-start", "true");
			for (const key of ["live.reconnectingTitle", "live.reconnectingBody", "live.reconnectExpiredBody"])
				await expect(banner, `${locale} ${label}: ${key}`).not.toContainText(copy[key]);
		}
		for (const viewport of VIEWPORTS) {
			await resize(page, viewport);
			const where = `${locale} ${label} at ${viewport.width}px`;
			expect.soft(await pageOverflow(page), where).toBeLessThanOrEqual(0);
			// The chip's painted lines, not its box: a wrapped chip is still one box.
			const chip = await probeTextFit(header.getByTestId("live-header-restarting"), header);
			expect.soft(chip.lines, `${where}: ${chip.text}`).toBe(1);
			expect.soft(chip.escaped, `${where}: ${chip.text}`).toEqual([]);
			expect.soft(chip.clipped, `${where}: ${chip.text}`).toEqual([]);
		}
		await resize(page, { width: 1280, height: 800 });
	}
}

let send: (status: StatusResponse) => void;

test.describe("Live after every link was lost", { tag: "@desktop-only" }, () => {
	test.beforeEach(async ({ page }) => {
		let socket: WebSocketRoute | undefined;
		await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
			socket = ws;
			ws.connectToServer().onMessage((raw) => {
				if (typeof raw !== "string") return ws.send(raw);
				const value: unknown = JSON.parse(raw);
				if (!isRecord(value) || !isRecord(value.status)) return ws.send(raw);
				for (const field of INJECTED) delete value.status[field];
				ws.send(JSON.stringify(value));
			});
		});
		let seq = 9_000_000;
		send = (status) => {
			if (!socket) throw new Error("Missing Live control socket");
			socket.send(JSON.stringify({ status, seq: ++seq }));
		};
	});

	for (const [locale, copy] of Object.entries(COPY)) {
		test(`${locale}: reconnecting and its end hold the session with Keep trying and Stop, and fit a phone`, async ({ page }) => {
			await openLive(page, locale);
			send(LIVE);
			await expect(page.getByTestId("live-cockpit")).toBeVisible();
			const header = page.locator("header", { has: page.getByRole("heading", { level: 1, name: copy["live.title"], exact: true }) });

			const noInput = copy["live.reconnectExpiredNoInput"].replace("{protocol}", "RTMP");
			const waiting = copy["live.reconnectingInputBody"].replace("{protocol}", "RTMP");
			await holds(page, header, copy, locale, [
				["reconnecting", "reconnecting", RECONNECTING, copy["live.reconnectingChip"], copy["live.reconnectingTitle"], copy["live.reconnectingBody"]],
				["waiting for video", "reconnecting", WAITING_FOR_INPUT, copy["live.reconnectingChip"], copy["live.reconnectingTitle"], waiting],
				["expired", "expired", EXPIRED, copy["live.reconnectExpiredChip"], copy["live.reconnectExpiredNoLink"], copy["live.reconnectExpiredBody"]],
				["empty input", "expired", EXPIRED_NO_INPUT, copy["live.reconnectExpiredChip"], noInput, copy["live.reconnectExpiredNoInputBody"]],
				["empty input, ended", "expired", ENDED_NO_INPUT, copy["live.reconnectExpiredChip"], noInput, copy["live.reconnectExpiredNoInputEndedBody"]],
			]);
		});

		test(`${locale}: a first start that waits says what it waits for, never that it reconnects, and fits a phone`, async ({ page }) => {
			await openLive(page, locale);
			const header = page.locator("header", { has: page.getByRole("heading", { level: 1, name: copy["live.title"], exact: true }) });

			const noInput = copy["live.startWaitExpiredNoInput"].replace("{protocol}", "RTMP");
			const waiting = copy["live.startWaitInputBody"].replace("{protocol}", "RTMP");
			const ended = copy["live.startWaitExpiredChip"];
			await holds(page, header, copy, locale, [
				["first start, video", "reconnecting", first(WAITING_FOR_INPUT), copy["live.startWaitChip"], copy["live.startWaitTitle"], waiting],
				["first start, link", "reconnecting", first(RECONNECTING), copy["live.startRetryChip"], copy["live.startRetryTitle"], copy["live.startRetryBody"]],
				["first start, no link", "expired", first(EXPIRED), ended, copy["live.startWaitExpiredNoLink"], copy["live.startWaitExpiredBody"]],
				["first start, failed", "expired", first(START_FAILED), ended, copy["live.startWaitExpiredStartFailed"], copy["live.startWaitExpiredBody"]],
				["first start, empty input", "expired", first(EXPIRED_NO_INPUT), ended, noInput, copy["live.startWaitExpiredNoInputBody"]],
				["first start, empty input, ended", "expired", first(ENDED_NO_INPUT), ended, noInput, copy["live.startWaitExpiredNoInputEndedBody"]],
			]);
		});
	}

	test("Keep trying reaches the device, which refuses a window it does not have", async ({ page }) => {
		await openLive(page, "en");
		send(LIVE);
		send(EXPIRED);
		await page.getByTestId("live-reconnect-keep-trying").click();
		await expect(page.getByText(COPY.en["notifications.keepTryingRefused"], { exact: true })).toBeVisible();
	});
});
