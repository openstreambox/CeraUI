import { readFileSync } from "node:fs";
import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated } from "./helpers/index.js";

/**
 * The persistent HUD strip has to keep its four facts readable at every width:
 * the verdict (lifecycle badge + health + reason), the bitrate, the link badges
 * and the temperature. jsdom cannot measure layout, so this drives the real app
 * over its socket, with six bonded links, and checks the rendered geometry.
 *
 * Two phases per case:
 *   1. No health verdict (health "unknown", no reason), idle and then live,
 *      with no client-traffic payload, then idle, active and checking client
 *      traffic. Idle traffic must cost the links nothing, and on phones neither
 *      may the icon-only Active and Checking pills. At 320 and 375 px the first
 *      row of link badges has a floor. Hidden badges are counted ("+N") before
 *      the temperature; phones show the bitrate and temperature without units,
 *      and an idle verdict stays off the strip while not live.
 *   2. A long health reason, live, through the three bitrate forms the strip
 *      can show (short, measured plus target, and the throttled form that adds
 *      the configured limit), with and without client traffic.
 * Up to 390 px the socket then drops, and the Offline strip must still fit.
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

type Carrying = "absent" | "idle" | "streaming" | "unknown";

/** Six bonded links, so the strip always has more badges than room. */
const NETIF = Object.fromEntries(
	Array.from({ length: 6 }, (_, i) => [`eth${i + 10}`, { ip: `192.0.2.${i + 10}`, enabled: true, tp: 0 }]),
);
const LINKS = 6;
/** An icon-only pill: a 12 px icon in 8 px padding each side, with slack. */
const ICON_PILL = 36;

/**
 * Link badges that must show in the first row at phone widths, with no health
 * reason and no client traffic, measured in the pinned Playwright image. A
 * regression that crowds the verdict shows up here first.
 */
const FLOOR: Record<string, Record<number, { idle: number; live: number }>> = {
	en: { 320: { idle: 3, live: 1 }, 375: { idle: 4, live: 3 } },
	de: { 320: { idle: 2, live: 1 }, 375: { idle: 3, live: 3 } },
	es: { 320: { idle: 2, live: 1 }, 375: { idle: 3, live: 3 } },
	ar: { 320: { idle: 3, live: 1 }, 375: { idle: 4, live: 2 } },
};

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
/** The health reason's cap below `lg`, 9rem. */
const REASON_CAP = 144;
/** The links container query hides every badge below 2.5rem. */
const BADGE_ROOM = 40;

type Box = { left: number; right: number; width: number; top: number; bottom: number };

type Feed = { form: Form; carrying: Carrying; live: boolean };

async function installSocket(page: Page, feed: () => Feed) {
	let route: WebSocketRoute | undefined;
	let offline = false;
	let lastStatus: Record<string, unknown> | undefined;
	let lastConfig: Record<string, unknown> | undefined;
	const status = (frame: Record<string, unknown>) => {
		const { form: f, carrying, live } = feed();
		const form = FORMS[f];
		const { carrying: _backend, ...rest } = frame;
		return {
			...rest,
			is_streaming: live,
			...(carrying === "absent" ? {} : { carrying: { state: carrying, startup: false } }),
			engine_bitrate: { applied_kbps: form.applied },
			linkTelemetry:
				form.measuredBps == null ? null : { links: [], measured_bps: form.measuredBps },
		};
	};
	const config = (frame: Record<string, unknown>) => ({ ...frame, max_br: FORMS[feed().form].maxBr });
	await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
		if (offline) {
			void ws.close({ code: 1011, reason: "test: box unreachable" });
			return;
		}
		route = ws;
		const server = ws.connectToServer();
		ws.onMessage((m) => server.send(m));
		server.onMessage((m) => {
			try {
				const frame = JSON.parse(String(m));
				// The test owns the health verdict; drop the backend's own.
				if (frame.health) return;
				if (frame.sensors) {
					// A decimal: "45,5 °C" in Spanish is the width that tipped 320 px over.
					frame.sensors = { "SoC temperature": 45.5, "SoC voltage": 5, "SoC current": 1 };
				}
				if (frame.netif) frame.netif = NETIF;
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
						bond: { linkCount: LINKS, activeLinks: LINKS },
					},
				}),
			);
		},
		resend() {
			if (!lastStatus || !lastConfig) throw new Error("no status/config frame captured yet");
			route?.send(
				JSON.stringify({ config: config(lastConfig), status: status(lastStatus), netif: NETIF }),
			);
		},
		async drop() {
			offline = true;
			await route?.close({ code: 1011, reason: "test: box unreachable" });
		},
	};
}

async function measure(page: Page) {
	return page.locator("[data-hud-region]").first().evaluate((strip) => {
		const rtl = getComputedStyle(strip).direction === "rtl";
		const vw = document.documentElement.clientWidth;
		// Mirrored in RTL so every check reads in the inline direction.
		const flip = (r: DOMRect): Box =>
			rtl
				? { left: vw - r.right, right: vw - r.left, width: r.width, top: r.top, bottom: r.bottom }
				: { left: r.left, right: r.right, width: r.width, top: r.top, bottom: r.bottom };
		const box = (el: Element | null): Box | null => (el ? flip(el.getBoundingClientRect()) : null);
		const q = (sel: string) => strip.querySelector(sel);
		const bitrate = q('[data-testid="hud-bitrate"]') as HTMLElement;
		const range = document.createRange();
		range.selectNodeContents(bitrate);
		const text = flip(range.getBoundingClientRect());
		const temperature = strip.querySelectorAll(':scope > [role="img"]');
		const temp = temperature[temperature.length - 1] as HTMLElement;
		const links = q('[data-testid="strip-links"]');
		const linksBox = box(links);
		const all = [...(links?.children ?? [])].map((el) => box(el)).filter((b): b is Box => b != null && b.width > 0);
		return {
			dir: rtl ? "rtl" : "ltr",
			strip: { ...box(strip), clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth },
			lifecycle: box(q('[id$="-lifecycle"]')),
			lifecycleText: q('[id$="-lifecycle"]')?.textContent?.trim() ?? "",
			health: box(q('[data-testid="stream-health"]')),
			reason: box(q('[data-testid="stream-health-reason"]')),
			verdict: box(q('[data-testid="stream-verdict"]')),
			bitrate: { ...box(bitrate), clientWidth: bitrate.clientWidth, scrollWidth: bitrate.scrollWidth },
			bitrateText: text,
			temp: { ...box(temp), text: temp.textContent ?? "", shown: temp.innerText.trim() },
			bitrateShown: bitrate.innerText.trim(),
			more: (() => {
				const el = q('[data-testid="strip-links-more"]') as HTMLElement | null;
				return el ? { ...box(el), text: el.textContent?.trim() ?? "" } : null;
			})(),
			links: linksBox,
			total: links?.children.length ?? 0,
			// Only the first row shows; a badge that wrapped is clipped away. A badge
			// counts only when it sits wholly inside the links box, top to bottom.
			badges: all.filter((b) => linksBox != null && b.top >= linksBox.top - 1 && b.bottom <= linksBox.bottom + 1),
		};
	});
}

type Geometry = Awaited<ReturnType<typeof measure>>;

/** Nothing overlaps, nothing leaves the strip, each badge is whole. */
function expectFits(g: Geometry, at: string, links = LINKS) {
	expect(g.strip.scrollWidth, `strip does not overflow (${at})`).toBeLessThanOrEqual(g.strip.clientWidth);
	expect(g.temp.right ?? 0, `temperature stays inside the strip (${at})`).toBeLessThanOrEqual(
		(g.strip.right ?? 0) + TOL,
	);
	expect(g.temp.left ?? 0, `temperature starts inside the strip (${at})`).toBeGreaterThanOrEqual(
		(g.strip.left ?? 0) - TOL,
	);
	expect(g.temp.text, `temperature value is shown (${at})`).toContain("45");
	for (const [part, b] of [
		["lifecycle badge", g.lifecycle],
		["health label", g.health],
		["health reason", g.reason],
	] as const) {
		if (part === "lifecycle badge") expect(b, `${part} renders (${at})`).not.toBeNull();
		if (b) {
			expect(b.right, `${part} ends before the bitrate (${at})`).toBeLessThanOrEqual(
				(g.bitrate.left ?? 0) + TOL,
			);
		}
	}
	if (g.reason) {
		// The reason shrinks with the verdict; it never spills past it.
		expect(g.reason.right, `health reason stays inside the verdict (${at})`).toBeLessThanOrEqual(
			(g.verdict?.right ?? 0) + TOL,
		);
	}
	expect(g.bitrate.scrollWidth, `bitrate is not clipped (${at})`).toBeLessThanOrEqual(g.bitrate.clientWidth + TOL);
	expect(g.bitrateText.right, `bitrate text fits its box (${at})`).toBeLessThanOrEqual((g.bitrate.right ?? 0) + TOL);
	if (links) expect(g.total, `six link badges are rendered (${at})`).toBe(links);
	// Badges that wrapped out of sight are counted after the visible ones.
	const hidden = g.total - g.badges.length;
	if (links && hidden > 0) {
		expect(g.more?.text, `hidden links are counted (${at})`).toBe(`+${hidden}`);
		const more = g.more as Box;
		if (more.width > 0) {
			expect(more.left, `the count follows the links (${at})`).toBeGreaterThanOrEqual((g.links?.left ?? 0) - TOL);
			expect(more.right, `the count ends before the temperature (${at})`).toBeLessThanOrEqual(
				(g.temp.left ?? 0) + TOL,
			);
		} else {
			// Squeezed below its own width, the count gives way rather than overlap.
			expect(g.links?.width ?? 0, `the count hides only where no badge fits (${at})`).toBeLessThan(BADGE_ROOM);
		}
	} else if (links) {
		expect(g.more, `no count while every link shows (${at})`).toBeNull();
	}
	for (const badge of g.badges) {
		expect(
			badge.left >= (g.links?.left ?? 0) - TOL && badge.right <= (g.links?.right ?? 0) + TOL,
			`link badge ${JSON.stringify(badge)} is whole inside ${JSON.stringify(g.links)} (${at})`,
		).toBe(true);
	}
}

/** Phones show "19.9" after an arrow and "45.5°"; from `sm` up the units return. */
function expectUnits(g: Geometry, width: number, live: boolean, at: string) {
	if (width < 640) {
		expect(g.bitrateShown, `phone bitrate drops its unit (${at})`).not.toMatch(/bps/);
		expect(g.temp.shown, `phone temperature drops the C (${at})`).toMatch(/°$/);
	} else {
		if (live) expect(g.bitrateShown, `bitrate keeps its unit from sm (${at})`).toMatch(/bps/);
		expect(g.temp.shown, `temperature keeps °C from sm (${at})`).toMatch(/°C$/);
	}
}

/** Not live, the traffic pill is an icon on phones and icon plus word from `sm`. */
function expectTrafficPill(g: Geometry, width: number, at: string) {
	const w = g.lifecycle?.width ?? 0;
	if (width < 640) expect(w, `traffic pill is icon only (${at})`).toBeLessThanOrEqual(ICON_PILL);
	else expect(w, `traffic pill shows its word (${at})`).toBeGreaterThan(ICON_PILL);
}

for (const c of CASES) {
	const name = `${c.locale} ${c.width}x${c.height}${c.touch ? " touch" : ""}`;
	test(`HUD strip keeps its four facts apart at ${name}`, async ({ page }, info) => {
		test.skip(info.project.name !== "desktop");
		test.setTimeout(120_000);
		const messages: Record<string, string> = JSON.parse(
			readFileSync(new URL(`../../../../packages/i18n/messages/${c.locale}.json`, import.meta.url), "utf8"),
		);
		const trafficWord = (carrying: Carrying) =>
			carrying === "streaming" ? messages["hud.active"] : carrying === "unknown" ? messages["hud.checking"] : undefined;
		const feed: Feed = { form: "short", carrying: "absent", live: false };
		const socket = await installSocket(page, () => feed);
		await page.addInitScript((code: string) => {
			localStorage.setItem("locale", JSON.stringify({ code }));
		}, c.locale);
		await page.setViewportSize({ width: c.width, height: c.height });
		await page.goto(c.touch ? "/?mode=touch" : "/");
		await ensureAuthenticated(page);
		const strip = page.locator("[data-hud-region]").first();
		await expect(strip).toBeVisible({ timeout: 30000 });
		// The intended locale, not an English fallback, and its direction.
		await expect(page.locator("html")).toHaveAttribute("lang", c.locale);
		const dir = c.locale === "ar" ? "rtl" : "ltr";
		await expect.poll(() => strip.evaluate((el) => getComputedStyle(el).direction)).toBe(dir);
		const leadBadge = strip.locator('[id$="-lifecycle"]');
		const addon = strip.getByTestId("hud-traffic-addon");
		const apply = async (next: Feed) => {
			Object.assign(feed, next);
			socket.resend();
			const word = trafficWord(next.carrying);
			// Client traffic rides on the lead badge: a grey add-on beside Live, the
			// badge itself when not live. Its word is the title and the accessible
			// name; the strip has no line of its own.
			if (next.live) {
				await expect(leadBadge).toContainText(messages["hud.live"]);
				if (word) await expect(addon).toHaveAttribute("title", word);
				else await expect(addon).toHaveCount(0);
			} else {
				await expect(leadBadge).toHaveText(word ?? messages["hud.idle"]);
				if (word) await expect(leadBadge).toHaveAttribute("title", word);
				await expect(addon).toHaveCount(0);
			}
			await expect(strip.getByTestId("carrying-status")).toHaveCount(0);
			await expect(strip.locator('[data-testid="strip-links"] > [role="img"]')).toHaveCount(LINKS);
			if (next.form === "throttled") {
				await expect(page.getByTestId("hud-bitrate")).toHaveAttribute("data-below-limit", "true");
			}
		};

		// Phase 1: no health reason.
		for (const live of [false, true]) {
			const counts: Partial<Record<Carrying, number>> = {};
			// Status frames merge, so "no payload" can only come first.
			const states: Carrying[] = live ? ["idle", "streaming", "unknown"] : ["absent", "idle", "streaming", "unknown"];
			for (const carrying of states) {
				const form: Form = live ? "throttled" : "short";
				await apply({ form, carrying, live });
				const g = await measure(page);
				const at = `${name}, ${live ? "live, throttled" : "idle encoder"}, no reason, client traffic ${carrying}`;
				expect(g.dir, `strip direction (${at})`).toBe(dir);
				expectFits(g, at);
				expectUnits(g, c.width, live, at);
				if (live) expect(g.health, `the verdict shows while live (${at})`).not.toBeNull();
				else expect(g.health, `an idle verdict is left to the lead badge (${at})`).toBeNull();
				if (!live && trafficWord(carrying)) expectTrafficPill(g, c.width, at);
				counts[carrying] = g.badges.length;
				if (process.env.HUD_STRIP_LOG) {
					console.log("COUNT", JSON.stringify({ locale: c.locale, width: c.width, live, carrying, links: g.badges.length }));
				}
			}
			const at = `${name}, ${live ? "live" : "idle encoder"}, no reason`;
			// Idle client traffic never takes link room. On phones the Active and
			// Checking pills are an icon, narrower than Idle's word.
			if (!live) expect(counts.idle, `idle client traffic costs no link badge (${at})`).toBe(counts.absent);
			if (!live && c.width < 640) {
				expect(counts.streaming, `the Active pill costs no link badge (${at})`).toBeGreaterThanOrEqual(counts.idle ?? 0);
				expect(counts.unknown, `the Checking pill costs no link badge (${at})`).toBeGreaterThanOrEqual(counts.idle ?? 0);
			}
			const floor = FLOOR[c.locale]?.[c.width]?.[live ? "live" : "idle"];
			if (floor !== undefined) {
				expect(counts.idle ?? 0, `first-row link badges at ${c.width} px (${at})`).toBeGreaterThanOrEqual(floor);
			}
		}

		// Phase 2: a long health reason, live, through the three bitrate forms.
		socket.sendHealth();
		await expect(page.getByTestId("stream-health-reason")).toBeVisible();
		const bitrate = page.getByTestId("hud-bitrate");
		for (const traffic of ["idle", "streaming"] as const) {
			for (const next of Object.keys(FORMS) as Form[]) {
				await apply({ form: next, carrying: traffic, live: true });
				if (next === "short") await expect(bitrate).not.toHaveAttribute("data-measured", "true");
				else await expect(bitrate).toHaveAttribute("data-measured", "true");
				if (next !== "throttled") await expect(bitrate).not.toHaveAttribute("data-below-limit", "true");

				const g = await measure(page);
				const at = `${name}, ${next} bitrate, client traffic ${traffic}`;
				expect(g.reason, `health reason renders (${at})`).not.toBeNull();
				expectFits(g, at);
				// From `sm` up a long reason must not push the links out unseen: a badge
				// or their count shows. With the Active add-on and a measured bitrate the
				// count can take the last badge's room (German, Spanish at 768 px). Fully
				// throttled (three bitrates) they may drop out, but whole.
				if (c.width >= 640 && next !== "throttled") {
					const seen = g.badges.length + ((g.more?.width ?? 0) > 0 ? 1 : 0);
					expect(seen, `a link badge or the link count shows (${at})`).toBeGreaterThan(0);
				}
			}
		}

		// Phone widths: the long reason under every lead badge, live and not. At
		// 320 px the verdict has to shrink, and the reason has to shrink with it
		// instead of keeping its 9rem cap across the bitrate.
		if (c.width < 640) {
			for (const live of [false, true]) {
				for (const carrying of ["idle", "streaming", "unknown"] as const) {
					await apply({ form: "short", carrying, live });
					const g = await measure(page);
					const at = `${name}, ${live ? "live" : "idle encoder"}, long reason, client traffic ${carrying}`;
					expect(g.reason, `health reason renders (${at})`).not.toBeNull();
					expectFits(g, at);
				}
			}
			// At 320 px live, the strip has only a few pixels to spare beside the
			// reason; a wider font or the stale clock icon uses them up. Widen the
			// bitrate until the verdict must shrink 16 px below the reason's cap:
			// the reason follows it.
			if (c.width === 320) {
				await apply({ form: "short", carrying: "streaming", live: true });
				const before = await measure(page);
				const room = (before.links?.width ?? 0) + (before.more?.width ?? 0);
				const verdictExtra = Math.max(0, (before.verdict?.width ?? 0) - REASON_CAP);
				const wider = await page.addStyleTag({
					content: `[data-testid="hud-bitrate"] { padding-inline-start: ${Math.ceil(room + verdictExtra) + 16}px; }`,
				});
				const at = `${name}, live, long reason, bitrate widened past the strip's room`;
				const g = await measure(page);
				expect(g.reason?.width ?? 0, `the reason gives up width (${at})`).toBeLessThan(REASON_CAP);
				expectFits(g, at);
				await wider.evaluate((el) => el.remove());
			}
		}

		// Offline at phone widths: a stale temperature and the widest lead badge.
		if (c.width <= 390) {
			await apply({ form: "short", carrying: "streaming", live: false });
			await socket.drop();
			await expect(leadBadge).toHaveText(messages["hud.offline"], { timeout: 30000 });
			await expect(addon).toHaveCount(0);
			await expect(leadBadge).not.toHaveAttribute("data-traffic");
			// The links may go stale or drop away; the rest has to fit.
			expectFits(await measure(page), `${name}, offline`, 0);
		}
	});
}
