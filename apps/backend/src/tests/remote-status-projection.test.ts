import { afterEach, expect, spyOn, test } from "bun:test";
import {
	projectRemoteLegacyFrame,
	projectRemoteStatus,
} from "../modules/remote/remote-status.ts";
import { StatusSchema } from "../modules/remote-control/protocol.ts";
import {
	relayStatusToGateway,
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import { expectNoSourceStrings } from "./helpers/remote-outbound-assert.ts";
import {
	OTHER_PASSWORD,
	remoteStatusCases,
} from "./helpers/remote-status-cases.ts";

afterEach(() => {
	resetStatusRelay();
});

for (const row of remoteStatusCases) {
	test(`projection withholds unknown fields and preserves local state: ${row.name}`, () => {
		const local = {
			first: "status-first",
			wifi: row.local,
			modems: { lte: { config: { password: OTHER_PASSWORD } } },
			last: undefined,
		};

		const original = structuredClone(local);

		const remote = projectRemoteStatus(local);

		expectNoSourceStrings(remote, local);
		expect(remote).not.toHaveProperty("first");
		expect(JSON.stringify(remote)).not.toContain(OTHER_PASSWORD);
		expect(local).toStrictEqual(original);
	});

	test(`v2 serialized frame withholds identity and credentials: ${row.name}`, () => {
		const frames: unknown[] = [];
		const cid = "00000000-0000-4000-8000-000000000001";
		const uuid = spyOn(crypto, "randomUUID").mockReturnValue(cid);
		const local = {
			first: "status-first",
			wifi: row.local,
			modems: { lte: { config: { password: OTHER_PASSWORD } } },
			last: undefined,
		};
		const original = structuredClone(local);
		setControlChannel({
			isConnected: () => true,
			sendFrame: (frame) => frames.push(frame),
		});
		try {
			relayStatusToGateway("status", local, 7);
		} finally {
			uuid.mockRestore();
		}

		expect(frames).toHaveLength(1);
		expectNoSourceStrings(frames, local);
		expect(StatusSchema.safeParse(frames[0]).success).toBe(true);
		expect(local).toStrictEqual(original);
	});
}

test("an undefined status payload stays undefined", () => {
	expect(projectRemoteStatus(undefined)).toBeUndefined();
});

test("usb_devices is absent from both serialized remote frames", () => {
	const local = {
		usb_devices: {
			status: "ok",
			board: "rock-5b-plus",
			nodes: [{ controller: "fc000000.usb", product: "Modem", portPath: "1" }],
		},
		usb_helper: {
			typec: {
				powerRole: "source",
				dataRole: "host",
				partner: true,
				vbus: "on",
			},
			reprobe: { outcome: "recovered", rearm: 2 },
			holds: [
				{ key: "fc000000.usb:usb2:1", stored: "20", outcome: "verified" },
			],
		},
		is_streaming: true,
	};
	const frames: unknown[] = [];
	setControlChannel({
		isConnected: () => true,
		sendFrame: (frame) => frames.push(frame),
	});
	relayStatusToGateway("status", local, 4);
	const relayed = JSON.stringify(frames[0]);
	expect(relayed).not.toContain("usb_devices");
	expect(relayed).not.toContain("usb_helper");
	expect(relayed).not.toContain("fc000000");
	expect(relayed).toContain("is_streaming");

	const socket = JSON.stringify(projectRemoteLegacyFrame({ status: local }));
	expect(socket).not.toContain("usb_devices");
	expect(socket).not.toContain("usb_helper");
	expect(socket).not.toContain("fc000000");
	expect(socket).toContain("is_streaming");
});

test("the local display and summary classes never reach remote status, with or without Wi-Fi", () => {
	const link = { conn_id: "0", link_id: "lnk_a", iface: "wlan0", rtt_ms: 1 };
	const linkTelemetry = {
		links: [
			{ ...link, verified_kind: "wifi" },
			{ ...link, conn_id: "1", summary_kind: "ethernet" },
			{ ...link, conn_id: "2", verified_kind: null },
		],
		lastReadMs: 5,
	};
	for (const local of [
		{ linkTelemetry },
		{ linkTelemetry, wifi: remoteStatusCases[0]?.local },
	]) {
		const original = structuredClone(local);
		const remote = projectRemoteStatus(local) as Record<string, unknown>;
		const projected = remote.linkTelemetry as {
			links: Record<string, unknown>[];
			lastReadMs: unknown;
		};
		expect(projected.lastReadMs).toBe(5);
		expect(projected.links).toHaveLength(3);
		for (const row of projected.links) {
			expect(row).not.toHaveProperty("verified_kind");
			expect(row).not.toHaveProperty("summary_kind");
			expect(row.rtt_ms).toBe(1);
		}
		expect(JSON.stringify(remote)).not.toContain("verified_kind");
		expect(JSON.stringify(remote)).not.toContain("summary_kind");
		expect(local).toStrictEqual(original);
	}
});

test("Live Wi-Fi join evidence leaves remote telemetry byte-identical", () => {
	const link = { conn_id: "0", link_id: "lnk_a", iface: "wlan0", rtt_ms: 1 };
	const legacy = { links: [link, { ...link, conn_id: "1" }], lastReadMs: 5 };
	const local = {
		linkTelemetry: {
			...legacy,
			wifi_proof_required: true,
			links: [{ ...link, wifi_incarnation: "radio-a" }, legacy.links[1]],
		},
	};
	const original = structuredClone(local);
	const remote = JSON.stringify(projectRemoteStatus(local));
	expect(remote).toBe(
		JSON.stringify(projectRemoteStatus({ linkTelemetry: legacy })),
	);
	expect(remote).not.toContain("wifi_proof_required");
	expect(remote).not.toContain("wifi_incarnation");
	expect(local).toStrictEqual(original);
});
