// @vitest-environment jsdom
/**
 * BondedLinksSection — per-link telemetry JOIN proof (T5).
 *
 * The backend mock (buildMockLinkTelemetry) emits `status.linkTelemetry[].iface`
 * values that MUST exactly equal the FE-derived `link.id`, or every card renders
 * a "--" placeholder (green backend test, dead UI — the #1 failure mode). This
 * suite reproduces the `streaming-active` canonical link set (eth0 + usb0/usb1 +
 * wlan0/wlan1) and the mock's telemetry shape, then proves every card joins a
 * REAL RTT value instead of "--".
 */

import { setLocale } from "@ceraui/i18n/svelte";
import type { LinkTelemetryMessage } from "@ceraui/rpc/schemas";
import { render, within } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import type { LinkSignal } from "$lib/types/hud";

import BondedLinksSection from "./BondedLinksSection.svelte";

const PLACEHOLDER = "--";

// The exact bonded ids the frontend derives for MOCK_SCENARIO=streaming-active
// (T4 canonical set) — eth0 always, usbN modems, wifi radios.
const STREAMING_ACTIVE_IFACES = ["eth0", "usb0", "usb1", "wlan0", "wlan1"];

function linkFor(id: string, index: number): LinkSignal {
	const type: LinkSignal["type"] = id.startsWith("wlan")
		? "wifi"
		: id.startsWith("eth")
			? "ethernet"
			: "modem";
	return {
		id,
		type,
		linkIndex: index,
		signal: type === "modem" ? 72 : type === "wifi" ? 55 : null,
		label: id,
		isConnected: true,
		isStale: false,
		throughputKbps: 5000,
		enabled: true,
		connectionState: "connected",
	};
}

// Mirror of buildMockLinkTelemetry's row shape for the same iface set: plausible
// values whose iface equals the FE link id (the join under test).
function streamingActiveTelemetry(): LinkTelemetryMessage {
	return {
		links: STREAMING_ACTIVE_IFACES.map((iface, index) => ({
			conn_id: String(index),
			iface,
			rtt_ms: 25 + index * 6,
			nak_count: index % 3,
			weight_percent: 100,
			stale: false,
		})),
	};
}

function cardFor(container: HTMLElement, id: string): HTMLElement {
	const card = container.querySelector<HTMLElement>(
		`[data-testid="bonded-link-card"][data-link-id="${id}"]`,
	);
	expect(card, `card for ${id} must render`).not.toBeNull();
	return card as HTMLElement;
}

describe("BondedLinksSection — mock link-telemetry join (T5)", () => {
	it("renders a REAL RTT (not '--') on every card for the streaming-active set", () => {
		const links = STREAMING_ACTIVE_IFACES.map(linkFor);
		const { container } = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: streamingActiveTelemetry(),
			},
		});

		for (const iface of STREAMING_ACTIVE_IFACES) {
			const card = cardFor(container, iface);
			const rtt =
				within(card).getByTestId("link-rtt").textContent?.trim() ?? "";
			expect(
				rtt,
				`${iface} must show a real RTT, not the placeholder`,
			).not.toBe(PLACEHOLDER);
			expect(rtt).toMatch(/^\d+\s/);
			expect(within(card).getByTestId("link-weight").textContent?.trim()).toBe(
				"100%",
			);
			expect(
				within(card).getByTestId("link-telemetry").getAttribute("data-stale"),
			).toBe("false");
		}
	});

	it("renders exactly one compact single-line row per link (row-height class changed)", () => {
		const links = STREAMING_ACTIVE_IFACES.map(linkFor);
		const { container } = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: streamingActiveTelemetry(),
			},
		});

		const rows = container.querySelectorAll<HTMLElement>(
			'[data-testid="bonded-link-card"]',
		);
		expect(rows.length).toBe(STREAMING_ACTIVE_IFACES.length);

		for (const row of rows) {
			// Single-line row: horizontal flex, vertically centered, compact height.
			expect(row.className).toContain("items-center");
			// A TOKEN check, not a substring one: `toContain("py-1")` is satisfied by
			// `py-1.5` as well, so the density this leg pins would survive its own
			// regression.
			expect(row.classList.contains("py-1")).toBe(true);
			// The old two-row layout (flex-col) is gone.
			expect(row.className).not.toContain("flex-col");
		}
	});

	it("carries all three telemetry cells inline on the SAME row as identity + speed", () => {
		const links = STREAMING_ACTIVE_IFACES.map(linkFor);
		const { container } = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: streamingActiveTelemetry(),
			},
		});

		for (const iface of STREAMING_ACTIVE_IFACES) {
			const card = cardFor(container, iface);
			// identity + speed + all three telemetry cells share ONE row element.
			expect(within(card).getByTestId("link-rtt")).toBeTruthy();
			expect(within(card).getByTestId("link-nak")).toBeTruthy();
			expect(within(card).getByTestId("link-weight")).toBeTruthy();
			expect(
				card.querySelector("[data-live-value]"),
				`${iface} speed badge shares the row`,
			).not.toBeNull();
		}
	});

	it("renders Skeletons in-place (not '--') while the telemetry feed has not arrived", () => {
		const links = [linkFor("eth0", 0)];
		const { container } = render(BondedLinksSection, {
			// linkTelemetry omitted → undefined → telemetryLoading = true. Streaming,
			// because the cells only exist while there is a stream to measure.
			props: { links, modemEntries: [], streaming: true },
		});

		const card = cardFor(container, "eth0");
		expect(
			within(card).getByTestId("link-telemetry-skeleton"),
			"loading feed shows a Skeleton",
		).toBeTruthy();
		// No "--" flicker: the value cells are not mounted while loading.
		expect(within(card).queryByTestId("link-rtt")).toBeNull();
	});

	it("shows '--' when a card's id has no matching telemetry iface (join miss)", () => {
		// A telemetry iface NOT in the derived link-id set proves the negative:
		// the mismatched card falls back to the placeholder.
		const links = [linkFor("eth0", 0)];
		const mismatched: LinkTelemetryMessage = {
			links: [
				{
					conn_id: "0",
					iface: "usb9",
					rtt_ms: 33,
					nak_count: 0,
					weight_percent: 100,
					stale: false,
				},
			],
		};
		const { container } = render(BondedLinksSection, {
			props: { links, modemEntries: [], linkTelemetry: mismatched },
		});

		const card = cardFor(container, "eth0");
		expect(within(card).getByTestId("link-rtt").textContent?.trim()).toBe(
			PLACEHOLDER,
		);
	});
});

describe("BondedLinksSection — no RTT / NAK / weight while idle", () => {
	// Before anything streams there is no srtla_send to measure, so every card
	// carried three empty cells (skeleton bars under the mock, "--" on a device).
	// The cells appear once a stream runs, or as soon as telemetry rows exist.
	it.each([
		["the feed has not arrived", undefined],
		["the device reports no sender", null],
	])("hides the cells on every card while idle and %s", (_, linkTelemetry) => {
		const links = [linkFor("eth0", 0), linkFor("usb0", 1)];
		const { container } = render(BondedLinksSection, {
			props: { links, modemEntries: [], linkTelemetry, streaming: false },
		});

		expect(
			container.querySelectorAll('[data-testid="bonded-link-card"]'),
		).toHaveLength(2);
		expect(
			container.querySelector('[data-testid="link-telemetry"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="link-telemetry-skeleton"]'),
		).toBeNull();
	});

	it("keeps the '--' placeholders while streaming, so a sender restart does not move the cards", () => {
		const { container } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: null,
				streaming: true,
			},
		});

		expect(
			within(cardFor(container, "eth0"))
				.getByTestId("link-rtt")
				.textContent?.trim(),
		).toBe(PLACEHOLDER);
	});

	it("shows telemetry rows whenever they exist, even before the stream flag arrives", () => {
		const { container } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: streamingActiveTelemetry(),
				streaming: false,
			},
		});

		expect(
			within(cardFor(container, "eth0"))
				.getByTestId("link-rtt")
				.textContent?.trim(),
		).toBe("25 ms");
	});
});

it("uses the Arabic dual for two links outside the bond", () => {
	setLocale("ar");
	try {
		const { getByTestId } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: null,
				unbondedCount: 2,
			},
		});
		expect(getByTestId("bonded-links-not-bonded").textContent).toContain(
			"2 رابطان غير مجمَّعين",
		);
	} finally {
		setLocale("en");
	}
});

describe("BondedLinksSection — binary presence (todo 48)", () => {
	// Todo 42 gave a non-carrying link a dimmed row plus an "Excluded" badge here.
	// The operator's verdict was that a half-disabled ghost row is worse than no
	// row: this panel is the BOND, so a link either carries traffic and appears,
	// or it does not and is absent. Nothing is hidden — the count below states
	// that such links exist, and their per-device row still owns the REASON.
	it("renders a row for every link it is given and no excluded marker anywhere", () => {
		const links = [linkFor("eth0", 0), linkFor("enx344b50000000", 1)];
		const { container } = render(BondedLinksSection, {
			props: { links, modemEntries: [], linkTelemetry: null },
		});

		expect(
			container.querySelectorAll('[data-testid="bonded-link-card"]'),
		).toHaveLength(2);
		expect(
			container.querySelector('[data-testid="bonded-link-excluded"]'),
		).toBeNull();
		expect(
			cardFor(container, "eth0").getAttribute("data-bond-excluded"),
		).toBeNull();
	});

	it("states how many links are NOT bonded so their absence is never silent", () => {
		const { container, getByTestId } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: null,
				unbondedCount: 3,
			},
		});

		const note = getByTestId("bonded-links-not-bonded");
		expect(note.getAttribute("data-not-bonded-count")).toBe("3");
		expect(note.textContent).toContain("3");
		expect(
			container.querySelectorAll('[data-testid="bonded-link-card"]'),
		).toHaveLength(1);
	});

	it("says it in the singular for exactly one", () => {
		const { getByTestId } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: null,
				unbondedCount: 1,
			},
		});

		expect(getByTestId("bonded-links-not-bonded").textContent).toContain(
			"1 link",
		);
	});

	it("says nothing when every known link is bonded", () => {
		const { queryByTestId } = render(BondedLinksSection, {
			props: {
				links: [linkFor("eth0", 0)],
				modemEntries: [],
				linkTelemetry: null,
				unbondedCount: 0,
			},
		});

		expect(queryByTestId("bonded-links-not-bonded")).toBeNull();
	});

	it("still explains an empty bond rather than reporting a bare 'no links'", () => {
		const { getByTestId } = render(BondedLinksSection, {
			props: {
				links: [],
				modemEntries: [],
				linkTelemetry: null,
				unbondedCount: 4,
			},
		});

		expect(getByTestId("bonded-links-not-bonded").textContent).toContain("4");
	});

	it("keeps stale dimming — the one visual state a carrying link still has", () => {
		const { container } = render(BondedLinksSection, {
			props: {
				links: [{ ...linkFor("eth0", 0), isStale: true }],
				modemEntries: [],
				linkTelemetry: null,
			},
		});

		expect(cardFor(container, "eth0").className).toContain("opacity-50");
	});
});

describe("BondedLinksSection — scanning label", () => {
	it("names a searching modem even while it reports signal", () => {
		const link = {
			...linkFor("usb0", 0),
			connectionState: "scanning" as const,
			isConnected: false,
			throughputKbps: 0,
		};
		const { container } = render(BondedLinksSection, {
			props: { links: [link], modemEntries: [], linkTelemetry: null },
		});
		const card = cardFor(container, "usb0");
		expect(card.textContent).toContain("Scanning");
		expect(card.textContent).toContain("72%");
		// On the kind line, not among the instruments, so the card keeps the
		// same shape as its neighbours instead of wrapping its readings.
		expect(
			within(card).getByTestId("link-badge-state").textContent?.trim(),
		).toBe("Scanning");
	});

	it("names a modem that is on the network while no data gets through", () => {
		const link = {
			...linkFor("usb0", 0),
			connectionState: "disconnected" as const,
			isConnected: false,
			noData: true as const,
			throughputKbps: 0,
		};
		const { container } = render(BondedLinksSection, {
			props: { links: [link], modemEntries: [], linkTelemetry: null },
		});
		expect(
			within(cardFor(container, "usb0"))
				.getByTestId("link-badge-state")
				.textContent?.trim(),
		).toBe("No data");
	});

	it("names no state for a connected modem", () => {
		const { container } = render(BondedLinksSection, {
			props: {
				links: [linkFor("usb0", 0)],
				modemEntries: [],
				linkTelemetry: null,
			},
		});
		const card = cardFor(container, "usb0");
		expect(within(card).queryByTestId("link-badge-state")).toBeNull();
		expect(card.textContent).not.toContain("Scanning");
	});
});

// A two-link run: Ethernet carries the stream; the modem is
// registered and kept in reserve, and the sender's score for it is 96 %.
describe("BondedLinksSection: share, headroom and standby", () => {
	const telemetry: LinkTelemetryMessage = {
		links: [
			{
				conn_id: "0",
				iface: "eth0",
				rtt_ms: 127,
				nak_count: 133,
				weight_percent: 4,
				bitrate_bps: 2_663_000,
				stale: false,
			},
			{
				conn_id: "1",
				iface: "usb0",
				rtt_ms: 162,
				nak_count: 478,
				weight_percent: 96,
				bitrate_bps: 26_000,
				stale: false,
			},
		],
		not_carrying_ifaces: ["usb0"],
	};

	function renderPair(standby: boolean) {
		const links = [
			linkFor("eth0", 0),
			{ ...linkFor("usb0", 1), ...(standby ? { isStandby: true } : {}) },
		];
		return render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: telemetry,
				streaming: true,
			},
		});
	}

	it("shows each link's measured share beside the sender's headroom score", () => {
		setLocale("en");
		const { container } = renderPair(true);
		const eth = within(cardFor(container, "eth0"));
		const modem = within(cardFor(container, "usb0"));
		expect(eth.getByTestId("link-share").textContent?.trim()).toBe("99%");
		expect(eth.getByTestId("link-weight").textContent?.trim()).toBe("4%");
		expect(modem.getByTestId("link-share").textContent?.trim()).toBe("1%");
		expect(modem.getByTestId("link-weight").textContent?.trim()).toBe("96%");
		expect(container.textContent).toContain("Headroom");
		expect(container.textContent).not.toContain("Weight");
		expect(
			container.querySelector('[data-testid="bonded-links-readings-info"]'),
		).not.toBeNull();
	});

	it("says Standby instead of a rate and of 'No stream data' for a link kept in reserve", () => {
		setLocale("en");
		const { container } = renderPair(true);
		const modem = cardFor(container, "usb0");
		expect(within(modem).getByTestId("link-standby").textContent?.trim()).toBe(
			"Standby",
		);
		expect(
			modem.querySelector('[data-testid="link-carrying-nothing"]'),
		).toBeNull();
		expect(
			cardFor(container, "eth0").querySelector('[data-testid="link-standby"]'),
		).toBeNull();
	});

	it("keeps the interface's own rate beside Standby and the stream's rate", () => {
		setLocale("en");
		const links = [
			{ ...linkFor("eth0", 0), rateTxKbps: 2790, streamKbps: 2663 },
			{
				...linkFor("usb0", 1),
				rateTxKbps: 230,
				isStandby: true,
				streamKbps: 26,
			},
		];
		const { container } = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: telemetry,
				streaming: true,
			},
		});
		const text = (card: HTMLElement, id: string) =>
			(card.querySelector(`[data-testid="${id}"]`)?.textContent ?? "")
				.replace(/\s+/g, " ")
				.trim();
		const eth = cardFor(container, "eth0");
		expect(text(eth, "link-all-traffic")).toBe("All traffic 2.8 Mbps");
		expect(text(eth, "link-stream")).toBe("Stream 2.7 Mbps");
		const modem = cardFor(container, "usb0");
		expect(text(modem, "link-all-traffic")).toBe("All traffic 230 kbps");
		expect(text(modem, "link-standby")).toBe("Standby");
		expect(modem.querySelector('[data-testid="link-stream"]')).toBeNull();
	});

	it("shows the interface's rate alone without a stream", () => {
		setLocale("en");
		const { container } = render(BondedLinksSection, {
			props: {
				links: [{ ...linkFor("usb0", 0), rateTxKbps: 3100 }],
				modemEntries: [],
				linkTelemetry: null,
			},
		});
		const card = cardFor(container, "usb0");
		expect(
			card.querySelector('[data-testid="link-all-traffic"]')?.textContent,
		).toContain("3.1 Mbps");
		expect(card.querySelector('[data-testid="link-stream"]')).toBeNull();
		expect(card.querySelector('[data-testid="link-standby"]')).toBeNull();
	});

	it("shows no number, not the stream-gated value, without a measured interface rate", () => {
		setLocale("en");
		const { container } = render(BondedLinksSection, {
			props: {
				links: [
					{ ...linkFor("usb0", 0), rateTxKbps: null, throughputKbps: 1800 },
				],
				modemEntries: [],
				linkTelemetry: null,
			},
		});
		const card = cardFor(container, "usb0");
		const allTraffic = card
			.querySelector('[data-testid="link-all-traffic"]')
			?.textContent?.replace(/\s+/g, " ")
			.trim();
		expect(allTraffic).toBe("All traffic —");
		expect(
			container.querySelector('[data-testid="total-bandwidth-up"]')
				?.textContent,
		).not.toMatch(/\d/);
	});

	it("joins a CLAT translator's row to its modem's card, a native row first", () => {
		setLocale("en");
		const clat = {
			...telemetry.links[1],
			iface: "clat0",
			device_iface: "usb0",
			weight_percent: 70,
		} as LinkTelemetryMessage["links"][number];
		const links = [linkFor("eth0", 0), linkFor("usb0", 1)];
		const translatorOnly = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: { links: [telemetry.links[0], clat] },
				streaming: true,
			},
		});
		expect(
			within(cardFor(translatorOnly.container, "usb0"))
				.getByTestId("link-weight")
				.textContent?.trim(),
		).toBe("70%");
		translatorOnly.unmount();
		const both = render(BondedLinksSection, {
			props: {
				links,
				modemEntries: [],
				linkTelemetry: {
					links: [telemetry.links[0], clat, telemetry.links[1]],
				},
				streaming: true,
			},
		});
		expect(
			within(cardFor(both.container, "usb0"))
				.getByTestId("link-weight")
				.textContent?.trim(),
		).toBe("96%");
	});

	it("keeps 'No stream data' for a link that is not on standby", () => {
		setLocale("en");
		const { container } = renderPair(false);
		const modem = cardFor(container, "usb0");
		expect(modem.querySelector('[data-testid="link-standby"]')).toBeNull();
		expect(
			modem.querySelector('[data-testid="link-carrying-nothing"]'),
		).not.toBeNull();
	});
});
