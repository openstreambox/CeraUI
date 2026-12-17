// @vitest-environment jsdom
/**
 * HudBar status sheet: what each bonded link row says it sends.
 *
 * Kept apart from HudBar.test.ts, which stubs the Badge out; here the real
 * speed badge renders so the rate itself is checked. Devices on the hotspot
 * and a relay ride the same uplinks as the stream, so a row always shows the
 * interface's own rate, and beside it the stream's rate or Standby. With no
 * stream it shows what the interface sends, never a gated "0 kbps".
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { HudState, LinkSignal } from "$lib/types/hud";

import HudBar from "./HudBar.svelte";

const state = vi.hoisted(() => ({
	hud: undefined as HudState | undefined,
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => ({ carrying: undefined }),
}));

vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: () => state.hud,
	getSocTelemetry: () => ({
		temp: null,
		voltage: null,
		current: null,
		isStale: false,
	}),
}));

vi.mock("$lib/stores/stream-health.svelte", () => ({
	getStreamHealthState: () => "unknown",
	getStreamHealthRollup: () => null,
}));

vi.mock("$lib/stores/buffering.svelte", () => ({
	getBufferingState: () => null,
}));

vi.mock("$lib/stores/display-profile.svelte", () => ({
	getDisplayProfile: () => ({ theme: "lcd" }),
	getDisplayRefreshNonce: () => 0,
	prefersEinkTheme: () => false,
}));

const noop = vi.hoisted(() => async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$lib/components/custom/BondConstellation.svelte", noop);
vi.mock("$lib/components/custom/BufferingIndicator.svelte", noop);
vi.mock("$lib/components/custom/LinkIndicator.svelte", noop);

function modem(
	id: string,
	linkIndex: number,
	extra: Partial<LinkSignal>,
): LinkSignal {
	return {
		id,
		type: "modem",
		linkIndex,
		signal: 70,
		label: `Modem ${linkIndex + 1}`,
		isConnected: true,
		isStale: false,
		throughputKbps: 0,
		rateTxKbps: 0,
		rateRxKbps: 0,
		enabled: true,
		connectionState: "connected",
		...extra,
	};
}

function hud(isStreaming: boolean, links: LinkSignal[]): HudState {
	return {
		isStreaming,
		isStreamingStale: false,
		bitrateKbps: isStreaming ? 4600 : null,
		measuredBitrateKbps: isStreaming ? 4626 : null,
		isBitrateStale: false,
		links,
		staleInterfaces: new Set<string>(),
		temperature: null,
		voltage: null,
		current: null,
		inputVoltage: null,
		isSensorsStale: false,
		isConnected: true,
		isFullyStale: false,
		isUpdating: false,
		lastUpdatedAt: { streaming: null, sensors: null, modems: null },
	};
}

async function rows(): Promise<Map<string, HTMLElement>> {
	render(HudBar);
	const trigger = document.querySelector<HTMLElement>("[data-hud-region]");
	if (!trigger) throw new Error("HUD trigger not rendered");
	await fireEvent.click(trigger);
	await waitFor(() => screen.getByRole("dialog"));
	return new Map(
		[
			...document.querySelectorAll<HTMLElement>('[data-testid="hud-link-row"]'),
		].map((row) => [row.dataset.iface ?? "", row]),
	);
}

function text(el: Element | null | undefined): string {
	return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
}

beforeEach(() => {
	state.hud = undefined;
});

describe("HudBar status sheet: link rates", () => {
	it("keeps a reserve link's own rate in view beside Standby", async () => {
		state.hud = hud(true, [
			modem("wwan0", 0, {
				streamKbps: 4600,
				throughputKbps: 4790,
				rateTxKbps: 4790,
			}),
			modem("wwan1", 1, {
				isStandby: true,
				streamKbps: 26,
				throughputKbps: 230,
				rateTxKbps: 230,
			}),
		]);
		const reserve = (await rows()).get("wwan1");
		expect(
			text(reserve?.querySelector('[data-testid="link-all-traffic"]')),
		).toBe("All traffic 230 kbps");
		expect(
			reserve?.querySelector('[data-testid="link-standby"]'),
		).not.toBeNull();
		expect(reserve?.querySelector('[data-testid="link-stream"]')).toBeNull();
	});

	it("shows the interface's rate and the stream's own rate side by side", async () => {
		state.hud = hud(true, [
			modem("wwan0", 0, {
				streamKbps: 2000,
				throughputKbps: 5200,
				rateTxKbps: 5200,
			}),
		]);
		const row = (await rows()).get("wwan0");
		expect(text(row?.querySelector('[data-testid="link-all-traffic"]'))).toBe(
			"All traffic 5.2 Mbps",
		);
		expect(text(row?.querySelector('[data-testid="link-stream"]'))).toBe(
			"Stream 2.0 Mbps",
		);
	});

	it("shows no number when the interface reports no measured rate", async () => {
		// An older backend sends no per-second rate. The stream-gated value is no
		// stand-in (it would read the stream's own counter, or 0 while idle).
		state.hud = hud(true, [
			modem("wwan0", 0, {
				streamKbps: 1700,
				throughputKbps: 1800,
				rateTxKbps: null,
			}),
		]);
		const row = (await rows()).get("wwan0");
		expect(text(row?.querySelector('[data-testid="link-all-traffic"]'))).toBe(
			"All traffic —",
		);
		expect(text(row?.querySelector('[data-testid="link-stream"]'))).toBe(
			"Stream 1.7 Mbps",
		);
	});

	it("shows no number, not 0 kbps, for an idle link without a measured rate", async () => {
		state.hud = hud(false, [
			modem("wwan0", 0, { throughputKbps: 0, rateTxKbps: null }),
		]);
		const row = (await rows()).get("wwan0");
		expect(text(row?.querySelector('[data-testid="link-all-traffic"]'))).toBe(
			"All traffic —",
		);
	});

	it("shows what each link sends when the box only relays, not 0 kbps", async () => {
		// No stream of its own: the store gates throughputKbps to 0, while the
		// kernel sees a relayed phone's stream going out.
		state.hud = hud(false, [
			modem("wwan0", 0, {
				throughputKbps: 0,
				rateTxKbps: 3100,
			}),
		]);
		const row = (await rows()).get("wwan0");
		expect(text(row?.querySelector('[data-testid="link-all-traffic"]'))).toBe(
			"All traffic 3.1 Mbps",
		);
		expect(text(row)).not.toContain("0 kbps");
		expect(row?.querySelector('[data-testid="link-stream"]')).toBeNull();
	});
});
