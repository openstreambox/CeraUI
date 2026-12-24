import {
	type LinkTelemetryEntry,
	type LostLinkEntry,
	type Modem,
	modemSchema,
} from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import type { LinkNames } from "$lib/helpers/link-names";
import { projectIngestLinks } from "./ingest-link-view";
import { createLostLinkProjection } from "./lost-links";

const LOST: LostLinkEntry = { link_id: "lnk_modem", iface: "wwan0" };

/** The names a page has now, by interface. */
function names(current: Record<string, string>): LinkNames {
	return {
		label: (iface) => current[iface] ?? iface,
		inventoryKind: (iface) => (current[iface] ? "cellular" : undefined),
		wifiRadioLabel: () => undefined,
		correlation: () => undefined,
	};
}

function sending(iface: string, link_id: string, linkNames: LinkNames) {
	const link: LinkTelemetryEntry = {
		conn_id: "0",
		link_id,
		iface,
		rtt_ms: 40,
		nak_count: 0,
		weight_percent: 100,
		stale: false,
	};
	return projectIngestLinks([link], [], linkNames);
}

function modem(overrides: Partial<Modem>): Modem {
	return modemSchema.parse({
		ifname: "wwan0",
		name: "RM520N",
		network_type: { supported: [], active: null },
		status: {
			connection: "searching",
			network_type: "5G",
			signal: 0,
			roaming: false,
		},
		...overrides,
	});
}

describe("the state of a modem the running stream lost", () => {
	const state = (
		overrides: Partial<Modem> | undefined,
		lost: Partial<LostLinkEntry> = {},
	) =>
		createLostLinkProjection()(
			[{ ...LOST, ...lost }],
			[],
			undefined,
			overrides && { "0": modem(overrides) },
		)[0]?.state;
	const status = (connection: NonNullable<Modem["status"]>["connection"]) => ({
		status: { connection, network_type: "5G", signal: 0, roaming: false },
	});
	const silent = (availability_reason: string) => ({
		status: undefined,
		availability_reason,
	});

	it.each([
		["looks for a network", {}, "Searching"],
		["has no SIM", { no_sim: true }, "No SIM"],
		["stopped answering", silent("modem_not_responding"), "Not responding"],
		["restarts", silent("modem_restarting"), "Restarting"],
	] as const)("is the one of its Network row: %s", (_case, row, word) => {
		expect(state(row)).toBe(word);
	});

	it("never reads as a working connection", () => {
		expect(state(status("connected"))).toBe("No data");
		expect(
			state({
				...silent("router_managed"),
				device_class: "router-ethernet",
			}),
		).toBe("No data");
	});

	it("says unplugged only for a device that is not there and not restarting", () => {
		expect(state(undefined, { gone: true })).toBe("Unplugged");
		expect(state({}, { gone: true })).toBe("Unplugged");
		expect(state(silent("modem_restarting"), { gone: true })).toBe(
			"Restarting",
		);
	});

	it("is plain disconnected while the modem list does not have it", () => {
		expect(state(undefined)).toBe("Disconnected");
	});
});

describe("the name of a modem the running stream lost", () => {
	it("is the one its row had, whatever the port holds now", () => {
		const project = createLostLinkProjection();
		const before = names({ wwan0: "RM520N" });
		project([], sending("wwan0", "lnk_modem", before), before, undefined);
		const after = names({ wwan0: "FM350-GL" });
		expect(project([LOST], [], after, undefined)[0]?.label).toBe("RM520N");
	});

	it("comes from the device, then from the backend, on a page that never saw its row", () => {
		const named = { ...LOST, name: "RM520N" };
		const twin = names({ wwan0: "RM520N · 2" });
		const label = (lost: LostLinkEntry, current?: LinkNames) =>
			createLostLinkProjection()([lost], [], current, undefined)[0]?.label;
		expect(label(named, twin)).toBe("RM520N · 2");
		expect(label({ ...named, gone: true }, twin)).toBe("RM520N");
		expect(label(named)).toBe("RM520N");
		expect(label(LOST)).toBe("Modem 1");
	});

	it("does not keep a row that nothing had identified yet", () => {
		const project = createLostLinkProjection();
		const none = names({});
		const rows = sending("wwan0", "lnk_modem", none);
		expect(rows[0]?.label).toBe("Link · wwan0");
		project([], rows, none, undefined);
		expect(
			project([{ ...LOST, name: "RM520N" }], [], none, undefined)[0]?.label,
		).toBe("RM520N");
	});
});
