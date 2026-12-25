import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { portLabelFromIdPath } from "@ceraui/rpc/schemas";
import type { SenderStats } from "@ceraui/srtla-send/control";
import type {
	Telemetry,
	TelemetryUpdate,
	watchTelemetry as WatchTelemetryFn,
} from "@ceraui/srtla-send/telemetry";
import { defaultModemRestartDeps } from "../modules/modems/modem-restart.ts";
import type { BondEntry } from "../modules/streaming/bind-map.ts";
import {
	clearBindMapReport,
	getNormalizedBindMapReport,
	noteWriterBindMapReport,
	resetBindMapReportListeners,
} from "../modules/streaming/bind-map-disposition.ts";
import { BIND_MAP_NOTIFICATION } from "../modules/streaming/bind-map-notification.ts";
import { defaultBindMapSpawnDeps } from "../modules/streaming/bind-map-spawn.ts";
import { buildBondMapping } from "../modules/streaming/link-mapping-report.ts";
import { setLinkIdentityDetailResolverForTest } from "../modules/streaming/link-registry.ts";
import {
	buildLinkTelemetry,
	ingestTelemetryForTest,
	registerSrtlaBond,
	setIfaceResolverForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import { noteSenderLinkReport } from "../modules/streaming/sender-link-report.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

// The pinned @ceraui/srtla-send build predates todo 8's additive telemetry
// fields and its Zod reader STRIPS unknown keys, so the production reader is
// defensive about them. Fixtures widen the type the same way to model both a
// today's-binding sender (no echo) and a republished one (full echo).
type SenderConnection = Telemetry["connections"][number] & {
	iface?: string;
	link_id?: string;
};
type SenderSnapshot = Omit<Telemetry, "connections"> & {
	connections: Array<SenderConnection>;
	bind_map_status?: unknown;
	disposition?: unknown;
};

function snapshot(
	connections: Array<Partial<SenderConnection>>,
	extra: Partial<Omit<SenderSnapshot, "connections">> = {},
): Telemetry {
	const snap: SenderSnapshot = {
		last_updated_ms: Date.now(),
		connections: connections.map((c, i) => ({
			conn_id: String(i),
			rtt_ms: 0,
			nak_count: 0,
			weight_percent: 100,
			window: 1000,
			in_flight: 0,
			bitrate_bps: 0,
			...c,
		})),
		...extra,
	};
	return snap as Telemetry;
}

function captureWatch() {
	const calls: Array<{ cb: (u: TelemetryUpdate) => void }> = [];
	const watch: typeof WatchTelemetryFn = (_path, cb) => {
		calls.push({ cb });
		return { stop: () => {} };
	};
	return { watch, calls };
}

// The bench twin pair, verbatim in the properties that matter: ONE factory MAC
// (so systemd names one `enx…` and the other falls back to `eth1`), one factory
// LAN subnet (so both lease the host 192.168.8.100), and NO usable USB serial.
const TWIN_A: BondEntry = {
	ip: "192.168.8.100",
	iface: "enx0c5b8f279a64",
	linkId: "lnk_aaaaaaaaaaaaaaaa",
	idPath: "platform-fc880000.usb-usb-0:1.3.1:1.0",
};
const TWIN_B: BondEntry = {
	ip: "192.168.8.100",
	iface: "eth1",
	linkId: "lnk_bbbbbbbbbbbbbbbb",
	idPath: "platform-fc880000.usb-usb-0:1.3.2:1.0",
};

function startWithBond(entries: readonly BondEntry[]): void {
	registerSrtlaBond(entries);
	noteWriterBindMapReport("bind-map-passed", entries);
	startLinkTelemetry(
		"/tmp/unused-stats.json",
		entries.map((e) => e.ip),
		{
			watch: captureWatch().watch,
		},
	);
}

beforeEach(() => {
	// The twins report no serial; a resolver that invented one would be the
	// exact fabrication todo 10's board evidence rules out.
	setLinkIdentityDetailResolverForTest(() => ({}));
	setIfaceResolverForTest(() => undefined);
});

afterEach(() => {
	stopLinkTelemetry();
	clearBindMapReport();
	resetBindMapReportListeners();
	setLinkIdentityDetailResolverForTest(null);
	setIfaceResolverForTest(null);
});

describe("port label", () => {
	test("names the physical USB port, in the kernel's own notation", () => {
		expect(portLabelFromIdPath(TWIN_A.idPath)).toBe("USB 0-1.3.1");
		expect(portLabelFromIdPath(TWIN_B.idPath)).toBe("USB 0-1.3.2");
	});

	test("a path with no USB ancestry yields NO label rather than a raw path", () => {
		expect(portLabelFromIdPath("pci-0000:01:00.0")).toBeUndefined();
		expect(portLabelFromIdPath(undefined)).toBeUndefined();
		expect(portLabelFromIdPath("   ")).toBeUndefined();
	});
});

describe("twin rows carry their own identity", () => {
	test("two same-IP links resolve to DIFFERENT interfaces and ports", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(
			snapshot([{ rtt_ms: 41 }, { conn_id: "1", rtt_ms: 87 }]),
		);

		const links = buildLinkTelemetry()?.links ?? [];
		expect(links).toHaveLength(2);
		expect(links[0]).toMatchObject({
			link_id: TWIN_A.linkId,
			iface: "enx0c5b8f279a64",
			port_label: "USB 0-1.3.1",
			rtt_ms: 41,
		});
		expect(links[1]).toMatchObject({
			link_id: TWIN_B.linkId,
			iface: "eth1",
			port_label: "USB 0-1.3.2",
			rtt_ms: 87,
		});
	});

	test("no serial is invented for a device that reports none", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(snapshot([{}, { conn_id: "1" }]));

		for (const link of buildLinkTelemetry()?.links ?? []) {
			expect(link.serial).toBeUndefined();
		}
	});

	test("a device that DOES report a serial carries it", () => {
		setLinkIdentityDetailResolverForTest((iface) =>
			iface === "usb0" ? { serial: "2b16081" } : {},
		);
		const stick: BondEntry = {
			ip: "192.168.1.20",
			iface: "usb0",
			linkId: "lnk_cccccccccccccccc",
			idPath: "platform-fc880000.usb-usb-0:1.4.1:1.0",
		};
		startWithBond([stick]);
		ingestTelemetryForTest(snapshot([{}]));

		expect(buildLinkTelemetry()?.links[0]?.serial).toBe("2b16081");
	});
});

describe("row identity survives a reload that swaps file order", () => {
	// THE defect this whole plan exists to end: `conn_id` is a POSITION in
	// BIND_IPS_FILE, so a SIGHUP that republishes the bond in the other order
	// hands the same modem a different one. A row keyed on the position follows
	// the position; a row keyed on `link_id` follows the modem.
	test("each twin's stats stay attached to the twin that produced them", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(
			snapshot([
				{ rtt_ms: 41, nak_count: 3 },
				{ conn_id: "1", rtt_ms: 87, nak_count: 11 },
			]),
		);

		const before = new Map(
			(buildLinkTelemetry()?.links ?? []).map((l) => [l.link_id, l]),
		);
		expect(before.get(TWIN_A.linkId)).toMatchObject({
			iface: "enx0c5b8f279a64",
			rtt_ms: 41,
			nak_count: 3,
		});

		// The reload: same two links, opposite file order. Line 0 is now TWIN_B,
		// so the sender's conn_id 0 carries B's numbers.
		registerSrtlaBond([TWIN_B, TWIN_A]);
		noteWriterBindMapReport("bind-map-passed", [TWIN_B, TWIN_A]);
		ingestTelemetryForTest(
			snapshot([
				{ rtt_ms: 92, nak_count: 12 },
				{ conn_id: "1", rtt_ms: 38, nak_count: 4 },
			]),
		);

		const after = new Map(
			(buildLinkTelemetry()?.links ?? []).map((l) => [l.link_id, l]),
		);
		// A is still A: its own interface, its own port, and the numbers from the
		// slot it actually occupies after the swap — never B's.
		expect(after.get(TWIN_A.linkId)).toMatchObject({
			iface: "enx0c5b8f279a64",
			port_label: "USB 0-1.3.1",
			rtt_ms: 38,
			nak_count: 4,
		});
		expect(after.get(TWIN_B.linkId)).toMatchObject({
			iface: "eth1",
			port_label: "USB 0-1.3.2",
			rtt_ms: 92,
			nak_count: 12,
		});
	});

	test("a sender that ECHOES link_id is authoritative over file order", () => {
		startWithBond([TWIN_A, TWIN_B]);
		// Deliberately contradictory: position 0 claims to be TWIN_B. A republished
		// binding's echo must win, because it names the row the sender really bound.
		ingestTelemetryForTest(
			snapshot([
				{ link_id: TWIN_B.linkId, rtt_ms: 92 },
				{ conn_id: "1", link_id: TWIN_A.linkId, rtt_ms: 38 },
			]),
		);

		const links = buildLinkTelemetry()?.links ?? [];
		expect(links[0]).toMatchObject({
			link_id: TWIN_B.linkId,
			iface: "eth1",
			rtt_ms: 92,
		});
		expect(links[1]).toMatchObject({
			link_id: TWIN_A.linkId,
			iface: "enx0c5b8f279a64",
			rtt_ms: 38,
		});
	});
});

describe("a link that just left the bond", () => {
	// The bond is republished before the sender reports its next snapshot, so
	// for up to a second the last one still lists the link that went away.
	test("does not take the identity of the link that moved up to its line", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(
			snapshot([
				{ link_id: TWIN_A.linkId, iface: TWIN_A.iface, rtt_ms: 41 },
				{ link_id: TWIN_B.linkId, iface: TWIN_B.iface, rtt_ms: 87 },
			]),
		);

		registerSrtlaBond([TWIN_B]);
		noteWriterBindMapReport("bind-map-passed", [TWIN_B]);

		const links = buildLinkTelemetry()?.links ?? [];
		// Two rows with one id would stop the page: it keys its list by link_id.
		expect(links.map((l) => [l.link_id, l.iface, l.rtt_ms])).toEqual([
			[TWIN_A.linkId, TWIN_A.iface, 41],
			[TWIN_B.linkId, TWIN_B.iface, 87],
		]);
	});

	test("a link that left the bond is not another live link for a modem restart", () => {
		startWithBond([TWIN_A, TWIN_B]);
		const live = { weight_percent: 50, bitrate_bps: 900_000 };
		ingestTelemetryForTest(
			snapshot([
				{ link_id: TWIN_A.linkId, iface: TWIN_A.iface, ...live },
				{ link_id: TWIN_B.linkId, iface: TWIN_B.iface, ...live },
			]),
		);
		noteSenderLinkReport({
			links: [TWIN_A, TWIN_B].map(({ linkId, iface, ip }) => ({
				link_id: linkId,
				iface,
				ip,
				connected: true,
			})),
		} as unknown as SenderStats);
		const otherLive = () =>
			defaultModemRestartDeps.otherLinkLive(TWIN_B.iface, [TWIN_A.iface]);
		expect(otherLive()).toBe(true);

		registerSrtlaBond([TWIN_B]);
		noteWriterBindMapReport("bind-map-passed", [TWIN_B]);
		expect(otherLive()).toBe(false);
	});

	test("a link with a new address is no other live link until the sender reports that address", () => {
		const wifi: BondEntry = {
			ip: "192.0.2.2",
			iface: "wlan0",
			linkId: "lnk_cccccccccccccccc",
		};
		const modem: BondEntry = {
			ip: "198.51.100.2",
			iface: "wwan0",
			linkId: "lnk_dddddddddddddddd",
		};
		const report = (wifiIp: string, wifiBps: number) => {
			const rows = [
				{ ...wifi, ip: wifiIp, bitrate_bps: wifiBps },
				{ ...modem, bitrate_bps: 900_000 },
			].map(({ linkId, ...row }) => ({
				...row,
				link_id: linkId,
				weight_percent: 50,
			}));
			ingestTelemetryForTest(snapshot(rows));
			noteSenderLinkReport({
				links: rows.map((row) => ({ ...row, connected: true })),
			} as unknown as SenderStats);
		};
		const otherLive = () =>
			defaultModemRestartDeps.otherLinkLive(modem.iface, []);

		startWithBond([wifi, modem]);
		report(wifi.ip, 900_000);
		expect(otherLive()).toBe(true);

		const moved = { ...wifi, ip: "203.0.113.8" };
		registerSrtlaBond([moved, modem]);
		noteWriterBindMapReport("bind-map-passed", [moved, modem]);
		expect(otherLive()).toBe(false);
		// A report from before the sender took the new list changes nothing.
		report(wifi.ip, 900_000);
		expect(otherLive()).toBe(false);

		// Losing the control socket leaves the stats file, which names no address.
		noteSenderLinkReport(null);
		expect(otherLive()).toBe(false);

		report(moved.ip, 0);
		expect(otherLive()).toBe(false);
		report(moved.ip, 900_000);
		expect(otherLive()).toBe(true);
	});

	test("without a bind map no row is another live link for a modem restart", () => {
		const eth: BondEntry = {
			ip: "192.0.2.1",
			iface: "eth0",
			linkId: "lnk_eeeeeeeeeeeeeeee",
		};
		const wifi: BondEntry = {
			ip: "192.0.2.2",
			iface: "wlan0",
			linkId: "lnk_cccccccccccccccc",
		};
		const modem: BondEntry = {
			ip: "198.51.100.2",
			iface: "wwan0",
			linkId: "lnk_dddddddddddddddd",
		};
		const bond = [eth, wifi, modem];
		setIfaceResolverForTest(
			(ip) => bond.find((entry) => entry.ip === ip)?.iface,
		);
		registerSrtlaBond(bond);
		noteWriterBindMapReport("capability-unsupported", bond);
		startLinkTelemetry(
			"/tmp/unused-stats.json",
			bond.map((entry) => entry.ip),
			{ watch: captureWatch().watch },
		);

		// The cable is pulled and the sender numbers its rows from 0 again: the
		// modem's traffic now stands under Wi-Fi's old number.
		registerSrtlaBond([wifi, modem]);
		noteWriterBindMapReport("capability-unsupported", [wifi, modem]);
		ingestTelemetryForTest(
			snapshot([
				{ conn_id: "0", weight_percent: 0, bitrate_bps: 0 },
				{ conn_id: "1", weight_percent: 100, bitrate_bps: 900_000 },
			]),
		);
		expect(buildLinkTelemetry()?.links[1]).toMatchObject({
			iface: wifi.iface,
			bitrate_bps: 900_000,
		});
		expect(defaultModemRestartDeps.otherLinkLive(modem.iface, [])).toBe(false);
	});

	test("does not take the identity of the link that came back on its interface", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(
			snapshot([
				{ link_id: TWIN_A.linkId, iface: TWIN_A.iface, rtt_ms: 41 },
				{ link_id: TWIN_B.linkId, iface: TWIN_B.iface, rtt_ms: 87 },
			]),
		);

		const moved = { ...TWIN_B, iface: TWIN_A.iface };
		registerSrtlaBond([moved]);
		noteWriterBindMapReport("bind-map-passed", [moved]);

		const links = buildLinkTelemetry()?.links ?? [];
		expect(links.map((l) => [l.link_id, l.rtt_ms])).toEqual([
			[TWIN_A.linkId, 41],
			[TWIN_B.linkId, 87],
		]);
	});
});

describe("the legacy rung is untouched", () => {
	test("with no mapping in force a conn_id still resolves through the IP list", () => {
		setIfaceResolverForTest((ip) => (ip === "10.0.0.5" ? "wlan0" : undefined));
		startLinkTelemetry("/tmp/unused-stats.json", ["10.0.0.5"], {
			watch: captureWatch().watch,
		});
		ingestTelemetryForTest(snapshot([{ rtt_ms: 7 }]));

		const link = buildLinkTelemetry()?.links[0];
		expect(link).toMatchObject({ iface: "wlan0", rtt_ms: 7 });
		expect(link?.link_id).toBeUndefined();
		expect(link?.port_label).toBeUndefined();
	});

	test("a DEGRADED mapping never indexes by line — the sender collapsed the twins", () => {
		registerSrtlaBond([TWIN_A, TWIN_B]);
		noteWriterBindMapReport("capability-unsupported", [TWIN_A, TWIN_B]);
		setIfaceResolverForTest((ip) =>
			ip === "192.168.8.100" ? "enx0c5b8f279a64" : undefined,
		);
		startLinkTelemetry("/tmp/unused-stats.json", ["192.168.8.100"], {
			watch: captureWatch().watch,
		});
		ingestTelemetryForTest(snapshot([{ rtt_ms: 41 }]));

		const link = buildLinkTelemetry()?.links[0];
		expect(link?.link_id).toBeUndefined();
		expect(link?.iface).toBe("enx0c5b8f279a64");
	});
});

describe("the normalized disposition reaches the wire", () => {
	test("a degraded startup names the collision group and its reason", () => {
		registerSrtlaBond([TWIN_A, TWIN_B]);
		noteWriterBindMapReport("capability-unsupported", [TWIN_A, TWIN_B]);

		expect(buildBondMapping()).toEqual({
			state: "degraded",
			reason: "unsupported",
			disposition: "startup_collision_excluded",
			collisions: [
				{
					ip: "192.168.8.100",
					effective_index: 0,
					excluded_indices: [1],
				},
			],
			source: "writer",
		});
	});

	test("a mapped bond is silent, and no bond at all is null", () => {
		registerSrtlaBond([TWIN_A, TWIN_B]);
		noteWriterBindMapReport("bind-map-passed", [TWIN_A, TWIN_B]);
		expect(buildBondMapping()).toMatchObject({
			state: "active",
			disposition: "mapped",
		});

		clearBindMapReport();
		expect(buildBondMapping()).toBeNull();
	});

	test("the sender's own verdict REPLACES the writer's synthesized one", () => {
		startWithBond([TWIN_A, TWIN_B]);
		expect(getNormalizedBindMapReport()?.source).toBe("writer");

		ingestTelemetryForTest(
			snapshot([{}, { conn_id: "1" }], {
				bind_map_status: { state: "degraded", reason: "hash_mismatch" },
				disposition: { state: "retained_last_valid" },
			}),
		);

		expect(buildBondMapping()).toEqual({
			state: "degraded",
			reason: "hash_mismatch",
			disposition: "retained_last_valid",
			source: "sender",
		});
	});

	test("a sender that reports NOTHING leaves the writer's verdict standing", () => {
		startWithBond([TWIN_A, TWIN_B]);
		noteWriterBindMapReport("mapping-write-failed", [TWIN_A, TWIN_B]);

		ingestTelemetryForTest(snapshot([{}, { conn_id: "1" }]));

		expect(buildBondMapping()).toMatchObject({
			reason: "missing_file",
			source: "writer",
		});
	});

	test("a garbage disposition is not adopted as a verdict", () => {
		startWithBond([TWIN_A, TWIN_B]);
		ingestTelemetryForTest(
			snapshot([{}, { conn_id: "1" }], {
				bind_map_status: { state: "not-a-state" },
				disposition: { state: 7 },
			}),
		);

		expect(buildBondMapping()?.source).toBe("writer");
	});
});

describe("the link mapping notice during sender startup", () => {
	const unmapped = {
		bind_map_status: { state: "absent" },
		disposition: { state: "legacy_unique_only" },
	};
	const mapped = {
		bind_map_status: { state: "active" },
		disposition: { state: "mapped" },
	};

	beforeEach(() => {
		jest.useFakeTimers();
		notificationRemove(BIND_MAP_NOTIFICATION);
	});

	afterEach(() => {
		jest.useRealTimers();
		notificationRemove(BIND_MAP_NOTIFICATION);
	});

	test.each([0, 4_000, 6_000])(
		"a first unmapped report at %d ms that recovers never raises the warning",
		(delay) => {
			startWithBond([TWIN_A]);
			jest.advanceTimersByTime(delay);
			ingestTelemetryForTest(snapshot([{}], unmapped));
			expect(buildBondMapping()?.disposition).toBe("legacy_unique_only");
			expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
			jest.advanceTimersByTime(1_030);
			expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();

			ingestTelemetryForTest(snapshot([{}], mapped));
			jest.advanceTimersByTime(5_000);
			expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();

			// A later loss is an established sender's report and is shown immediately.
			ingestTelemetryForTest(snapshot([{}], unmapped));
			expect(notificationExists(BIND_MAP_NOTIFICATION)?.type).toBe("warning");
		},
	);

	test("a repeated poll of the first snapshot cannot confirm an unavailable mapping", () => {
		noteWriterBindMapReport("bind-map-passed", [TWIN_A]);
		const { watch, calls } = captureWatch();
		startLinkTelemetry("unused", [], { watch });
		const tick = calls[0]?.cb;
		if (!tick) throw new Error("no stats watcher");

		const first = snapshot([{}], unmapped);
		tick({ data: first, stale: false });
		expect(buildBondMapping()?.disposition).toBe("legacy_unique_only");
		jest.advanceTimersByTime(1_000);
		tick({ data: first, stale: false });
		jest.advanceTimersByTime(1_000);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
		tick({ data: snapshot([{}], mapped), stale: false });
		jest.advanceTimersByTime(5_000);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
	});

	test("a lasting first unmapped report raises the warning and recovery retracts it", () => {
		startWithBond([TWIN_A]);
		ingestTelemetryForTest(snapshot([{}], unmapped));
		jest.advanceTimersByTime(1_000);
		ingestTelemetryForTest(snapshot([{}], unmapped));
		jest.advanceTimersByTime(1_000);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();

		// The disposition is unchanged, but this snapshot confirms it persisted.
		ingestTelemetryForTest(snapshot([{}], unmapped));
		expect(notificationExists(BIND_MAP_NOTIFICATION)?.msg).toContain(
			"Link mapping is unavailable",
		);
		jest.advanceTimersByTime(5_000);
		expect(notificationExists(BIND_MAP_NOTIFICATION)?.type).toBe("warning");

		ingestTelemetryForTest(snapshot([{}], mapped));
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
	});

	test("a legacy sender without a typed report still gets the launch warning", () => {
		defaultBindMapSpawnDeps(() => undefined).announce("capability-unsupported");
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
		startLinkTelemetry("unused", [], { watch: captureWatch().watch });
		ingestTelemetryForTest(snapshot([{}]));
		jest.advanceTimersByTime(4_999);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
		jest.advanceTimersByTime(1);
		expect(notificationExists(BIND_MAP_NOTIFICATION)?.msg).toContain(
			"Link mapping is unavailable (unsupported)",
		);
	});

	test("a lone unmapped report still warns when the startup fallback expires", () => {
		startWithBond([TWIN_A]);
		ingestTelemetryForTest(snapshot([{}], unmapped));
		jest.advanceTimersByTime(4_999);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
		jest.advanceTimersByTime(1);
		expect(notificationExists(BIND_MAP_NOTIFICATION)?.type).toBe("warning");
	});

	test("stopping telemetry cancels a held warning", () => {
		startWithBond([TWIN_A]);
		ingestTelemetryForTest(snapshot([{}], unmapped));
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();

		stopLinkTelemetry();
		jest.advanceTimersByTime(5_000);
		expect(notificationExists(BIND_MAP_NOTIFICATION)).toBeUndefined();
	});
});
