// @vitest-environment jsdom
/**
 * A modem that drops out of a running stream, closed loop: the device's frames go
 * through the real serializer and subscription handler into LiveView and its real
 * cockpit.
 */
import { modemSchema } from "@ceraui/rpc/schemas";
import { render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { installJsdomShims } from "../tests/fixtures/real-cockpit-harness";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	rpc: { streaming: { start: vi.fn(), stop: vi.fn(), setConfig: vi.fn() } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getIsConnected: () => true,
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/AudioDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);

import { resetState } from "$lib/rpc/subscriptions.svelte";
import { ingest } from "../tests/harness/device-loop";
import LiveView from "./LiveView.svelte";

beforeAll(() => {
	installJsdomShims();
});
beforeEach(() => {
	resetState();
});
afterEach(() => {
	resetState();
});

const deliver = (type: string, payload: unknown) => {
	ingest(type, payload);
	flushSync();
};
const link = (link_id: string, iface: string) => ({
	conn_id: link_id,
	link_id,
	iface,
	rtt_ms: 40,
	nak_count: 0,
	weight_percent: 100,
	bitrate_bps: 1_000_000,
	stale: false,
});
const modem = (connection: "connected" | "searching") =>
	modemSchema.parse({
		ifname: "wwan0",
		name: "RM520N",
		network_type: { supported: [], active: null },
		status: { connection, network_type: "5G", signal: 60, roaming: false },
	});

it("keeps the modem's row with the state the device reports for it, until the link is back", () => {
	const wired = link("lnk_wired", "eth0");
	const both = { links: [wired, link("lnk_modem", "wwan0")] };
	deliver("config", { pipeline: "hdmi", max_br: 6000 });
	deliver("status", {
		is_streaming: true,
		modems: { "0": modem("connected") },
		linkTelemetry: both,
	});
	const { container } = render(LiveView);
	flushSync();
	const lost = () =>
		[...container.querySelectorAll('[data-testid="ingest-lost-row"]')].map(
			(row) => row.textContent?.replace(/\s+/g, " ").trim(),
		);
	expect(lost()).toEqual([]);

	deliver("status", {
		modems: { "0": modem("searching") },
		linkTelemetry: {
			links: [wired],
			lost_links: [{ link_id: "lnk_modem", iface: "wwan0" }],
		},
	});
	expect(lost()).toEqual(["RM520N Searching"]);

	// The modem changes its state while the link stays away.
	deliver("status", {
		modems: { "0": { ...modem("searching"), no_sim: true } },
	});
	expect(lost()).toEqual(["RM520N No SIM"]);

	deliver("status", {
		modems: { "0": modem("connected") },
		linkTelemetry: both,
	});
	expect(lost()).toEqual([]);
});
