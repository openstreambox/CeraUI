import type { Locator, Page, WebSocketRoute } from "@playwright/test";

import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

/**
 * Each bonded link shows two rates side by side: the interface's own rate
 * ("All traffic") and the stream's rate on it ("Stream"). On the Network cards
 * and on the status sheet, at 390 px and on desktop, both readings stay inside
 * their row and apart from each other, and a link name keeps its words whole.
 * Below 640 px the sheet puts the rates on their own line under the name.
 *
 * The rates are not whole kbps, so the formatter's rounding is in play.
 * srtla_send never runs under the mock, so the proxy forces `is_streaming`,
 * drops the backend's own `linkTelemetry`, rewrites the netif rates and pushes
 * sender rows every second.
 */

// Interface upload rates and stream rates, in bit/s, by link position.
const RATES = [
	{ tx: 12_345_678, stream: 11_987_654 },
	{ tx: 2_663_499, stream: 2_501_234 },
	{ tx: 987_654, stream: 876_543 },
];

const rateFor = (i: number) => RATES[i % RATES.length] as (typeof RATES)[number];

async function proxy(page: Page, ids: () => string[]): Promise<() => WebSocketRoute | null> {
	let pageWs: WebSocketRoute | null = null;
	await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
		pageWs = ws;
		const server = ws.connectToServer();
		ws.onMessage((m) => server.send(m));
		server.onMessage((m) => {
			const raw = typeof m === "string" ? m : m.toString();
			try {
				const frame = JSON.parse(raw) as {
					status?: Record<string, unknown>;
					netif?: Record<string, Record<string, unknown>>;
				};
				if (frame?.status) {
					frame.status.is_streaming = true;
					delete frame.status.linkTelemetry;
				}
				ids().forEach((id, i) => {
					const entry = frame?.netif?.[id];
					const { tx } = rateFor(i);
					if (entry) Object.assign(entry, { tp: Math.round(tx / 8), tx_bps: tx, rx_bps: 123_456 });
				});
				if (frame?.status || frame?.netif) {
					ws.send(JSON.stringify(frame));
					return;
				}
			} catch {
				/* non-JSON frame */
			}
			ws.send(m);
		});
	});
	return () => pageWs;
}

function feed(ws: () => WebSocketRoute | null, ids: string[]) {
	const links = ids.map((iface, i) => ({
		conn_id: String(i),
		iface,
		rtt_ms: 120 + i * 17,
		nak_count: 40 + i,
		weight_percent: 30,
		bitrate_bps: rateFor(i).stream,
		carrying: true,
		stale: false,
	}));
	const measured = links.reduce((sum, row) => sum + row.bitrate_bps, 0);
	const push = () =>
		ws()?.send(JSON.stringify({ status: { is_streaming: true, linkTelemetry: { links, measured_bps: measured } } }));
	push();
	return setInterval(push, 1000);
}

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
	const box = await locator.boundingBox();
	expect(box, "element has no box").not.toBeNull();
	return box as Box;
}

/** Both readings sit inside the row, apart from each other, none clipped. */
async function expectPairFits(row: Locator) {
	const rowBox = await boxOf(row);
	const all = row.getByTestId("link-all-traffic");
	const stream = row.getByTestId("link-stream");
	await expect(all).toContainText(/\d/);
	await expect(stream).toContainText(/\d/);
	const a = await boxOf(all);
	const s = await boxOf(stream);
	const detail = JSON.stringify({ row: rowBox, all: a, stream: s, text: await row.textContent() });
	for (const b of [a, s]) {
		expect(b.x, detail).toBeGreaterThanOrEqual(rowBox.x - 1);
		expect(b.x + b.width, detail).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
	}
	expect(s.x, detail).toBeGreaterThanOrEqual(a.x + a.width);
	for (const cell of [all, stream]) {
		const overflow = await cell.evaluate((el) => el.scrollWidth - el.clientWidth);
		expect(overflow, detail).toBeLessThanOrEqual(1);
	}
}

/** How many line boxes the element's text takes. */
function lineCount(el: Locator): Promise<number> {
	return el.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
		return tops.size;
	});
}

test("each link's two rates fit side by side on the Network cards and the status sheet", async ({ page }, testInfo) => {
	test.setTimeout(90_000);
	const phone = testInfo.project.name === "mobile";
	let ids: string[] = [];
	const ws = await proxy(page, () => ids);
	await page.goto("/");
	await ensureAuthenticated(page);

	await navigateTo(page, "network");
	const cards = page.getByTestId("bonded-link-card");
	await expect(cards.nth(2)).toBeVisible({ timeout: 15_000 });
	ids = (await cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-link-id") ?? ""))).filter(Boolean);
	const timer = feed(ws, ids);
	try {
		// Rounded readings, not the raw bit rates: 2_663_499 bit/s reads 2.7 Mbps
		// and 987_654 bit/s reads 988 kbps.
		const second = page.locator(`[data-testid="bonded-link-card"][data-link-id="${ids[1]}"]`);
		await expect(second.getByTestId("link-all-traffic")).toContainText("2.7 Mbps", { timeout: 15_000 });
		await expect(second.getByTestId("link-stream")).toContainText("2.5 Mbps");
		const third = page.locator(`[data-testid="bonded-link-card"][data-link-id="${ids[2]}"]`);
		await expect(third.getByTestId("link-all-traffic")).toContainText("988 kbps");
		await expect(third.getByTestId("link-stream")).toContainText("877 kbps");

		for (const id of ids) {
			await expectPairFits(page.locator(`[data-testid="bonded-link-card"][data-link-id="${id}"]`));
		}

		// Status sheet → Network.
		await page.locator("[data-hud-region]").first().click();
		const sheet = page.getByRole("dialog", { name: "Status" });
		await expect(sheet).toBeVisible();
		const rows = sheet.getByTestId("hud-link-row");
		await expect(rows.first().getByTestId("link-stream")).toContainText(/\d/, { timeout: 15_000 });
		expect(await rows.count()).toBeGreaterThanOrEqual(ids.length);
		for (const id of ids) {
			const row = sheet.locator(`[data-testid="hud-link-row"][data-iface="${id}"]`);
			await row.scrollIntoViewIfNeeded();
			await expectPairFits(row);
			const name = row.getByTestId("hud-link-name");
			const rates = row.getByTestId("link-rates");
			const n = await boxOf(name);
			const r = await boxOf(rates);
			const detail = JSON.stringify({ id, name: n, rates: r, label: await name.textContent() });
			// Every mock name fits one line on its own: no word broken apart.
			expect(await lineCount(name), detail).toBe(1);
			if (phone) {
				// Below 640 px the rates take their own line under the name.
				expect(r.y, detail).toBeGreaterThanOrEqual(n.y + n.height - 1);
			} else {
				// From 640 px up, one line: the rates sit level with the name.
				expect(r.y, detail).toBeLessThan(n.y + n.height);
				expect(r.y + r.height, detail).toBeGreaterThan(n.y);
			}
		}

		const geometry = await page.evaluate(() => ({
			viewport: document.documentElement.clientWidth,
			scroll: document.documentElement.scrollWidth,
		}));
		expect(geometry.scroll, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.viewport + 1);
	} finally {
		clearInterval(timer);
	}
});
