/*
 * Saved ingest URLs: the pure URL parser and plan, the DI'd reconcile against a
 * fake carrier (argv-exact systemctl, file writes, never a URL in a log line),
 * the serialised reconcile request, the boot wiring, the 0600 file replace, and
 * the config key staying out of logs and local config frames.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configLogView } from "../../helpers/config-log-view.ts";
import {
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../../helpers/config-schemas.ts";
import { publicLocalConfig } from "../../helpers/local-config-projection.ts";
import { isSensitiveKey, REDACTED } from "../../helpers/logger.ts";
import {
	applyIngestAlias,
	cleanSavedIngestUrls,
	collectIngestAliasZones,
	getSavedIngestStatus,
	INGEST_ALIAS_SERVICE,
	type IngestAliasDeps,
	type IngestAliasZone,
	initIngestAlias,
	parseSavedIngestUrl,
	planIngestAlias,
	requestIngestAliasReconcile,
	savedIngestPaths,
	setSavedIngestUrls,
	stopIngestAliasForTest,
	writeConfAtomically,
} from "./network-ingest-alias.ts";
import {
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
	triggerNetworkInterfacesChange,
} from "./network-interfaces.ts";

const PHONE_URL = "rtmp://172.20.10.1:1935/live/stream-key";
const HOTSPOT: IngestAliasZone = {
	ifname: "wlan0",
	address: "10.42.0.1",
	cidr: "10.42.0.0/24",
};
const BOTH_ON = { rtmp: true, srt: true };

function netif(
	ip: string,
	error = 0,
	netmask = "255.255.255.0",
): NetworkInterface {
	return { ip, netmask, tp: 0, txb: 0, rxb: 0, enabled: true, error };
}

type Fake = {
	deps: IngestAliasDeps;
	config: RuntimeConfig;
	systemctl: string[][];
	logs: string[];
	saves: number;
	state: {
		conf: string | undefined;
		active: boolean;
		carrier: boolean;
		canManage: boolean;
		failStart: boolean;
		failReload: boolean;
		failWrite: boolean;
		failRestart: boolean;
		writes: number;
		interfaces: Record<string, NetworkInterface | undefined>;
	};
};

function fake(config: RuntimeConfig = {}): Fake {
	const out: Fake = {
		config,
		systemctl: [],
		logs: [],
		saves: 0,
		state: {
			conf: undefined,
			active: false,
			carrier: true,
			canManage: true,
			failStart: false,
			failReload: false,
			failWrite: false,
			failRestart: false,
			writes: 0,
			interfaces: {
				wlan0: netif("10.42.0.1", NETIF_ERR_HOTSPOT),
				eth0: netif("10.20.0.20"),
			},
		},
		deps: undefined as unknown as IngestAliasDeps,
	};
	out.deps = {
		getConfig: () => out.config,
		saveConfig: () => {
			out.saves++;
		},
		canManageIngest: async () => out.state.canManage,
		carrierPresent: async () => out.state.carrier,
		interfaces: () => out.state.interfaces,
		isClientZone: (_ifname, entry) => (entry.error & NETIF_ERR_HOTSPOT) !== 0,
		readConf: async () => out.state.conf,
		writeConf: async (contents) => {
			if (out.state.failWrite) throw new Error(`write failed for ${contents}`);
			out.state.conf = contents;
			out.state.writes++;
		},
		removeConf: async () => {
			out.state.conf = undefined;
		},
		isActive: async () => out.state.active,
		systemctl: async (args) => {
			out.systemctl.push(args);
			if (args[0] === "start") {
				if (out.state.failStart)
					throw new Error(`start failed for ${out.state.conf}`);
				out.state.active = true;
			}
			// A failed reload leaves a oneshot unit listed as active.
			if (args[0] === "reload" && out.state.failReload)
				throw new Error(`reload failed for ${out.state.conf}`);
			if (args[0] === "restart") {
				if (out.state.failRestart)
					throw new Error(`restart failed for ${out.state.conf}`);
				out.state.active = true;
			}
			if (args[0] === "stop") out.state.active = false;
			return { stdout: "", stderr: "" };
		},
		log: (msg) => {
			out.logs.push(msg);
		},
	};
	return out;
}

afterEach(() => {
	stopIngestAliasForTest();
});

describe("parseSavedIngestUrl", () => {
	test("an RTMP URL keeps its address, port and app/key path", () => {
		expect(parseSavedIngestUrl(PHONE_URL)).toEqual({
			ok: true,
			endpoint: {
				protocol: "rtmp",
				address: "172.20.10.1",
				port: 1935,
				path: "live/stream-key",
			},
		});
	});

	test("RTMP defaults to port 1935 and ignores a query", () => {
		expect(parseSavedIngestUrl("  rtmp://10.70.0.1/live/abc?x=1 ")).toEqual({
			ok: true,
			endpoint: {
				protocol: "rtmp",
				address: "10.70.0.1",
				port: 1935,
				path: "live/abc",
			},
		});
		expect(parseSavedIngestUrl("RTMP://10.70.0.1:1936/app/k")).toMatchObject({
			ok: true,
			endpoint: { port: 1936, path: "app/k" },
		});
	});

	test("a URL that already uses the gateway's own path is served for its address", () => {
		expect(parseSavedIngestUrl("rtmp://10.80.0.1/publish/live")).toMatchObject({
			ok: true,
			endpoint: { path: "publish/live" },
		});
	});

	test("SRT needs a port and a publish:<path> stream id", () => {
		expect(
			parseSavedIngestUrl(
				"srt://172.20.10.1:4001?streamid=publish:live/stream-key",
			),
		).toEqual({
			ok: true,
			endpoint: {
				protocol: "srt",
				address: "172.20.10.1",
				port: 4001,
				path: "live/stream-key",
			},
		});
		expect(
			parseSavedIngestUrl(
				"srt://172.20.10.1:9000/?latency=200&streamid=publish%3Alive%2Fk",
			),
		).toMatchObject({ ok: true, endpoint: { port: 9000, path: "live/k" } });
	});

	test.each([
		["", "not_a_url"],
		["172.20.10.1/live/k", "not_a_url"],
		["rtmp://user:pass@172.20.10.1/live/k", "not_a_url"],
		["rtmps://172.20.10.1/live/k", "protocol"],
		["http://172.20.10.1/live/k", "protocol"],
		["rtmp://camera.local/live/k", "address"],
		["rtmp://[fe80::1]/live/k", "address"],
		["rtmp://127.0.0.1/live/k", "address"],
		["rtmp://224.0.0.1/live/k", "address"],
		["rtmp://172.20.10.256/live/k", "address"],
		["rtmp://172.020.10.1/live/k", "address"],
		["rtmp://172.20.10.1:0/live/k", "port"],
		["rtmp://172.20.10.1:65536/live/k", "port"],
		["rtmp://172.20.10.1:/live/k", "port"],
		["rtmp://172.20.10.1", "path"],
		["rtmp://172.20.10.1/", "path"],
		["rtmp://172.20.10.1/live//k", "path"],
		// Taken as written: a publisher and the gateway read these differently.
		["rtmp://172.20.10.1/live/k/", "path"],
		["rtmp://172.20.10.1//live/k", "path"],
		// The gateway refuses a configuration that names a dot segment.
		["rtmp://172.20.10.1/live/../k", "path"],
		["rtmp://172.20.10.1/live/./k", "path"],
		["rtmp://172.20.10.1/../k", "path"],
		["rtmp://172.20.10.1/live/..", "path"],
		["rtmp://172.20.10.1/.", "path"],
		["rtmp://172.20.10.1/live/k y", "path"],
		["rtmp://172.20.10.1/live/k'y", "path"],
		[`rtmp://172.20.10.1/live/${"k".repeat(124)}`, "path"],
		["srt://172.20.10.1?streamid=publish:live/k", "port"],
		["srt://172.20.10.1:4001", "stream_id"],
		["srt://172.20.10.1:4001?streamid=live/k", "stream_id"],
		["srt://172.20.10.1:4001?streamid=read:live/k", "stream_id"],
		["srt://172.20.10.1:4001?streamid=publish:live/k:user:pass", "stream_id"],
		["srt://172.20.10.1:4001?streamid=publish:%zz", "stream_id"],
		["srt://172.20.10.1:4001/extra?streamid=publish:live/k", "stream_id"],
		["srt://172.20.10.1:4001?streamid=publish:live/../k", "stream_id"],
		["srt://172.20.10.1:4001?streamid=publish:live/k/", "stream_id"],
		// Which of two stream ids a publisher sends is its own choice.
		[
			"srt://172.20.10.1:4001?streamid=publish:live/a&streamid=publish:live/b",
			"stream_id",
		],
		[
			"srt://172.20.10.1:4001?streamid=publish:live/a&StreamID=publish:live/a",
			"stream_id",
		],
	] as const)("%p is refused as %s", (url, reason) => {
		expect(parseSavedIngestUrl(url)).toEqual({ ok: false, reason });
	});

	test("a dot inside a segment is a name", () => {
		for (const path of [".hidden/a..b", "live/k.", "live/...", "v1.2/key"])
			expect(parseSavedIngestUrl(`rtmp://172.20.10.1/${path}`)).toMatchObject({
				ok: true,
				endpoint: { path },
			});
	});
});

describe("collectIngestAliasZones", () => {
	test("only client networks with an address, never an uplink class or lo", () => {
		const zones = collectIngestAliasZones(
			{
				wlan0: netif("10.42.0.1", NETIF_ERR_HOTSPOT),
				eth0: netif("10.20.0.20"),
				usb0: netif("10.80.0.100", NETIF_ERR_HOTSPOT),
				wwan0: netif("10.1.2.3", NETIF_ERR_HOTSPOT),
				lo: netif("127.0.0.1", NETIF_ERR_HOTSPOT),
				ap1: { ...netif("10.43.0.1", NETIF_ERR_HOTSPOT), ip: undefined },
				"br-lan": netif("10.60.0.1", NETIF_ERR_HOTSPOT, "255.255.255.0"),
				gone: undefined,
			},
			(_ifname, entry) => (entry.error & NETIF_ERR_HOTSPOT) !== 0,
		);
		expect(zones).toEqual([
			{ ifname: "br-lan", address: "10.60.0.1", cidr: "10.60.0.0/24" },
			{ ifname: "wlan0", address: "10.42.0.1", cidr: "10.42.0.0/24" },
		]);
	});

	test("at most four zones, in name order", () => {
		const interfaces: Record<string, NetworkInterface> = {};
		for (const n of [5, 3, 1, 4, 2])
			interfaces[`ap${n}`] = netif(`10.${n}.0.1`, NETIF_ERR_HOTSPOT);
		expect(
			collectIngestAliasZones(interfaces, () => true).map((z) => z.ifname),
		).toEqual(["ap1", "ap2", "ap3", "ap4"]);
	});
});

describe("planIngestAlias", () => {
	test("the reference case is exactly the carrier's two records", () => {
		const plan = planIngestAlias([PHONE_URL], [HOTSPOT], BOTH_ON, new Set());
		expect(plan.conf).toBe(
			"zone wlan0 10.42.0.1\nendpoint rtmp 172.20.10.1 1935 live/stream-key\n",
		);
		expect(plan.entries).toEqual([{ url: PHONE_URL, served: true }]);
	});

	test("every line it writes passes the carrier's field rules", () => {
		const plan = planIngestAlias(
			[
				PHONE_URL,
				"srt://10.70.0.1:9000?streamid=publish:live/k",
				"rtmp://10.80.0.1/publish/live",
			],
			[
				HOTSPOT,
				{ ifname: "br-lan", address: "10.60.0.1", cidr: "10.60.0.0/24" },
			],
			BOTH_ON,
			new Set(),
		);
		const octet = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
		const ipv4 = `${octet}\\.${octet}\\.${octet}\\.${octet}`;
		const zone = new RegExp(`^zone [A-Za-z0-9_.][A-Za-z0-9_.-]{0,14} ${ipv4}$`);
		const endpoint = new RegExp(
			`^endpoint (rtmp|srt) ${ipv4} [1-9]\\d{0,4} [A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$`,
		);
		const lines = (plan.conf ?? "").trimEnd().split("\n");
		expect(lines).toHaveLength(5);
		for (const line of lines)
			expect(zone.test(line) || endpoint.test(line)).toBe(true);
	});

	test("no client network: nothing to write, entries wait", () => {
		const plan = planIngestAlias([PHONE_URL], [], BOTH_ON, new Set());
		expect(plan.conf).toBeUndefined();
		expect(plan.entries).toEqual([{ url: PHONE_URL, served: false }]);
		expect(plan.servable).toBe(1);
	});

	test("a switched-off protocol leaves its entries out", () => {
		const plan = planIngestAlias(
			[PHONE_URL, "srt://172.20.10.1:4001?streamid=publish:live/k"],
			[HOTSPOT],
			{ rtmp: false, srt: true },
			new Set(),
		);
		expect(plan.conf).toBe(
			"zone wlan0 10.42.0.1\nendpoint srt 172.20.10.1 4001 live/k\n",
		);
		expect(plan.entries[0]).toEqual({
			url: PHONE_URL,
			served: false,
			reason: "protocol_off",
		});
	});

	test("an address inside a client network is not served, the device's own is", () => {
		const own = new Set(["10.42.0.1", "10.20.0.20"]);
		const plan = planIngestAlias(
			[
				"rtmp://10.42.0.77/live/k",
				"rtmp://10.42.0.1/live/k",
				"rtmp://10.20.0.20:1936/live/k",
			],
			[HOTSPOT],
			BOTH_ON,
			own,
		);
		expect(plan.entries).toEqual([
			{
				url: "rtmp://10.42.0.77/live/k",
				served: false,
				reason: "same_network",
			},
			{ url: "rtmp://10.42.0.1/live/k", served: true },
			{ url: "rtmp://10.20.0.20:1936/live/k", served: true },
		]);
		expect(plan.conf).toBe(
			"zone wlan0 10.42.0.1\n" +
				"endpoint rtmp 10.42.0.1 1935 live/k\n" +
				"endpoint rtmp 10.20.0.20 1936 live/k\n",
		);
	});

	test("two spellings of one endpoint are written once", () => {
		const plan = planIngestAlias(
			[PHONE_URL, "rtmp://172.20.10.1/live/stream-key?session=2"],
			[HOTSPOT],
			BOTH_ON,
			new Set(),
		);
		expect((plan.conf ?? "").match(/endpoint/g)).toHaveLength(1);
		expect(plan.entries[1]?.reason).toBe("duplicate");
	});
});

describe("applyIngestAlias", () => {
	test("writes the file and starts the carrier, then leaves an unchanged state alone", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		const status = await applyIngestAlias(f.deps);
		expect(status).toEqual({
			state: "active",
			entries: [{ url: PHONE_URL, served: true }],
			zones: ["wlan0"],
		});
		expect(f.state.conf).toBe(
			"zone wlan0 10.42.0.1\nendpoint rtmp 172.20.10.1 1935 live/stream-key\n",
		);
		expect(f.systemctl).toEqual([["start", INGEST_ALIAS_SERVICE]]);

		await applyIngestAlias(f.deps);
		expect(f.systemctl).toHaveLength(1);
		expect(f.state.writes).toBe(1);
	});

	test("a changed hotspot address rewrites the file and reloads, never restarts", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		f.state.interfaces = { wlan0: netif("10.42.1.1", NETIF_ERR_HOTSPOT) };
		await applyIngestAlias(f.deps);
		expect(f.state.conf).toContain("zone wlan0 10.42.1.1\n");
		expect(f.systemctl).toEqual([
			["start", INGEST_ALIAS_SERVICE],
			["reload", INGEST_ALIAS_SERVICE],
		]);
	});

	test("the hotspot going away removes the file before the carrier stops", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		f.state.interfaces = { eth0: netif("10.20.0.20") };
		const order: string[] = [];
		const { removeConf, systemctl } = f.deps;
		f.deps.removeConf = async () => {
			order.push("remove");
			await removeConf();
		};
		f.deps.systemctl = async (args) => {
			order.push(args[0] ?? "");
			return systemctl(args);
		};
		const status = await applyIngestAlias(f.deps);
		expect(order).toEqual(["remove", "stop"]);
		expect(f.state.conf).toBeUndefined();
		expect(status.state).toBe("waiting");
		expect(status.entries).toEqual([{ url: PHONE_URL, served: false }]);

		// Coming back starts it again.
		f.state.interfaces = { wlan0: netif("10.42.0.1", NETIF_ERR_HOTSPOT) };
		expect((await applyIngestAlias(f.deps)).state).toBe("active");
	});

	test("an emptied list stops an active carrier and is quiet when nothing runs", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		delete f.config.saved_ingest_key_urls;
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "off",
			entries: [],
			zones: ["wlan0"],
		});
		expect(f.systemctl.at(-1)).toEqual(["stop", INGEST_ALIAS_SERVICE]);
		const calls = f.systemctl.length;
		await applyIngestAlias(f.deps);
		expect(f.systemctl).toHaveLength(calls);
	});

	test("an image without the carrier, or an emulated host, is left untouched", async () => {
		for (const missing of ["carrier", "canManage"] as const) {
			const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
			f.state[missing] = false;
			const status = await applyIngestAlias(f.deps);
			expect(status.state).toBe("unsupported");
			expect(status.entries).toEqual([{ url: PHONE_URL, served: false }]);
			expect(f.systemctl).toEqual([]);
			expect(f.state.writes).toBe(0);
		}
		const empty = fake();
		empty.state.carrier = false;
		expect((await applyIngestAlias(empty.deps)).state).toBe("off");
	});

	test("a refused start is reported as failed, retried next time, and logs no URL", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		f.state.failStart = true;
		const status = await applyIngestAlias(f.deps);
		expect(status.state).toBe("failed");
		expect(status.entries).toEqual([{ url: PHONE_URL, served: false }]);
		expect(f.logs).toHaveLength(1);
		for (const fragment of ["stream-key", "172.20.10.1", "live/", "rtmp"])
			expect(f.logs.join("\n")).not.toContain(fragment);

		// Withdrawn, so nothing of the refused state is left behind.
		expect(f.state.conf).toBeUndefined();

		f.state.failStart = false;
		expect((await applyIngestAlias(f.deps)).state).toBe("active");
		expect(f.systemctl).toEqual([
			["start", INGEST_ALIAS_SERVICE],
			["stop", INGEST_ALIAS_SERVICE],
			["start", INGEST_ALIAS_SERVICE],
		]);
	});

	test("a refused reload withdraws, and an unchanged next pass starts again", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		f.state.interfaces = { wlan0: netif("10.42.1.1", NETIF_ERR_HOTSPOT) };
		f.state.failReload = true;
		const status = await applyIngestAlias(f.deps);
		expect(status.state).toBe("failed");
		expect(status.entries).toEqual([{ url: PHONE_URL, served: false }]);
		// The unit would still be listed as active; it is stopped instead.
		expect(f.state.active).toBe(false);
		expect(f.state.conf).toBeUndefined();
		expect(f.systemctl.slice(1)).toEqual([
			["reload", INGEST_ALIAS_SERVICE],
			["stop", INGEST_ALIAS_SERVICE],
		]);

		// Nothing changed since, and the pass still applies instead of
		// reporting the withdrawn state as served.
		f.state.failReload = false;
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "active",
			entries: [{ url: PHONE_URL, served: true }],
			zones: ["wlan0"],
		});
		expect(f.state.conf).toContain("zone wlan0 10.42.1.1\n");
		expect(f.systemctl.at(-1)).toEqual(["start", INGEST_ALIAS_SERVICE]);
	});

	test("a file that cannot be written withdraws what was served before", async () => {
		const other = "rtmp://172.20.10.1:1935/live/other-key";
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		f.config.saved_ingest_key_urls = [other];
		f.state.failWrite = true;
		const status = await applyIngestAlias(f.deps);
		expect(status).toEqual({
			state: "failed",
			entries: [{ url: other, served: false }],
			zones: ["wlan0"],
		});
		expect(f.state.conf).toBeUndefined();
		expect(f.state.active).toBe(false);
		expect(f.logs).toHaveLength(1);
		for (const fragment of ["key", "172.20.10.1", "live/", "rtmp:"])
			expect(f.logs.join("\n")).not.toContain(fragment);
	});

	test("a withdraw that fails too is still reported, never thrown", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		f.state.failStart = true;
		f.deps.removeConf = async () => {
			throw new Error("remove failed");
		};
		expect((await applyIngestAlias(f.deps)).state).toBe("failed");
	});

	test("a withdraw that left the file and the unit behind is not read as active", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await applyIngestAlias(f.deps);
		f.state.interfaces = { wlan0: netif("10.42.1.1", NETIF_ERR_HOTSPOT) };
		f.state.failReload = true;
		const { removeConf, systemctl } = f.deps;
		f.deps.removeConf = async () => {
			throw new Error("remove failed");
		};
		f.deps.systemctl = async (args) => {
			if (args[0] === "stop") {
				f.systemctl.push(args);
				throw new Error("stop failed");
			}
			return systemctl(args);
		};
		expect((await applyIngestAlias(f.deps)).state).toBe("failed");
		// Both steps of the withdraw failed: the new file is in place and the
		// unit is still listed as active, with a carrier that serves nothing.
		expect(f.state.conf).toContain("zone wlan0 10.42.1.1\n");
		expect(f.state.active).toBe(true);

		// Nothing changed since. The unit is restarted so it applies the file;
		// a restart that fails keeps the state at failed.
		f.state.failReload = false;
		f.state.failRestart = true;
		const calls = f.systemctl.length;
		expect((await applyIngestAlias(f.deps)).state).toBe("failed");
		expect(f.systemctl[calls]).toEqual(["restart", INGEST_ALIAS_SERVICE]);

		f.state.failRestart = false;
		f.deps.removeConf = removeConf;
		f.deps.systemctl = systemctl;
		const before = f.systemctl.length;
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "active",
			entries: [{ url: PHONE_URL, served: true }],
			zones: ["wlan0"],
		});
		expect(f.systemctl.slice(before)).toEqual([
			["restart", INGEST_ALIAS_SERVICE],
		]);

		// Confirmed again: an unchanged pass leaves the unit alone.
		await applyIngestAlias(f.deps);
		expect(f.systemctl).toHaveLength(before + 1);
	});

	test("a carrier a fresh process finds active is reloaded before it is reported as served", async () => {
		// The backend restarted. The file and the active unit are from before,
		// and whether that pass confirmed them is not known here.
		const conf =
			"zone wlan0 10.42.0.1\nendpoint rtmp 172.20.10.1 1935 live/stream-key\n";
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		f.state.conf = conf;
		f.state.active = true;
		expect((await applyIngestAlias(f.deps)).state).toBe("active");
		expect(f.systemctl).toEqual([["reload", INGEST_ALIAS_SERVICE]]);
		expect(f.state.writes).toBe(0);

		// Confirmed by this process now: an unchanged pass leaves the unit alone.
		await applyIngestAlias(f.deps);
		expect(f.systemctl).toHaveLength(1);
	});

	test("a carrier a fresh process finds active and cannot reload is withdrawn, not reported", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		f.state.conf =
			"zone wlan0 10.42.0.1\nendpoint rtmp 172.20.10.1 1935 live/stream-key\n";
		f.state.active = true;
		f.state.failReload = true;
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "failed",
			entries: [{ url: PHONE_URL, served: false }],
			zones: ["wlan0"],
		});
		expect(f.systemctl).toEqual([
			["reload", INGEST_ALIAS_SERVICE],
			["stop", INGEST_ALIAS_SERVICE],
		]);
		expect(f.state.conf).toBeUndefined();
	});

	test("entries that all carry a reason are off, with or without a client network", async () => {
		const f = fake({
			saved_ingest_key_urls: [PHONE_URL],
			network_ingest: { rtmp_enabled: false, srt_enabled: true },
		});
		const expected = [
			{ url: PHONE_URL, served: false, reason: "protocol_off" },
		];
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "off",
			entries: expected,
			zones: ["wlan0"],
		});
		f.state.interfaces = { eth0: netif("10.20.0.20") };
		expect(await applyIngestAlias(f.deps)).toEqual({
			state: "off",
			entries: expected,
			zones: [],
		});
		expect(f.systemctl).toEqual([]);

		// An address inside the client network is the same: a client network
		// is up and would never serve it.
		const inside = "rtmp://10.42.0.7/live/k";
		const g = fake({ saved_ingest_key_urls: [inside] });
		expect(await applyIngestAlias(g.deps)).toMatchObject({
			state: "off",
			entries: [{ url: inside, served: false, reason: "same_network" }],
		});
	});
});

describe("requestIngestAliasReconcile", () => {
	test("requests during a pass collapse into exactly one more pass", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		let passes = 0;
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.deps.canManageIngest = async () => {
			passes++;
			if (passes === 1) await gate;
			return true;
		};
		const first = requestIngestAliasReconcile(f.deps);
		const second = requestIngestAliasReconcile(f.deps);
		const third = requestIngestAliasReconcile(f.deps);
		release?.();
		await Promise.all([first, second, third]);
		expect(passes).toBe(2);
	});

	test("never throws, and a pass that throws does not keep the earlier status", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await requestIngestAliasReconcile(f.deps);
		expect(getSavedIngestStatus().state).toBe("active");

		f.deps.interfaces = () => {
			throw new Error(`boom ${PHONE_URL}`);
		};
		await requestIngestAliasReconcile(f.deps);
		expect(f.logs).toEqual([
			"network-ingest-alias: reconcile failed (non-fatal)",
		]);
		expect(getSavedIngestStatus()).toEqual({
			state: "failed",
			entries: [{ url: PHONE_URL, served: false }],
			zones: [],
		});

		f.deps.getConfig = () => {
			throw new Error("no config");
		};
		await requestIngestAliasReconcile(f.deps);
		expect(getSavedIngestStatus()).toEqual({
			state: "failed",
			entries: [],
			zones: [],
		});
	});
});

describe("initIngestAlias", () => {
	test("reconciles once, then on every interface change, and subscribes once", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		let passes = 0;
		f.deps.canManageIngest = async () => {
			passes++;
			return true;
		};
		await initIngestAlias(f.deps);
		expect(passes).toBe(1);
		expect(getSavedIngestStatus().state).toBe("active");

		// A second call (a re-init) must not add a second listener.
		await initIngestAlias(f.deps);
		expect(passes).toBe(1);

		f.state.interfaces = { eth0: netif("10.20.0.20") };
		triggerNetworkInterfacesChange();
		await requestIngestAliasReconcile(f.deps);
		// One pass for the change; the request made while it ran is the
		// second at most, never a pass per listener.
		expect(passes).toBeGreaterThanOrEqual(2);
		expect(passes).toBeLessThanOrEqual(3);
		expect(getSavedIngestStatus().state).toBe("waiting");

		stopIngestAliasForTest();
		const before = passes;
		triggerNetworkInterfacesChange();
		await Promise.resolve();
		expect(passes).toBe(before);
	});
});

describe("writeConfAtomically", () => {
	test("replaces the file with a 0600 one and leaves nothing beside it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ingest-alias-conf-"));
		try {
			const target = join(dir, "ingest-alias.conf");
			await writeFile(target, "old\n", { mode: 0o644 });
			await writeConfAtomically("zone wlan0 10.42.0.1\n", target);
			expect(await readFile(target, "utf8")).toBe("zone wlan0 10.42.0.1\n");
			expect((await stat(target)).mode & 0o777).toBe(0o600);
			expect(await readdir(dir)).toEqual(["ingest-alias.conf"]);

			// A link at the target is replaced, never written through.
			const elsewhere = join(dir, "elsewhere");
			await writeFile(elsewhere, "untouched\n");
			await symlink(elsewhere, join(dir, "linked.conf"));
			await writeConfAtomically("new\n", join(dir, "linked.conf"));
			expect(await readFile(elsewhere, "utf8")).toBe("untouched\n");
			expect((await stat(join(dir, "linked.conf"))).isFile()).toBe(true);
			expect(await readFile(join(dir, "linked.conf"), "utf8")).toBe("new\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed replace keeps the old file and removes its temporary one", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ingest-alias-conf-"));
		try {
			// A directory cannot be renamed over.
			const target = join(dir, "ingest-alias.conf");
			await mkdir(join(target, "inner"), { recursive: true });
			await expect(writeConfAtomically("new\n", target)).rejects.toThrow();
			expect(await readdir(dir)).toEqual(["ingest-alias.conf"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("setSavedIngestUrls", () => {
	test("stores the cleaned list through the config singleton and reconciles", async () => {
		const f = fake();
		const result = await setSavedIngestUrls(
			[` ${PHONE_URL} `, "", PHONE_URL],
			f.deps,
		);
		expect(result.saved).toBe(true);
		expect(result.status.state).toBe("active");
		expect(f.config.saved_ingest_key_urls).toEqual([PHONE_URL]);
		expect(f.saves).toBe(1);
		expect(f.systemctl).toEqual([["start", INGEST_ALIAS_SERVICE]]);
	});

	test("a list with an entry that can never be served is refused as a whole", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		const result = await setSavedIngestUrls(
			[PHONE_URL, "rtmp://camera.local/live/k"],
			f.deps,
		);
		expect(result.saved).toBe(false);
		expect(result.status.entries).toEqual([
			{ url: "rtmp://camera.local/live/k", served: false, reason: "address" },
		]);
		expect(f.config.saved_ingest_key_urls).toEqual([PHONE_URL]);
		expect(f.saves).toBe(0);
		expect(f.systemctl).toEqual([]);
	});

	test("a list that is stored but cannot be applied says so", async () => {
		const other = "rtmp://172.20.10.1:1935/live/other-key";
		const f = fake();
		await setSavedIngestUrls([PHONE_URL], f.deps);
		f.state.failWrite = true;
		const result = await setSavedIngestUrls([other], f.deps);
		expect(result).toEqual({
			saved: true,
			status: {
				state: "failed",
				entries: [{ url: other, served: false }],
				zones: ["wlan0"],
			},
		});
		expect(f.config.saved_ingest_key_urls).toEqual([other]);
	});

	test("an empty list removes the key and withdraws", async () => {
		const f = fake({ saved_ingest_key_urls: [PHONE_URL] });
		await setSavedIngestUrls([PHONE_URL], f.deps);
		const result = await setSavedIngestUrls([], f.deps);
		expect(result).toMatchObject({ saved: true, status: { state: "off" } });
		expect("saved_ingest_key_urls" in f.config).toBe(false);
		expect(f.systemctl.at(-1)).toEqual(["stop", INGEST_ALIAS_SERVICE]);
	});

	test("cleanSavedIngestUrls bounds the list", () => {
		expect(cleanSavedIngestUrls(["a", "b", "c", "d", "e", " a "])).toHaveLength(
			4,
		);
	});
});

describe("config key", () => {
	test("parses, is bounded, and its value never reaches a log record", () => {
		expect(
			runtimeConfigSchema.parse({ saved_ingest_key_urls: [PHONE_URL] })
				.saved_ingest_key_urls,
		).toEqual([PHONE_URL]);
		expect(
			runtimeConfigSchema.safeParse({
				saved_ingest_key_urls: Array.from({ length: 5 }, () => PHONE_URL),
			}).success,
		).toBe(false);
		expect(
			configLogView({ saved_ingest_key_urls: [PHONE_URL] })
				.saved_ingest_key_urls,
		).toBe(REDACTED);
	});

	test("is withheld from the config frames local clients receive", () => {
		expect(isSensitiveKey("saved_ingest_key_urls")).toBe(true);
		const frame = publicLocalConfig({
			max_br: 6000,
			saved_ingest_key_urls: [PHONE_URL],
		});
		expect(frame).toEqual({
			max_br: 6000,
			srt_streamid_configured: false,
			relay_streamid_override_configured: false,
		});
		expect(JSON.stringify(frame)).not.toContain("stream-key");
	});

	test("savedIngestPaths names each path once, for the log export to mask", () => {
		expect(
			savedIngestPaths({
				saved_ingest_key_urls: [
					PHONE_URL,
					"srt://172.20.10.1:4001?streamid=publish:live/stream-key",
					"rtmp://10.70.0.1/app/other",
					"not a url",
				],
			}),
		).toEqual(["live/stream-key", "app/other"]);
		expect(savedIngestPaths({})).toEqual([]);
	});

	test("savedIngestPaths holds a path with a key part, not a bare name or the gateway's own path", () => {
		expect(
			savedIngestPaths({
				saved_ingest_key_urls: [
					"rtmp://172.20.10.1/live",
					"srt://172.20.10.1:4001?streamid=publish:camera",
					"rtmp://172.20.10.1/publish/live",
					"rtmp://172.20.10.1/a/b",
					"rtmp://172.20.10.1/app/room/stream-key",
				],
			}),
		).toEqual(["a/b", "app/room/stream-key"]);
	});
});
