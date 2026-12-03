import type { Locator, Page, WebSocketRoute } from "@playwright/test";

import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo, openLiveDetails } from "./helpers/index.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

/**
 * A bonded link the sender keeps in reserve reads Standby and is not greyed,
 * and the sender's score reads Headroom beside a measured Share, on every
 * per-link surface.
 *
 * The telemetry has the shape of a real two-link run: the first bonded link
 * carries the stream; the second is registered (the sender's score for it is
 * 96 %) and sends only probe copies, about 1 % of the bytes. srtla_send never
 * runs under the mock, so the proxy forces `is_streaming`, drops the backend's
 * own `linkTelemetry` and pushes these rows every second.
 *
 * A link kept in reserve that nothing else uses moves the same few keepalive
 * bytes every poll, so the proxy freezes the netif rate of the reserve link
 * and of a third bonded link that has no sender row (the witness). Once the
 * witness greys as stale, the 5 s staleness window has passed for both; the
 * reserve link must stay clear.
 */

type Ids = { carrier: string; reserve: string; witness: string };

function rows({ carrier, reserve }: Ids) {
	return [
		{
			conn_id: "0",
			iface: carrier,
			rtt_ms: 127,
			// A long lossy session: the widest NAK count the table must hold.
			nak_count: 999_999,
			weight_percent: 4,
			bitrate_bps: 2_663_000,
			carrying: true,
			stale: false,
		},
		{
			conn_id: "1",
			iface: reserve,
			rtt_ms: 162,
			nak_count: 478,
			weight_percent: 96,
			bitrate_bps: 26_000,
			carrying: false,
			stale: false,
		},
	];
}

async function proxy(page: Page, frozen: Set<string>): Promise<() => WebSocketRoute | null> {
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
				for (const id of frozen) {
					const entry = frame?.netif?.[id];
					if (entry) Object.assign(entry, { tp: 40, tx_bps: 320, rx_bps: 0 });
				}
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

function feed(ws: () => WebSocketRoute | null, ids: Ids) {
	const push = () =>
		ws()?.send(
			JSON.stringify({
				status: {
					is_streaming: true,
					linkTelemetry: {
						links: rows(ids),
						measured_bps: 2_689_000,
						not_carrying_ifaces: [ids.reserve],
					},
				},
			}),
		);
	push();
	return setInterval(push, 1000);
}

/** Every label and reading of a row sits inside its card, none clipped by it. */
async function expectInside(card: Locator, cells: Locator) {
	const box = await card.boundingBox();
	expect(box).not.toBeNull();
	for (const cell of await cells.all()) {
		const b = await cell.boundingBox();
		if (!b || !box) continue;
		const overflow = await cell.evaluate((el) => el.scrollWidth - el.clientWidth);
		const detail = JSON.stringify({ text: await cell.textContent(), cell: b, card: box, overflow });
		expect(b.x + b.width, detail).toBeLessThanOrEqual(box.x + box.width + 1);
		expect(b.x, detail).toBeGreaterThanOrEqual(box.x - 1);
		expect(overflow, detail).toBeLessThanOrEqual(1);
	}
}

test("a link kept in reserve reads Standby, with Share beside Headroom", async ({ page }, testInfo) => {
	test.setTimeout(90_000);
	const phone = testInfo.project.name === "mobile";
	if (phone) await page.setViewportSize({ width: 320, height: 760 });

	const frozen = new Set<string>();
	const ws = await proxy(page, frozen);
	await page.goto("/");
	await ensureAuthenticated(page);

	await navigateTo(page, "network");
	const cards = page.getByTestId("bonded-link-card");
	await expect(cards.nth(2)).toBeVisible({ timeout: 15_000 });
	const ids = await cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-link-id") ?? ""));
	const [carrier, reserve, witness] = ids as [string, string, string];
	frozen.add(reserve);
	frozen.add(witness);
	const timer = feed(ws, { carrier, reserve, witness });
	try {
		// Network → Bonded links. The witness greying proves 5 s of frozen
		// counters; the reserve link, which the sender reports, stays clear.
		const witnessCard = page.locator(`[data-testid="bonded-link-card"][data-link-id="${witness}"]`);
		await expect(witnessCard).toHaveClass(/opacity-50/, { timeout: 20_000 });
		const card = page.locator(`[data-testid="bonded-link-card"][data-link-id="${reserve}"]`);
		await expect(card).not.toHaveClass(/opacity-50/);
		await expect(card.getByTestId("link-standby")).toHaveText("Standby");
		await expect(card.getByTestId("link-carrying-nothing")).toHaveCount(0);
		await expect(card.getByTestId("link-share")).toHaveText("1%");
		await expect(card.getByTestId("link-weight")).toHaveText("96%");

		// Status sheet → Network.
		await page.locator("[data-hud-region]").first().click();
		const sheet = page.getByRole("dialog", { name: "Status" });
		await expect(sheet).toBeVisible();
		const standby = sheet.getByTestId("link-standby");
		await expect(standby).toHaveText("Standby");
		await expect(standby).toHaveAttribute("data-iface", reserve);
		// The first Escape may only close a tooltip inside the sheet.
		await expect(async () => {
			await page.keyboard.press("Escape");
			await expect(sheet).toBeHidden({ timeout: 1_000 });
		}).toPass({ timeout: 10_000 });

		// Live → Ingest stats.
		await navigateTo(page, "live");
		if (phone) {
			// Live → the phone glance: the same word, and a calm verdict.
			const glance = page.getByRole("region", { name: "Stream", exact: true });
			await expect(glance.getByRole("status")).toHaveText("Sending, standby ready", { timeout: 15_000 });
			const rows = glance.getByRole("listitem");
			await expect(rows).toHaveCount(2);
			for (const row of await rows.all()) await expect(row).toBeVisible();
			const badge = glance.getByTestId("link-standby");
			await expect(badge).toHaveCount(1);
			await expect(badge).toBeVisible();
			await expect(badge).toHaveText("Standby");
			await expect(badge).toHaveAttribute("data-iface", reserve);
			await expectInside(glance, rows);
			await expectInside(glance, badge);
		}
		await openLiveDetails(page);
		const ingest = page.getByTestId("ingest-stats");
		const reserveRow = ingest.locator(`[data-testid="ingest-row"][data-iface="${reserve}"]`);
		await expect(reserveRow.getByTestId("link-standby")).toHaveText("Standby", { timeout: 15_000 });
		await expect(reserveRow.getByTestId("link-carrying-nothing")).toHaveCount(0);
		await expect(reserveRow.getByTestId("ingest-share")).toHaveText("1%");
		await expect(reserveRow.getByTestId("ingest-weight")).toHaveText("96%");
		const header = ingest.getByTestId("ingest-live-header");
		await expect(header).toContainText("Headroom");
		await expect(ingest.getByTestId("ingest-total-weight")).toHaveCount(0);
		await expectInside(ingest, header.locator("span span"));
		await expectInside(ingest, reserveRow.locator("[data-testid^='ingest-']"));
		const carrierRow = ingest.locator(`[data-testid="ingest-row"][data-iface="${carrier}"]`);
		await expect(carrierRow.getByTestId("ingest-nak")).toHaveText("999999");
		await expectInside(ingest, carrierRow.locator("[data-testid^='ingest-']"));

		const geometry = await page.evaluate(() => ({
			viewport: document.documentElement.clientWidth,
			scroll: document.documentElement.scrollWidth,
		}));
		expect(geometry.scroll, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.viewport + 1);
	} finally {
		clearInterval(timer);
	}
});
