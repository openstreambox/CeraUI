import { describe, expect, test } from "bun:test";
import {
	getHotspotCredentials,
	rememberHotspotCredentials,
} from "../modules/wifi/hotspot-credentials.ts";
import type { DerivedApChannel } from "../modules/wifi/wifi-channels.ts";
import { channelFromNM } from "../modules/wifi/wifi-channels.ts";
import {
	autoChannelRestoreFields,
	autoSelectionForProfile,
	type ChannelScanSample,
	parseChannelScan,
	pickAutoHotspotChannel,
	resolveAutoHotspotChannel,
} from "../modules/wifi/wifi-hotspot-auto-channel.ts";
import {
	defaultHotspotConfigDeps,
	reconfigureHotspotForRegdomain,
} from "../modules/wifi/wifi-hotspot-config.ts";
import { settlePending } from "../modules/wifi/wifi-hotspot-monitor.ts";
import { firstAp, MAC } from "./helpers/wifi-first-ap-fixture.ts";

type FirstAp = Awaited<ReturnType<typeof firstAp>>;

/**
 * Saved-profile discovery as production runs it: the row and the store adopt
 * the created profile's channel unless the Auto marker explains it.
 */
function adoptLikeDiscovery(f: FirstAp): void {
	f.deps.wifiUpdateSavedConns = async () => {
		const uuid = f.created();
		const saved = uuid ? f.settings.get(uuid) : undefined;
		if (!uuid || !saved) return;
		const band = saved["802-11-wireless.band"] ?? "";
		const channel = saved["802-11-wireless.channel"] ?? "";
		f.row.hotspot.conn = uuid;
		f.row.hotspot.channel =
			autoSelectionForProfile(
				getHotspotCredentials(MAC),
				uuid,
				band,
				channel,
			) ?? channelFromNM(band, channel);
		rememberHotspotCredentials(MAC, {
			ssid: f.row.hotspot.name ?? "",
			password: f.row.hotspot.password ?? "",
			conn: uuid,
			channel: f.row.hotspot.channel,
		});
	};
}

const ETSI_24 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

const bg = (channel: number): DerivedApChannel => ({
	channel,
	freqMhz: 2407 + channel * 5,
	band: "bg",
});
const a = (channel: number): DerivedApChannel => ({
	channel,
	freqMhz: 5000 + channel * 5,
	band: "a",
});
const DERIVED = [...ETSI_24.map(bg), a(36), a(40)];

describe("pickAutoHotspotChannel", () => {
	test("avoids strong networks on 1 and 6 by taking 11", () => {
		expect(
			pickAutoHotspotChannel(
				[
					{ chan: 1, signal: 90 },
					{ chan: 6, signal: 85 },
				],
				ETSI_24,
			),
		).toBe(11);
	});

	test("falls back to 6 when nothing was heard or the scan failed", () => {
		expect(pickAutoHotspotChannel([], ETSI_24)).toBe(6);
		expect(pickAutoHotspotChannel(undefined, ETSI_24)).toBe(6);
	});

	test("prefers 6, then 11, then 1 on equal occupancy", () => {
		const everywhere = [1, 6, 11].map((chan) => ({ chan, signal: 50 }));
		expect(pickAutoHotspotChannel(everywhere, ETSI_24)).toBe(6);
		expect(
			pickAutoHotspotChannel(
				[
					{ chan: 6, signal: 50 },
					{ chan: 1, signal: 50 },
				],
				ETSI_24,
			),
		).toBe(11);
	});

	test("counts a network between candidates against both neighbours", () => {
		// Channel 3 overlaps 1 and 6; one faint network on 11 is still the lesser load.
		expect(
			pickAutoHotspotChannel(
				[
					{ chan: 3, signal: 80 },
					{ chan: 11, signal: 20 },
				],
				ETSI_24,
			),
		).toBe(11);
		// Channel 9 overlaps 11 more than 6, and 1 not at all.
		expect(
			pickAutoHotspotChannel(
				[
					{ chan: 9, signal: 90 },
					{ chan: 1, signal: 30 },
				],
				ETSI_24,
			),
		).toBe(1);
	});

	test("one strong neighbour outweighs several faint ones", () => {
		const faint = [1, 1, 1].map((chan) => ({ chan, signal: 15 }));
		expect(
			pickAutoHotspotChannel(
				[...faint, { chan: 6, signal: 95 }, { chan: 11, signal: 90 }],
				ETSI_24,
			),
		).toBe(1);
	});

	test("ignores 5 GHz networks and malformed samples", () => {
		const scan: ChannelScanSample[] = [
			{ chan: 36, signal: 100 },
			{ chan: 149, signal: 100 },
			{ chan: Number.NaN, signal: 100 },
			{ chan: 6, signal: Number.NaN },
		];
		expect(pickAutoHotspotChannel(scan, ETSI_24)).toBe(6);
	});

	test("only picks channels the radio may use here", () => {
		const busy6 = [{ chan: 6, signal: 90 }];
		expect(pickAutoHotspotChannel(busy6, [1, 2, 3, 4, 5, 6])).toBe(1);
		expect(pickAutoHotspotChannel([], [1, 11])).toBe(11);
		expect(pickAutoHotspotChannel(busy6, [])).toBeUndefined();
		expect(pickAutoHotspotChannel([], [12, 13])).toBeUndefined();
	});
});

describe("a live restart on Auto", () => {
	// The live config change and the country restart share this reconfigure path.
	test.each(["an Auto AP", "a channel 1 AP switched to Auto"] as const)(
		"%s comes up on the scanned channel, then returns the profile to Auto",
		async (path) => {
			const f = await firstAp();
			f.row.hotspot.channel = path === "an Auto AP" ? "auto" : "ch_1";
			f.row.hotspot.derivedChannels = DERIVED;
			f.row.hotspot.availableChannels = [
				"auto",
				...ETSI_24.map((c) => `ch_${c}` as const),
			];
			try {
				expect(await f.start()).toEqual({ success: true });
				settlePending(f.row.ifname, true);
				const uuid = f.created() ?? "";
				const atUp: string[] = [];
				let scans = 0;
				const deps: typeof defaultHotspotConfigDeps = {
					...defaultHotspotConfigDeps,
					broadcastState: () => undefined,
					readChannelScan: async () => {
						scans++;
						return [
							{ chan: 1, signal: 90 },
							{ chan: 6, signal: 85 },
						];
					},
					nmConnect: async (...args) => {
						const saved = f.settings.get(uuid);
						atUp.push(
							`${saved?.["802-11-wireless.band"]}/${saved?.["802-11-wireless.channel"]}`,
						);
						return defaultHotspotConfigDeps.nmConnect(...args);
					},
				};
				expect(
					await reconfigureHotspotForRegdomain(MAC, f.row, "auto", deps),
				).toBe(true);
				expect(scans).toBe(1);
				expect(atUp).toEqual(["bg/11"]);
				const saved = f.settings.get(uuid);
				expect(saved?.["802-11-wireless.band"]).toBe("");
				expect(saved?.["802-11-wireless.channel"]).toBe("");
				expect(f.row.hotspot.channel).toBe("auto");
			} finally {
				await f.restore();
			}
		},
	);
});

describe("a live switch to Auto with a refused restore", () => {
	test("keeps the Auto selection through the reload instead of pinning the scanned channel", async () => {
		const f = await firstAp();
		f.row.hotspot.channel = "ch_1";
		f.row.hotspot.derivedChannels = DERIVED;
		f.row.hotspot.availableChannels = [
			"auto",
			...ETSI_24.map((c) => `ch_${c}` as const),
		];
		try {
			expect(await f.start()).toEqual({ success: true });
			settlePending(f.row.ifname, true);
			const uuid = f.created() ?? "";
			const deps: typeof defaultHotspotConfigDeps = {
				...defaultHotspotConfigDeps,
				broadcastState: () => undefined,
				readChannelScan: async () => [
					{ chan: 1, signal: 90 },
					{ chan: 6, signal: 85 },
				],
				// The write that would put the profile back to Auto is refused.
				nmConnSetFields: async (target, fields, ...rest) =>
					fields["802-11-wireless.channel"] === "" &&
					fields["802-11-wireless.band"] === ""
						? false
						: defaultHotspotConfigDeps.nmConnSetFields(target, fields, ...rest),
			};
			await reconfigureHotspotForRegdomain(MAC, f.row, "auto", deps);
			expect(f.settings.get(uuid)?.["802-11-wireless.channel"]).toBe("11");
			expect(f.row.hotspot.channel).toBe("auto");
			expect(getHotspotCredentials(MAC)?.channel).toBe("auto");
			expect(getHotspotCredentials(MAC)?.autoChannel).toEqual({
				conn: uuid,
				channel: "11",
			});
			// A later rediscovery still explains the channel by the marker.
			await defaultHotspotConfigDeps.wifiUpdateSavedConns();
			expect(f.row.hotspot.channel).toBe("auto");
		} finally {
			await f.restore();
		}
	});
});

describe("a country restart after a refused restore", () => {
	/**
	 * The reviewer's sequence: a live switch to Auto leaves the profile on 11
	 * with its marker (restore refused), then a country restart scans toward 6
	 * and its write of 6 is refused. `onWrite` runs inside that write.
	 */
	async function refusedRestartTo6(f: FirstAp, onWrite?: () => void) {
		f.row.hotspot.channel = "ch_1";
		f.row.hotspot.derivedChannels = DERIVED;
		f.row.hotspot.availableChannels = [
			"auto",
			...ETSI_24.map((c) => `ch_${c}` as const),
		];
		expect(await f.start()).toEqual({ success: true });
		settlePending(f.row.ifname, true);
		const uuid = f.created() ?? "";
		const base: typeof defaultHotspotConfigDeps = {
			...defaultHotspotConfigDeps,
			broadcastState: () => undefined,
			readChannelScan: async () => [
				{ chan: 1, signal: 90 },
				{ chan: 6, signal: 85 },
			],
			nmConnSetFields: async (target, fields, ...rest) =>
				fields["802-11-wireless.channel"] === "" &&
				fields["802-11-wireless.band"] === ""
					? false
					: defaultHotspotConfigDeps.nmConnSetFields(target, fields, ...rest),
		};
		await reconfigureHotspotForRegdomain(MAC, f.row, "auto", base);
		expect(getHotspotCredentials(MAC)?.autoChannel).toEqual({
			conn: uuid,
			channel: "11",
		});
		await reconfigureHotspotForRegdomain(MAC, f.row, "auto", {
			...base,
			readChannelScan: async () => [
				{ chan: 1, signal: 90 },
				{ chan: 11, signal: 85 },
			],
			nmConnSetFields: async (target, fields, ...rest) => {
				if (fields["802-11-wireless.channel"] !== "6")
					return base.nmConnSetFields(target, fields, ...rest);
				onWrite?.();
				return false;
			},
		});
		return uuid;
	}

	test("keeps the earlier marker when the write of the new channel is refused", async () => {
		const f = await firstAp();
		try {
			const uuid = await refusedRestartTo6(f);
			expect(f.settings.get(uuid)?.["802-11-wireless.channel"]).toBe("11");
			expect(getHotspotCredentials(MAC)?.autoChannel).toEqual({
				conn: uuid,
				channel: "11",
			});
			await defaultHotspotConfigDeps.wifiUpdateSavedConns();
			expect(f.row.hotspot.channel).toBe("auto");
			expect(getHotspotCredentials(MAC)?.channel).toBe("auto");
		} finally {
			await f.restore();
		}
	});

	test("a pending marker left by a crash during that write keeps Auto, never the profile's channel", async () => {
		const f = await firstAp();
		try {
			// The store as a restart would find it if the box died mid-write.
			let atWrite: ReturnType<typeof getHotspotCredentials>;
			const uuid = await refusedRestartTo6(f, () => {
				atWrite = structuredClone(getHotspotCredentials(MAC));
			});
			for (const channel of ["11", "6", "1"])
				expect(autoSelectionForProfile(atWrite, uuid, "bg", channel)).toBe(
					"auto",
				);
		} finally {
			await f.restore();
		}
	});
});

describe("equal occupancy is exact", () => {
	test("40+20 on 6 ties 60 on 11, and the tie goes to 6", () => {
		expect(
			pickAutoHotspotChannel(
				[
					{ chan: 6, signal: 40 },
					{ chan: 6, signal: 20 },
					{ chan: 11, signal: 60 },
					{ chan: 1, signal: 90 },
				],
				[1, 6, 11],
			),
		).toBe(6);
	});
});

describe("offered channels", () => {
	test("a radio offering no 2.4 GHz channel leaves Auto to NetworkManager", async () => {
		let reads = 0;
		const counted = async () => {
			reads++;
			return [];
		};
		expect(
			await resolveAutoHotspotChannel("auto", DERIVED, counted, [
				"auto",
				"auto_50",
				"ch_36",
				"ch_40",
			]),
		).toBeUndefined();
		expect(reads).toBe(0);
	});

	test("only the radio's own 2.4 GHz channels are candidates", async () => {
		expect(
			(
				await resolveAutoHotspotChannel(
					"auto",
					DERIVED,
					async () => [{ chan: 11, signal: 90 }],
					["auto", "auto_24", "ch_1", "ch_11"],
				)
			)?.channel,
		).toBe(1);
	});
});

describe("autoSelectionForProfile", () => {
	const stored = {
		channel: "auto" as const,
		autoChannel: { conn: "p1", channel: "11" },
	};
	test("keeps Auto while the profile carries the channel the start wrote", () => {
		expect(autoSelectionForProfile(stored, "p1", "bg", "11")).toBe("auto");
	});
	test("adopts anything else", () => {
		expect(autoSelectionForProfile(stored, "p1", "bg", "1")).toBeUndefined();
		expect(autoSelectionForProfile(stored, "p2", "bg", "11")).toBeUndefined();
		expect(autoSelectionForProfile(stored, "p1", "a", "11")).toBeUndefined();
		expect(
			autoSelectionForProfile(
				{ channel: "ch_11", autoChannel: stored.autoChannel },
				"p1",
				"bg",
				"11",
			),
		).toBeUndefined();
		expect(
			autoSelectionForProfile({ channel: "auto" }, "p1", "bg", "11"),
		).toBeUndefined();
	});
});

describe("parseChannelScan", () => {
	test("reads BSSID, channel and signal, counting each network once", () => {
		const rows = [
			"AA\\:BB\\:CC\\:00\\:00\\:01:1:70",
			"aa\\:bb\\:cc\\:00\\:00\\:01:1:82",
			"AA\\:BB\\:CC\\:00\\:00\\:02:11:40",
			"",
			"AA\\:BB\\:CC\\:00\\:00\\:03:--:40",
			":6:50",
		];
		expect(parseChannelScan(rows)).toEqual([
			{ chan: 1, signal: 82 },
			{ chan: 11, signal: 40 },
		]);
	});

	test("skips the adapter's own access point", () => {
		const rows = [
			"02\\:00\\:00\\:00\\:00\\:0A:1:99",
			"AA\\:BB\\:CC\\:00\\:00\\:02:6:40",
		];
		expect(parseChannelScan(rows, new Set(["02:00:00:00:00:0a"]))).toEqual([
			{ chan: 6, signal: 40 },
		]);
	});
});

describe("resolveAutoHotspotChannel", () => {
	const crowded = async () => [
		{ chan: 1, signal: 90 },
		{ chan: 6, signal: 85 },
	];

	test("resolves both 2.4 GHz Auto entries", async () => {
		for (const selection of ["auto", "auto_24"] as const)
			expect(
				await resolveAutoHotspotChannel(selection, DERIVED, crowded),
			).toEqual({
				auto: selection,
				channel: 11,
				nmBand: "bg",
				nmChannel: "11",
			});
	});

	test("leaves 5 GHz Auto and explicit channels alone without scanning", async () => {
		let reads = 0;
		const counted = async () => {
			reads++;
			return [];
		};
		for (const selection of ["auto_50", "ch_6", "ch_36", undefined])
			expect(
				await resolveAutoHotspotChannel(selection, DERIVED, counted),
			).toBeUndefined();
		expect(
			await resolveAutoHotspotChannel("auto", [a(36)], counted),
		).toBeUndefined();
		expect(reads).toBe(0);
	});

	test("a failing scan read still yields the fallback channel", async () => {
		const failing = async (): Promise<ChannelScanSample[]> => {
			throw new Error("nmcli unavailable");
		};
		expect(
			(await resolveAutoHotspotChannel("auto", DERIVED, failing))?.channel,
		).toBe(6);
	});

	test("restores the profile to the saved Auto entry", () => {
		expect(autoChannelRestoreFields("auto")).toEqual({
			"802-11-wireless.band": "",
			"802-11-wireless.channel": "",
		});
		expect(autoChannelRestoreFields("auto_24")).toEqual({
			"802-11-wireless.band": "bg",
			"802-11-wireless.channel": "",
		});
	});
});

describe("hotspot start with Auto", () => {
	test("brings the AP up on the scanned channel, then returns the profile to Auto", async () => {
		const f = await firstAp();
		f.row.hotspot.channel = "auto";
		f.row.hotspot.derivedChannels = DERIVED;
		f.row.hotspot.availableChannels = [
			"auto",
			...ETSI_24.map((c) => `ch_${c}` as const),
		];
		const excluded: string[][] = [];
		f.deps.readChannelScan = async (exclude) => {
			excluded.push([...exclude]);
			return [
				{ chan: 1, signal: 90 },
				{ chan: 6, signal: 85 },
			];
		};
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(excluded).toHaveLength(1);
			expect(f.fields()["802-11-wireless.band"]).toBe("bg");
			expect(f.fields()["802-11-wireless.channel"]).toBe("11");
			const saved = f.settings.get(f.created() ?? "");
			expect(saved?.["802-11-wireless.band"]).toBe("");
			expect(saved?.["802-11-wireless.channel"]).toBe("");
			expect(f.row.hotspot.channel).toBe("auto");
		} finally {
			await f.restore();
		}
	});

	test("a first profile keeps Auto through its own saved-profile discovery", async () => {
		const f = await firstAp();
		f.row.hotspot.channel = "auto";
		f.row.hotspot.derivedChannels = DERIVED;
		f.row.hotspot.availableChannels = [
			"auto",
			...ETSI_24.map((c) => `ch_${c}` as const),
		];
		f.deps.readChannelScan = async () => [
			{ chan: 1, signal: 90 },
			{ chan: 6, signal: 85 },
		];
		adoptLikeDiscovery(f);
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(f.fields()["802-11-wireless.channel"]).toBe("11");
			const saved = f.settings.get(f.created() ?? "");
			expect(saved?.["802-11-wireless.band"]).toBe("");
			expect(saved?.["802-11-wireless.channel"]).toBe("");
			expect(f.row.hotspot.channel).toBe("auto");
			expect(getHotspotCredentials(MAC)?.channel).toBe("auto");
			expect(getHotspotCredentials(MAC)?.autoChannel).toBeUndefined();
		} finally {
			await f.restore();
		}
	});

	test("an explicit channel never reads the scan", async () => {
		const f = await firstAp();
		f.row.hotspot.channel = "ch_1";
		f.row.hotspot.derivedChannels = DERIVED;
		let reads = 0;
		f.deps.readChannelScan = async () => {
			reads++;
			return [];
		};
		try {
			expect(await f.start()).toEqual({ success: true });
			expect(reads).toBe(0);
			expect(f.row.hotspot.channel).toBe("ch_1");
		} finally {
			await f.restore();
		}
	});
});
