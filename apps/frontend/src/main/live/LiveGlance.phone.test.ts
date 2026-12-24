// @vitest-environment jsdom
/**
 * Phone Live glance and bitrate sheet.
 */

import type {
	LinkTelemetryMessage,
	UplinkKind,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	ingestLinkKey,
	projectIngestLinks,
} from "$lib/components/custom/ingest-link-view";
import { createLinkNameProjection } from "$lib/helpers/link-names";
import { installBackGesture } from "../../tests/helpers/back-gesture";
import { en } from "../../tests/helpers/catalog";
import CompactRate from "./CompactRate.svelte";
import LiveGlance from "./LiveGlance.svelte";
import PhoneBitrateControl from "./PhoneBitrateControl.svelte";

function telemetry(
	links: {
		iface: string;
		weight: number;
		bps?: number;
		stale?: boolean;
		carrying?: boolean;
		kind?: UplinkKind;
	}[],
	wifi?: WifiStatus,
) {
	const frame: LinkTelemetryMessage = {
		links: links.map((l, i) => ({
			conn_id: String(i + 1),
			link_id: `link-${l.iface}`,
			iface: l.iface,
			rtt_ms: 40,
			nak_count: 0,
			weight_percent: l.weight,
			bitrate_bps: l.bps,
			stale: l.stale ?? false,
			...(l.carrying === undefined ? {} : { carrying: l.carrying }),
		})),
	};
	const names = createLinkNameProjection()({ wifi });
	const observations = new Map(
		frame.links.map((link, index) => {
			const kind = links[index]?.kind;
			return [
				ingestLinkKey(link),
				{ kind, wifiCurrent: kind === "wifi" },
			] as const;
		}),
	);
	return projectIngestLinks(frame.links, [], names, observations);
}

describe("LiveGlance", () => {
	afterEach(cleanup);

	it("shows the bitrate, one verdict and a bar per link, without engine numbers", () => {
		const { container } = render(LiveGlance, {
			props: {
				bitrateKbps: 4200,
				bitrateMeasured: true,
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 100, bps: 3_000_000 },
					{ iface: "wlan0", weight: 0, bps: 1_200_000 },
				]),
			},
		});
		expect(screen.getByRole("img", { name: "4.2 Mbps" })).toBeDefined();
		expect(container.textContent).toContain(en.hud.bitrateSending);
		expect(container.textContent).toContain(en.live.glance.allSending);
		expect(container.querySelectorAll("li")).toHaveLength(2);
		expect(screen.getAllByRole("listitem")[1]?.textContent).toContain(
			"1.2 Mbps",
		);
		expect(container.textContent).not.toContain(en.live.ingest.rtt);
		expect(container.textContent).not.toContain(en.live.ingest.nak);
	});

	it("marks the snapshot stale without claiming a link failed", () => {
		render(LiveGlance, {
			props: {
				bitrateKbps: 2000,
				feed: "stale",
				rows: telemetry([
					{ iface: "usb0", weight: 100, bps: 2_000_000, stale: true },
					{ iface: "wlan0", weight: 0, bps: 0, stale: true },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkDown,
		);
		for (const row of screen.getAllByRole("listitem"))
			expect(row.textContent).toContain("—");
	});

	it("a link the sender keeps in reserve reads Standby, and the stream still reads as sending", () => {
		render(LiveGlance, {
			props: {
				bitrateKbps: 2000,
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 4, bps: 2_000_000 },
					{ iface: "wlan0", weight: 96, bps: 0 },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.standbyReady,
		);
		const reserve = screen.getAllByRole("listitem")[1];
		expect(reserve?.querySelector("[data-testid=link-standby]")).not.toBeNull();
		expect(reserve?.textContent).toContain(en.network.view.standby);
		expect(reserve?.textContent).not.toContain("kbps");
		expect(reserve?.querySelector("[style*=width]")).toBeNull();
		const carrying = screen.getAllByRole("listitem")[0];
		expect(carrying?.querySelector("[data-testid=link-standby]")).toBeNull();
		expect(carrying?.textContent).toContain("2 Mbps");
	});

	it("probe copies on a reserve link do not count as sending", () => {
		render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 10, bps: 4_000_000 },
					{ iface: "wlan0", weight: 90, bps: 20_000 },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.standbyReady,
		);
		expect(screen.getAllByTestId("link-standby")).toHaveLength(1);
	});

	it("a link the sender does not count as connected reads as carrying no data, not Standby", () => {
		const { container } = render(LiveGlance, {
			props: {
				bitrateKbps: 2000,
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 100, bps: 2_000_000 },
					{ iface: "wlan0", weight: 0, bps: 0 },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkNoData,
		);
		expect(container.querySelector("[data-testid=link-standby]")).toBeNull();
		expect(screen.getAllByRole("listitem")[1]?.textContent).toContain("0 kbps");
	});

	it("keepalives on a link the sender does not count as connected are not sending", () => {
		const { container } = render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 60, bps: 4_000_000 },
					{ iface: "wlan0", weight: 40, bps: 20_000 },
					{ iface: "eth0", weight: 0, bps: 320 },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkNoData,
		);
		expect(container.textContent).not.toContain(en.live.glance.allSending);
		expect(container.textContent).not.toContain(en.live.glance.standbyReady);
	});

	it("a low-share link the backend reports as carrying is sending, even at a rounded-down score of 0", () => {
		render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 100, bps: 4_000_000, carrying: true },
					{ iface: "wlan0", weight: 0, bps: 40_000, carrying: true },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.allSending,
		);
	});

	it("a link whose counter stood still reads as carrying no data, as on Network", () => {
		render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 50, bps: 3_000_000 },
					{ iface: "wlan0", weight: 50, bps: 900_000, carrying: false },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkNoData,
		);
	});

	it("a no-data link outranks a reserve link in the verdict", () => {
		render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([
					{ iface: "usb0", weight: 50, bps: 3_000_000 },
					{ iface: "wlan0", weight: 50, bps: 0 },
					{ iface: "eth0", weight: 0, bps: 0 },
				]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkNoData,
		);
		expect(screen.getAllByTestId("link-standby")).toHaveLength(1);
	});

	it("a lone link at zero is not Standby: nothing else carries the stream", () => {
		const { container } = render(LiveGlance, {
			props: {
				feed: "fresh",
				rows: telemetry([{ iface: "usb0", weight: 100, bps: 0 }]),
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.linkNoData,
		);
		expect(container.querySelector("[data-testid=link-standby]")).toBeNull();
	});

	it("a stale snapshot shows no Standby badge", () => {
		const { container } = render(LiveGlance, {
			props: {
				feed: "stale",
				rows: telemetry([
					{ iface: "usb0", weight: 50, bps: 3_000_000 },
					{ iface: "wlan0", weight: 50, bps: 0 },
				]),
			},
		});
		expect(container.querySelector("[data-testid=link-standby]")).toBeNull();
	});

	it("keeps a single intelligible rate for screen readers", () => {
		render(LiveGlance, {
			props: { bitrateKbps: 3600, rows: [], feed: "waiting" },
		});
		expect(screen.getByRole("img", { name: "3.6 Mbps" })).toBeDefined();
	});

	it("waits while no link has reported", () => {
		const { container } = render(LiveGlance, {
			props: { bitrateKbps: 6000, rows: [], feed: "waiting" },
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.ingest.waiting,
		);
		expect(container.querySelectorAll("li")).toHaveLength(0);
	});

	it("keeps an absent headline distinct from a measured zero", async () => {
		const { rerender } = render(CompactRate, {
			props: { kbps: undefined },
		});
		expect(screen.getByText("—")).toBeDefined();
		await rerender({ kbps: 0 });
		expect(screen.getByRole("img", { name: "0 kbps" })).toBeDefined();
	});

	it("does not infer traffic from a weight-only snapshot", () => {
		render(LiveGlance, {
			props: {
				rows: telemetry([{ iface: "usb0", weight: 100 }]),
				feed: "fresh",
			},
		});
		expect(screen.getByRole("status").textContent?.trim()).toBe(
			en.live.glance.down,
		);
		expect(screen.getByRole("listitem").textContent).toContain("—");
	});

	it("keeps link names and readings paired when a sender reorders the roster", async () => {
		const wired = {
			iface: "eth0",
			weight: 50,
			bps: 2_000_000,
			kind: "ethernet",
		} as const;
		const wifi = {
			iface: "wlan0",
			weight: 50,
			bps: 1_000_000,
			kind: "wifi",
		} as const;
		const radios = { "1": { ifname: wifi.iface, conn: "", hw: "", saved: {} } };
		const { rerender } = render(LiveGlance, {
			props: { rows: telemetry([wired, wifi], radios), feed: "fresh" },
		});
		const readRows = () =>
			screen
				.getAllByRole("listitem")
				.map((row) => row.textContent?.replace(/\s+/g, " ").trim());
		const [first, second] = readRows();
		expect(first).toBe("Ethernet 1 2 Mbps");
		expect(second).toBe("Wi-Fi 1 1 Mbps");
		await rerender({ rows: telemetry([wifi, wired], radios) });
		expect(readRows()).toEqual([second, first]);
	});

	describe("a modem the running stream lost", () => {
		const lost = [
			{
				key: "link-wwan0",
				iface: "wwan0",
				label: "Northwind · RM520N",
				state: "Searching",
			},
		];

		it("keeps its row with its state, and the bond does not read as all sending", () => {
			const { container } = render(LiveGlance, {
				props: {
					bitrateKbps: 4200,
					bitrateMeasured: true,
					feed: "fresh",
					rows: telemetry([
						{ iface: "usb0", weight: 50, bps: 3_000_000 },
						{ iface: "wlan0", weight: 50, bps: 1_200_000 },
					]),
					lost,
				},
			});
			const verdict = screen.getByRole("status");
			expect(verdict.textContent?.trim()).toBe(en.live.glance.linkNoData);
			expect(verdict.querySelector("span")?.getAttribute("style")).toContain(
				"--muted-foreground",
			);
			const rows = screen.getAllByRole("listitem");
			expect(rows).toHaveLength(3);
			expect(rows[2]?.textContent?.replace(/\s+/g, " ").trim()).toBe(
				"Northwind · RM520N Searching",
			);
			expect(
				container.querySelectorAll('[data-testid="live-traffic-fill"]'),
			).toHaveLength(2);
		});

		it("is not hidden behind an empty list", () => {
			render(LiveGlance, {
				props: { bitrateKbps: 4200, feed: "fresh", rows: [], lost },
			});
			expect(screen.getByRole("status").textContent?.trim()).toBe(
				en.live.glance.linkNoData,
			);
			expect(screen.getAllByRole("listitem")).toHaveLength(1);
		});
	});
});

describe("PhoneBitrateControl", () => {
	beforeEach(() => {
		// The slider measures itself; jsdom has no ResizeObserver.
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("closes the sheet when the screen widens past 640 px", async () => {
		const viewport = Object.assign(new EventTarget(), { matches: false });
		// The loading dialog subscribes to a different breakpoint.
		vi.stubGlobal("matchMedia", (query: string) =>
			query === "(min-width: 640px)"
				? viewport
				: Object.assign(new EventTarget(), { matches: false }),
		);
		render(PhoneBitrateControl, {
			props: {
				bitrateDraft: 5000,
				bitrateLabel: "5 Mbps",
				step: 250,
				bitrateMin: 500,
				bitrateMax: 12000,
				sliderMin: 1000,
				sliderMax: 10000,
				onStep: () => {},
				onSliderChange: () => {},
				onSliderCommit: () => {},
			},
		});
		await fireEvent.click(
			screen.getByRole("button", { name: "Change bitrate limit, now 5 Mbps" }),
		);
		await screen.findByRole("dialog", { name: en.live.adjustBitrate });
		viewport.matches = true;
		viewport.dispatchEvent(new Event("change"));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("the phone value button opens the same adjuster in a sheet", async () => {
		const gesture = installBackGesture();
		const onStep = vi.fn();
		render(PhoneBitrateControl, {
			props: {
				bitrateDraft: 5000,
				bitrateLabel: "5 Mbps",
				step: 250,
				bitrateMin: 500,
				bitrateMax: 12000,
				sliderMin: 1000,
				sliderMax: 10000,
				onStep,
				onSliderChange: () => {},
				onSliderCommit: () => {},
			},
		});
		const open = screen.getByRole("button", {
			name: "Change bitrate limit, now 5 Mbps",
		});
		await fireEvent.click(open);
		const sheet = await screen.findByRole("dialog");
		expect(sheet.textContent).toContain(en.live.adjustBitrate);
		await fireEvent.click(
			within(sheet).getByRole("button", { name: /^\+250 / }),
		);
		await waitFor(() => expect(onStep).toHaveBeenCalledWith(250));
		// Android's back gesture closes it; the Live tab stays.
		expect(gesture.back()).toBe("closed");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});
});
