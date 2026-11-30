import fs from "node:fs";
import path from "node:path";

import type { Page, WebSocketRoute } from "@playwright/test";

import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo, openLiveDetails } from "./helpers/index.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

/**
 * A bonded link the sender keeps in reserve reads Standby, and the sender's
 * score reads Headroom beside a measured Share, on every per-link surface.
 *
 * The telemetry has the shape of a real two-link run: Ethernet carries the
 * stream; the second link is registered (the sender's score for it is 96 %)
 * and sends only probe copies, about 1 % of the bytes. srtla_send never runs
 * under the mock, so the proxy forces `is_streaming`, drops the backend's own
 * `linkTelemetry` and pushes these rows every second, keyed to the first two
 * bonded links the page shows. The rows are captured to
 * `test-results/link-standby/` for review; the assertions come after.
 */

const SHOTS = path.resolve(import.meta.dirname, "../../test-results/link-standby");

function rows(carrier: string, reserve: string) {
	return [
		{
			conn_id: "0",
			iface: carrier,
			rtt_ms: 127,
			nak_count: 133,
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

async function proxy(page: Page): Promise<() => WebSocketRoute | null> {
	let pageWs: WebSocketRoute | null = null;
	await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
		pageWs = ws;
		const server = ws.connectToServer();
		ws.onMessage((m) => server.send(m));
		server.onMessage((m) => {
			const raw = typeof m === "string" ? m : m.toString();
			try {
				const frame = JSON.parse(raw) as { status?: Record<string, unknown> };
				if (frame?.status) {
					frame.status.is_streaming = true;
					delete frame.status.linkTelemetry;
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

async function bondedIds(page: Page): Promise<[string, string]> {
	await navigateTo(page, "network");
	const cards = page.getByTestId("bonded-link-card");
	await expect(cards.nth(1)).toBeVisible({ timeout: 15_000 });
	const ids = await cards.evaluateAll((els) =>
		els.map((el) => el.getAttribute("data-link-id") ?? ""),
	);
	return [ids[0] as string, ids[1] as string];
}

function feed(ws: () => WebSocketRoute | null, carrier: string, reserve: string) {
	const push = () =>
		ws()?.send(
			JSON.stringify({
				status: {
					is_streaming: true,
					linkTelemetry: {
						links: rows(carrier, reserve),
						measured_bps: 2_689_000,
						not_carrying_ifaces: [reserve],
					},
				},
			}),
		);
	push();
	return setInterval(push, 1000);
}

async function shoot(page: Page, name: string, target: ReturnType<Page["locator"]>) {
	fs.mkdirSync(SHOTS, { recursive: true });
	await target.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled" });
}

test("a link kept in reserve reads Standby, with Share beside Headroom", async ({ page }, testInfo) => {
	test.setTimeout(90_000);
	const ws = await proxy(page);
	const phone = testInfo.project.name === "mobile";
	if (phone) await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/");
	await ensureAuthenticated(page);

	const [carrier, reserve] = await bondedIds(page);
	const timer = feed(ws, carrier, reserve);
	try {
		// Past the 5 s per-interface staleness window, which greyed the reserve
		// link while its keepalive-only counters stood still.
		await page.waitForTimeout(6_500);
		const project = testInfo.project.name;

		const bonded = page.getByRole("region", { name: "Bonded links" });
		await shoot(page, `${project}-network-bonded-links`, bonded);

		await navigateTo(page, "live");
		await openLiveDetails(page);
		const ingest = page.getByTestId("ingest-stats");
		await expect(ingest).toBeVisible({ timeout: 15_000 });
		await page.waitForTimeout(1_500);
		await shoot(page, `${project}-live-ingest-stats`, ingest);

		if (!phone) {
			await page.locator("[data-hud-region]").first().click();
			const sheet = page.getByRole("dialog", { name: "Status" });
			await expect(sheet).toBeVisible();
			await page.waitForTimeout(500);
			const network = sheet
				.locator("section")
				.filter({ has: page.getByRole("heading", { name: "Network", exact: true }) })
				.last();
			await shoot(page, `${project}-status-sheet-network`, network);

			const row = sheet.getByTestId("link-standby");
			await expect(row).toHaveText("Standby");
			await expect(row).toHaveAttribute("data-iface", reserve);
			await page.keyboard.press("Escape");
		}

		// Live → Ingest stats.
		const reserveRow = ingest.locator(`[data-testid="ingest-row"][data-iface="${reserve}"]`);
		await expect(reserveRow).toHaveAttribute("data-standby", "true");
		await expect(reserveRow.getByTestId("link-standby")).toHaveText("Standby");
		await expect(reserveRow.getByTestId("link-carrying-nothing")).toHaveCount(0);
		await expect(reserveRow.getByTestId("ingest-share")).toHaveText("1%");
		await expect(reserveRow.getByTestId("ingest-weight")).toHaveText("96%");
		await expect(ingest.getByTestId("ingest-live-header")).toContainText("Headroom");
		await expect(ingest.getByTestId("ingest-total-weight")).toHaveCount(0);

		// Network → Bonded links: not greyed, no rate, no "No stream data".
		await navigateTo(page, "network");
		const card = page.locator(`[data-testid="bonded-link-card"][data-link-id="${reserve}"]`);
		await expect(card.getByTestId("link-standby")).toHaveText("Standby");
		await expect(card.getByTestId("link-carrying-nothing")).toHaveCount(0);
		await expect(card.getByTestId("link-share")).toHaveText("1%");
		await expect(card).not.toHaveClass(/opacity-50/);

		const geometry = await page.evaluate(() => ({
			viewport: document.documentElement.clientWidth,
			scroll: document.documentElement.scrollWidth,
		}));
		expect(geometry.scroll, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.viewport + 1);
	} finally {
		clearInterval(timer);
	}
});
