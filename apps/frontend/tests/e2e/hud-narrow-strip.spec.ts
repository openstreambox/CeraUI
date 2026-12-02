import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated } from "./helpers/index.js";

/**
 * The persistent HUD strip has to keep its four facts readable at every width:
 * the verdict (lifecycle badge + health + reason), the bitrate, the link badges
 * and the temperature. jsdom cannot measure layout, so this drives the real app
 * over its socket and checks the rendered geometry.
 *
 * Each case runs with a long health reason, once with no client traffic through
 * the box and once while it forwards some, and walks the three bitrate forms
 * the strip can show while live:
 *   - short:     the engine target alone ("12.5 Mbps")
 *   - measured:  measured throughput plus its target ("19.9 Mbps Target 18.5 Mbps")
 *   - throttled: measured, target and the configured limit
 *
 * Arabic lays the strip out right to left; its boxes are mirrored before the
 * checks, so "before the bitrate" means the same thing in every locale.
 */

type Form = "short" | "measured" | "throttled";
const FORMS: Record<Form, { applied: number; maxBr: number; measuredBps: number | null }> = {
	short: { applied: 12500, maxBr: 12500, measuredBps: null },
	measured: { applied: 18500, maxBr: 18500, measuredBps: 19_900_000 },
	throttled: { applied: 18500, maxBr: 25000, measuredBps: 19_900_000 },
};

const LONG_REASON =
	"Video frames have stopped advancing for a while and the connection is being checked";

type Carrying = "idle" | "streaming";
const CARRYING: Carrying[] = ["idle", "streaming"];

type Case = { locale: string; width: number; height: number; touch?: boolean };
const widthsFor = (locale: string, widths: number[]): Case[] =>
	widths.map((width) => ({ locale, width, height: 844 }));
const CASES: Case[] = [
	...widthsFor("en", [320, 360, 375, 390, 430, 768, 1024, 1280]),
	{ locale: "en", width: 1024, height: 600, touch: true },
	...widthsFor("de", [320, 360, 375, 390, 768, 1024]),
	...widthsFor("es", [320, 360, 375, 390, 768, 1024]),
	...widthsFor("ar", [320, 375, 390, 768, 1024]),
	// The longest client-traffic copy, where its line first shows.
	...widthsFor("pt-BR", [1024]),
	...widthsFor("hi", [1024]),
];

/** Sub-pixel rounding. */
const TOL = 1;

type Box = { left: number; right: number; width: number };

async function installSocket(page: Page, current: () => Form, carrying: () => Carrying) {
	let route: WebSocketRoute | undefined;
	let lastStatus: Record<string, unknown> | undefined;
	let lastConfig: Record<string, unknown> | undefined;
	const status = (frame: Record<string, unknown>) => {
		const form = FORMS[current()];
		return {
			...frame,
			is_streaming: true,
			carrying: { state: carrying(), startup: false },
			engine_bitrate: { applied_kbps: form.applied },
			linkTelemetry:
				form.measuredBps == null ? null : { links: [], measured_bps: form.measuredBps },
		};
	};
	const config = (frame: Record<string, unknown>) => ({ ...frame, max_br: FORMS[current()].maxBr });
	await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
		route = ws;
		const server = ws.connectToServer();
		ws.onMessage((m) => server.send(m));
		server.onMessage((m) => {
			try {
				const frame = JSON.parse(String(m));
				// The test owns the health verdict; drop the backend's own.
				if (frame.health) return;
				if (frame.sensors) {
					frame.sensors = { "SoC temperature": 45, "SoC voltage": 5, "SoC current": 1 };
				}
				if (frame.status) {
					lastStatus = frame.status;
					frame.status = status(frame.status);
				}
				if (frame.config) {
					lastConfig = frame.config;
					frame.config = config(frame.config);
				}
				ws.send(JSON.stringify(frame));
				return;
			} catch {}
			ws.send(m);
		});
	});
	return {
		sendHealth() {
			route?.send(
				JSON.stringify({
					health: {
						state: "degraded",
						reason: { component: "frames", detail: LONG_REASON },
						process: { alive: true },
						frames: { advancing: false, count: 0 },
						srt: { reconnecting: false, reconnectCount: 0 },
						bond: { linkCount: 2, activeLinks: 1 },
					},
				}),
			);
		},
		resend() {
			if (!lastStatus || !lastConfig) throw new Error("no status/config frame captured yet");
			route?.send(JSON.stringify({ config: config(lastConfig), status: status(lastStatus) }));
		},
	};
}

async function measure(page: Page) {
	return page.locator("[data-hud-region]").first().evaluate((strip) => {
		const rtl = getComputedStyle(strip).direction === "rtl";
		const vw = document.documentElement.clientWidth;
		// Mirrored in RTL so every check reads in the inline direction.
		const flip = (r: { left: number; right: number; width: number }): Box =>
			rtl
				? { left: vw - r.right, right: vw - r.left, width: r.width }
				: { left: r.left, right: r.right, width: r.width };
		const box = (el: Element | null): Box | null => {
			if (!el) return null;
			return flip(el.getBoundingClientRect());
		};
		const q = (sel: string) => strip.querySelector(sel);
		const bitrate = q('[data-testid="hud-bitrate"]') as HTMLElement;
		const range = document.createRange();
		range.selectNodeContents(bitrate);
		const text = flip(range.getBoundingClientRect());
		const temperature = strip.querySelectorAll(':scope > [role="img"]');
		const temp = temperature[temperature.length - 1] as HTMLElement;
		const links = q('[data-testid="strip-links"]');
		return {
			strip: { ...box(strip), clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth },
			lifecycle: box(q('[id$="-lifecycle"]')),
			health: box(q('[data-testid="stream-health"]')),
			reason: box(q('[data-testid="stream-health-reason"]')),
			bitrate: { ...box(bitrate), clientWidth: bitrate.clientWidth, scrollWidth: bitrate.scrollWidth },
			bitrateText: { left: text.left, right: text.right, width: text.width },
			temp: { ...box(temp), text: temp.textContent ?? "" },
			links: box(links),
			badges: [...(links?.children ?? [])]
				.map((el) => box(el))
				.filter((b): b is Box => b != null && b.width > 0),
			carrying: (() => {
				const el = q('[data-testid="carrying-status"]') as HTMLElement | null;
				if (!el) return null;
				const r = el.getBoundingClientRect();
				const outer = strip.getBoundingClientRect();
				return {
					...box(el),
					clientWidth: el.clientWidth,
					scrollWidth: el.scrollWidth,
					insideHeight: r.top >= outer.top - 1 && r.bottom <= outer.bottom + 1,
				};
			})(),
		};
	});
}

for (const c of CASES) {
	const name = `${c.locale} ${c.width}x${c.height}${c.touch ? " touch" : ""}`;
	test(`HUD strip keeps its four facts apart at ${name}`, async ({ page }, info) => {
		test.skip(info.project.name !== "desktop");
		let form: Form = "short";
		let carrying: Carrying = "idle";
		const socket = await installSocket(page, () => form, () => carrying);
		await page.addInitScript((code: string) => {
			localStorage.setItem("locale", JSON.stringify({ code }));
		}, c.locale);
		await page.setViewportSize({ width: c.width, height: c.height });
		await page.goto(c.touch ? "/?mode=touch" : "/");
		await ensureAuthenticated(page);
		const strip = page.locator("[data-hud-region]").first();
		await expect(strip).toBeVisible({ timeout: 30000 });
		socket.sendHealth();
		await expect(page.getByTestId("stream-health-reason")).toBeVisible();

		const bitrate = page.getByTestId("hud-bitrate");
		for (const [traffic, next] of CARRYING.flatMap((t) =>
			(Object.keys(FORMS) as Form[]).map((f) => [t, f] as const),
		)) {
			form = next;
			carrying = traffic;
			socket.resend();
			if (next === "short") await expect(bitrate).not.toHaveAttribute("data-measured", "true");
			else await expect(bitrate).toHaveAttribute("data-measured", "true");
			if (next === "throttled") await expect(bitrate).toHaveAttribute("data-below-limit", "true");
			else await expect(bitrate).not.toHaveAttribute("data-below-limit", "true");

			const g = await measure(page);
			const at = `${name}, ${next} bitrate, client traffic ${traffic}`;
			// Client traffic: off the strip while idle and below `lg`; from `lg` up
			// a whole line under the verdict that ends before the bitrate.
			const showsTraffic = traffic === "streaming" && c.width >= 1024;
			expect(
				(g.carrying?.width ?? 0) > 0,
				`client-traffic line ${showsTraffic ? "shows" : "is hidden"} (${at})`,
			).toBe(showsTraffic);
			if (showsTraffic && g.carrying) {
				expect(g.carrying.scrollWidth, `client-traffic line is not clipped (${at})`).toBeLessThanOrEqual(
					g.carrying.clientWidth + TOL,
				);
				expect(g.carrying.right ?? 0, `client-traffic line ends before the bitrate (${at})`).toBeLessThanOrEqual(
					(g.bitrate.left ?? 0) + TOL,
				);
				expect(g.carrying.insideHeight, `client-traffic line stays inside the strip's height (${at})`).toBe(true);
			}
			// Nothing in the verdict paints into the bitrate.
			for (const [part, b] of [
				["lifecycle badge", g.lifecycle],
				["health label", g.health],
				["health reason", g.reason],
			] as const) {
				expect(b, `${part} renders (${at})`).not.toBeNull();
				expect(b?.right ?? 0, `${part} ends before the bitrate (${at})`).toBeLessThanOrEqual(
					(g.bitrate.left ?? 0) + TOL,
				);
			}
			// The bitrate shows its whole value.
			expect(g.bitrate.scrollWidth, `bitrate is not clipped (${at})`).toBeLessThanOrEqual(
				g.bitrate.clientWidth + TOL,
			);
			expect(g.bitrateText.right ?? 0, `bitrate text fits its box (${at})`).toBeLessThanOrEqual(
				(g.bitrate.right ?? 0) + TOL,
			);
			// The strip never overflows and the temperature stays on it.
			expect(g.strip.scrollWidth, `strip does not overflow (${at})`).toBeLessThanOrEqual(
				g.strip.clientWidth,
			);
			expect(g.temp.right ?? 0, `temperature stays inside the strip (${at})`).toBeLessThanOrEqual(
				(g.strip.right ?? 0) + TOL,
			);
			expect(g.temp.text, `temperature value is shown (${at})`).toContain("45");
			// From `sm` up there is room for links: a long reason must not push them
			// all out. Fully throttled (three bitrates) they may drop out, but whole.
			if (c.width >= 640 && next !== "throttled") {
				expect(g.badges.length, `at least one link badge shows (${at})`).toBeGreaterThan(0);
			}
			// A link badge is either shown whole or not at all, never a clipped sliver.
			for (const badge of g.badges) {
				expect(
					badge.left >= (g.links?.left ?? 0) - TOL && badge.right <= (g.links?.right ?? 0) + TOL,
					`link badge ${JSON.stringify(badge)} is whole inside ${JSON.stringify(g.links)} (${at})`,
				).toBe(true);
			}
		}
	});
}
