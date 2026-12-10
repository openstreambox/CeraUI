/*
 * Extra Wi-Fi names for the hotspot: the validator (name bytes and charset,
 * duplicates with the main name, WPA passphrase rules), the `wpa_psk_file`
 * renderer, the strict capability read, and the DI'd apply against a fake
 * access point (argv-exact wpa_cli, file restore on refusal, never a password
 * in a log line or a status).
 */

import { afterEach, describe, expect, test } from "bun:test";

import { configLogView } from "../../helpers/config-log-view.ts";
import {
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../../helpers/config-schemas.ts";
import { publicLocalConfig } from "../../helpers/local-config-projection.ts";
import { isSensitiveKey, REDACTED } from "../../helpers/logger.ts";
import type { DeviceDetectionDeps } from "../system/device-detection.ts";
import {
	applyHotspotExtraNames,
	HOTSPOT_EXTRA_NAMES_FILE,
	type HotspotExtraNamesDeps,
	hasRecordedCapability,
	hotspotExtraNamePasswords,
	renderHotspotNamesFile,
	setHotspotExtraNames,
	stopHotspotExtraNamesForTest,
	validateHotspotExtraNames,
} from "./hotspot-extra-names.ts";

const PASS_A = "first-secret-pass";
const PASS_B = "second-secret-pass";

describe("validateHotspotExtraNames", () => {
	const none: { name: string; password: string }[] = [];

	test("accepts names up to 32 bytes and passwords of 8 to 63 characters", () => {
		const result = validateHotspotExtraNames(
			[
				{ name: "a".repeat(32), password: "p".repeat(8) },
				{ name: "Café 5G", password: "~".repeat(63) },
			],
			none,
			["Main"],
		);
		expect(result.problems).toEqual([]);
		expect(result.entries).toEqual([
			{ name: "a".repeat(32), password: "p".repeat(8) },
			{ name: "Café 5G", password: "~".repeat(63) },
		]);
	});

	test("counts the name in UTF-8 bytes, not characters", () => {
		// 9 four-byte characters: 9 characters, 36 bytes.
		const result = validateHotspotExtraNames(
			[{ name: "📷".repeat(9), password: PASS_A }],
			none,
			[],
		);
		expect(result.problems).toEqual([
			{ index: 0, field: "name", reason: "name_length" },
		]);
	});

	test("refuses an empty name, a 33-byte name and a control character", () => {
		const result = validateHotspotExtraNames(
			[
				{ name: "", password: PASS_A },
				{ name: "b".repeat(33), password: PASS_A },
				{ name: "tab\there", password: PASS_A },
				{ name: "del\u007f", password: PASS_A },
			],
			none,
			[],
		);
		expect(result.problems).toEqual([
			{ index: 0, field: "name", reason: "name_length" },
			{ index: 1, field: "name", reason: "name_length" },
			{ index: 2, field: "name", reason: "name_charset" },
			{ index: 3, field: "name", reason: "name_charset" },
		]);
	});

	test("refuses a hotspot's main name, case-sensitively, and a repeated name", () => {
		const result = validateHotspotExtraNames(
			[
				{ name: "Main", password: PASS_A },
				{ name: "main", password: PASS_A },
				{ name: "main", password: PASS_B },
			],
			none,
			["Main"],
		);
		expect(result.problems).toEqual([
			{ index: 0, field: "name", reason: "same_as_main" },
			{ index: 2, field: "name", reason: "duplicate" },
		]);
	});

	test("applies the WPA passphrase rules", () => {
		const result = validateHotspotExtraNames(
			[
				{ name: "short", password: "1234567" },
				{ name: "long", password: "x".repeat(64) },
				// A 64-hex raw key: WPA3 has no such form and the file would
				// read it as a key, not a passphrase.
				{ name: "hex", password: "ab".repeat(32) },
				{ name: "umlaut", password: "passwört-1" },
				{ name: "lead", password: " leading-space" },
				{ name: "trail", password: "trailing-space " },
				{ name: "inner", password: "inner space ok" },
			],
			none,
			[],
		);
		expect(result.problems).toEqual([
			{ index: 0, field: "password", reason: "password_length" },
			{ index: 1, field: "password", reason: "password_length" },
			{ index: 2, field: "password", reason: "password_length" },
			{ index: 3, field: "password", reason: "password_charset" },
			{ index: 4, field: "password", reason: "password_charset" },
			{ index: 5, field: "password", reason: "password_charset" },
		]);
	});

	test("a left-out password keeps the saved one; a new name needs one", () => {
		const result = validateHotspotExtraNames(
			[{ name: "Kept" }, { name: "New" }],
			[{ name: "Kept", password: PASS_A }],
			[],
		);
		expect(result.problems).toEqual([
			{ index: 1, field: "password", reason: "password_missing" },
		]);
		const kept = validateHotspotExtraNames(
			[{ name: "Kept" }],
			[{ name: "Kept", password: PASS_A }],
			[],
		);
		expect(kept).toEqual({
			entries: [{ name: "Kept", password: PASS_A }],
			problems: [],
		});
	});

	test("refuses an unpaired surrogate and compares names as UTF-8 bytes", () => {
		// A lone surrogate encodes as U+FFFD, the bytes of a different name.
		expect(
			validateHotspotExtraNames(
				[{ name: "Cam\uD800", password: PASS_A }],
				none,
				[],
			).problems,
		).toEqual([{ index: 0, field: "name", reason: "name_charset" }]);
		expect(
			validateHotspotExtraNames(
				[{ name: "Cam\uFFFD", password: PASS_A }],
				none,
				["Cam\uDC00"],
			).problems,
		).toEqual([{ index: 0, field: "name", reason: "same_as_main" }]);
	});

	test("an empty password field counts as left out", () => {
		const result = validateHotspotExtraNames(
			[{ name: "Kept", password: "" }],
			[{ name: "Kept", password: PASS_A }],
			[],
		);
		expect(result.entries).toEqual([{ name: "Kept", password: PASS_A }]);
	});
});

describe("renderHotspotNamesFile", () => {
	test("writes one ssid= line per name: hex name, any station, passphrase", () => {
		expect(
			renderHotspotNamesFile([
				{ name: "Cam", password: PASS_A },
				{ name: "Café", password: PASS_B },
			]),
		).toBe(
			`ssid=43616d 00:00:00:00:00:00 ${PASS_A}\n` +
				`ssid=436166c3a9 00:00:00:00:00:00 ${PASS_B}\n`,
		);
	});

	test("an empty list is an empty file", () => {
		expect(renderHotspotNamesFile([])).toBe("");
	});
});

describe("hasRecordedCapability", () => {
	function detection(
		release: string | undefined,
		override?: string,
		development = false,
	): DeviceDetectionDeps {
		const missing = () => Promise.reject(new Error("absent"));
		return {
			getDeviceTypeOverride: () => override,
			isDevelopment: () => development,
			readDeviceTreeModel: () => Promise.resolve("Radxa ROCK 5B+"),
			readDeviceTreeCompatible: () => Promise.resolve("rockchip,rk3588"),
			readCeraliveRelease:
				release === undefined ? missing : () => Promise.resolve(release),
			readDmiProductName: missing,
			readDmiBoardName: missing,
		};
	}
	const RECORD = (caps: string) =>
		`ID=ceralive\nBOARD=rock-5b-plus\nFAMILY=rk3588\nCAPABILITIES="${caps}"\n`;

	test("is true only when the release record lists the capability", async () => {
		expect(
			await hasRecordedCapability(
				"hotspot-extra-names",
				detection(RECORD("network-ingest hotspot-extra-names")),
			),
		).toBe(true);
		expect(
			await hasRecordedCapability(
				"hotspot-extra-names",
				detection(RECORD("network-ingest")),
			),
		).toBe(false);
	});

	test("an image without a record is not capable, unlike hasCapability", async () => {
		expect(
			await hasRecordedCapability("hotspot-extra-names", detection(undefined)),
		).toBe(false);
		expect(
			await hasRecordedCapability(
				"hotspot-extra-names",
				detection("ID=ceralive\n"),
			),
		).toBe(false);
	});

	test("emulated and development hosts are never capable", async () => {
		const caps = RECORD("hotspot-extra-names");
		expect(
			await hasRecordedCapability(
				"hotspot-extra-names",
				detection(caps, "emulated"),
			),
		).toBe(false);
		expect(
			await hasRecordedCapability(
				"hotspot-extra-names",
				detection(caps, undefined, true),
			),
		).toBe(false);
	});
});

type FakeAp = {
	ifname: string;
	/** Undefined: discovery has not classified the hotspot's security yet. */
	security: "wpa2" | "wpa3-sae" | undefined;
	mode?: string;
	id?: string;
	refuseReload?: boolean;
	/** The network block's `wpa_psk_file` is set. */
	pointed?: boolean;
	/** The file contents the last accepted reload took, if it was pointed. */
	loaded?: string;
	/** NetworkManager's active connection for the AP; a new one is a new block. */
	activation?: string;
};

type Fake = {
	deps: HotspotExtraNamesDeps;
	config: RuntimeConfig;
	calls: string[][];
	logs: string[];
	writes: (string | null)[];
	state: {
		file: string | undefined;
		supported: boolean;
		wpa3: boolean;
		aps: FakeAp[];
		mainNames: string[];
		/** The adapter lock is held elsewhere. */
		busy: boolean;
		/** Runs once the locks are taken, before anything is mutated. */
		onLock?: () => void;
		/** Runs on every `wpa_cli status`, after its answer was read. */
		onStatus?: (ap: FakeAp) => void;
		saveFails: boolean;
	};
};

function fake(init: Partial<Fake["state"]> = {}): Fake {
	const state: Fake["state"] = {
		file: undefined,
		supported: true,
		wpa3: false,
		aps: [],
		mainNames: ["Main"],
		busy: false,
		saveFails: false,
		...init,
	};
	const config = {} as RuntimeConfig;
	const calls: string[][] = [];
	const logs: string[] = [];
	const writes: (string | null)[] = [];
	const deps: HotspotExtraNamesDeps = {
		getConfig: () => config,
		saveConfig: () => {
			if (state.saveFails) throw new Error("disk full");
		},
		capabilities: async () => ({
			supported: state.supported,
			wpa3: state.wpa3,
		}),
		runningHotspots: () =>
			state.aps.map(({ ifname, security }) => ({
				ifname,
				security,
				lockKey: `lock-${ifname}`,
			})),
		withHotspotLocks: async (_hotspots, fn) => {
			if (state.busy) return { success: false };
			state.onLock?.();
			return { success: true, result: await fn() };
		},
		mainNames: () => state.mainNames,
		activation: async (ifname) => {
			const ap = state.aps.find((entry) => entry.ifname === ifname);
			return ap ? (ap.activation ?? "/ActiveConnection/1") : undefined;
		},
		readFile: async () => state.file,
		writeFile: async (contents) => {
			state.file = contents;
			writes.push(contents);
		},
		removeFile: async () => {
			state.file = undefined;
			writes.push(null);
		},
		wpaCli: async (ifname, args) => {
			calls.push([ifname, ...args]);
			const ap = state.aps.find((entry) => entry.ifname === ifname);
			if (!ap) throw new Error("no such interface");
			if (args[0] === "status") {
				const answer = `bssid=02:00:00:00:00:01\nfreq=2437\nssid=Main\nid=${
					ap.id ?? "0"
				}\nmode=${ap.mode ?? "AP"}\nwpa_state=COMPLETED\n`;
				state.onStatus?.(ap);
				return answer;
			}
			if (args[0] === "raw" && args[1] === "RELOAD_WPA_PSK") {
				if (ap.refuseReload) return "FAIL\n";
				ap.loaded = ap.pointed ? state.file : undefined;
				return "OK\n";
			}
			if (args[0] === "set_network" && args[2] === "wpa_psk_file")
				ap.pointed = args[3] !== "NULL";
			return "OK\n";
		},
		log: (msg) => logs.push(msg),
	};
	return { deps, config, calls, logs, writes, state };
}

afterEach(() => {
	stopHotspotExtraNamesForTest();
});

describe("applyHotspotExtraNames", () => {
	const SET_FILE = ["set_network", "0", "wpa_psk_file"];

	test("writes the file and points every running hotspot at it", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(f.state.file).toBe(`ssid=43616d 00:00:00:00:00:00 ${PASS_A}\n`);
		expect(f.calls).toEqual([
			["wlan0", "status"],
			["wlan0", ...SET_FILE, `"${HOTSPOT_EXTRA_NAMES_FILE}"`],
			["wlan0", "raw", "RELOAD_WPA_PSK"],
		]);
		expect(status).toEqual({
			supported: true,
			wpa3: false,
			state: "active",
			names: ["Cam"],
			wpa3Skipped: false,
		});
	});

	test("uses the network id the access point reports", async () => {
		const f = fake({ aps: [{ ifname: "wlan1", security: "wpa2", id: "3" }] });
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		await applyHotspotExtraNames(f.deps);
		expect(f.calls[1]).toEqual([
			"wlan1",
			"set_network",
			"3",
			"wpa_psk_file",
			`"${HOTSPOT_EXTRA_NAMES_FILE}"`,
		]);
	});

	test("skips a WPA3 hotspot unless the image can carry names there", async () => {
		const aps: FakeAp[] = [
			{ ifname: "wlan0", security: "wpa2" },
			{ ifname: "wlan1", security: "wpa3-sae" },
		];
		const f = fake({ aps });
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(f.calls.map(([ifname]) => ifname)).toEqual([
			"wlan0",
			"wlan0",
			"wlan0",
		]);
		expect(status.wpa3Skipped).toBe(true);
		expect(status.state).toBe("active");

		const sae = fake({ aps, wpa3: true });
		sae.config.hotspot_extra_name_passwords = [
			{ name: "Cam", password: PASS_A },
		];
		const both = await applyHotspotExtraNames(sae.deps);
		expect(new Set(sae.calls.map(([ifname]) => ifname))).toEqual(
			new Set(["wlan0", "wlan1"]),
		);
		expect(both.wpa3Skipped).toBe(false);
	});

	test("a refused reload puts the previous file back and reports failed", async () => {
		const previous = `ssid=4f6c64 00:00:00:00:00:00 ${PASS_B}\n`;
		const f = fake({
			file: previous,
			aps: [{ ifname: "wlan0", security: "wpa2", refuseReload: true }],
		});
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("failed");
		expect(f.state.file).toBe(previous);
		expect(f.writes.at(-1)).toBe(previous);
	});

	test("a refused reload with no previous file removes it and unsets it", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2", refuseReload: true }],
		});
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("failed");
		expect(f.state.file).toBeUndefined();
		expect(f.calls).toContainEqual(["wlan0", ...SET_FILE, "NULL"]);
	});

	test("an interface that is not in AP mode fails, nothing else is touched", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2", mode: "station" }],
		});
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("failed");
		expect(f.calls).toEqual([["wlan0", "status"]]);
	});

	test("no running hotspot: the file is written and the state is waiting", async () => {
		const f = fake();
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("waiting");
		expect(f.calls).toEqual([]);
	});

	test("an emptied list unsets the file on hotspots it was applied to", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		await applyHotspotExtraNames(f.deps);
		f.calls.length = 0;
		delete f.config.hotspot_extra_name_passwords;
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("off");
		expect(f.calls).toEqual([
			["wlan0", "status"],
			["wlan0", ...SET_FILE, "NULL"],
			["wlan0", "raw", "RELOAD_WPA_PSK"],
		]);
		expect(f.state.file).toBeUndefined();
	});

	test("an empty list never touches a hotspot it was not applied to", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		const status = await applyHotspotExtraNames(f.deps);
		expect(status.state).toBe("off");
		expect(f.calls).toEqual([]);
	});

	test("an image without the capability touches nothing", async () => {
		const f = fake({
			supported: false,
			aps: [{ ifname: "wlan0", security: "wpa2" }],
		});
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(status).toEqual({
			supported: false,
			wpa3: false,
			state: "unsupported",
			names: ["Cam"],
			wpa3Skipped: false,
		});
		expect(f.calls).toEqual([]);
		expect(f.writes).toEqual([]);
	});

	test("no password reaches a log line or a status", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2", refuseReload: true }],
		});
		f.config.hotspot_extra_name_passwords = [{ name: "Cam", password: PASS_A }];
		const status = await applyHotspotExtraNames(f.deps);
		expect(f.logs.length).toBeGreaterThan(0);
		expect(f.logs.join("\n")).not.toContain(PASS_A);
		expect(JSON.stringify(status)).not.toContain(PASS_A);
	});
});

describe("applyHotspotExtraNames when something fails", () => {
	const OLD = [{ name: "Old", password: PASS_B }];
	const NEW = [{ name: "Cam", password: PASS_A }];
	const OLD_FILE = `ssid=4f6c64 00:00:00:00:00:00 ${PASS_B}\n`;
	const twoAps = (): FakeAp[] => [
		{ ifname: "wlan0", security: "wpa2" },
		{ ifname: "wlan1", security: "wpa2" },
	];

	test("a second hotspot's refusal returns both hotspots to the previous file", async () => {
		const f = fake({ aps: twoAps() });
		f.config.hotspot_extra_name_passwords = OLD;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("active");
		const [wlan0, wlan1] = f.state.aps as [FakeAp, FakeAp];
		wlan1.refuseReload = true;
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		expect(f.state.file).toBe(OLD_FILE);
		expect(wlan0).toMatchObject({ pointed: true, loaded: OLD_FILE });
		expect(wlan1).toMatchObject({ pointed: true, loaded: OLD_FILE });
	});

	test("a second hotspot's refusal with no previous file unsets the first one too", async () => {
		const f = fake({ aps: twoAps() });
		const [wlan0, wlan1] = f.state.aps as [FakeAp, FakeAp];
		wlan1.refuseReload = true;
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		expect(f.state.file).toBeUndefined();
		expect(wlan0.pointed).toBe(false);
		expect(wlan0.loaded).toBeUndefined();
		expect(wlan1.pointed).toBe(false);
	});

	test("a refused clear keeps the file and the tracking, and a retry clears", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = NEW;
		await applyHotspotExtraNames(f.deps);
		const [wlan0] = f.state.aps as [FakeAp];
		wlan0.refuseReload = true;
		delete f.config.hotspot_extra_name_passwords;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		expect(f.state.file).toBeDefined();
		wlan0.refuseReload = false;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("off");
		expect(wlan0.pointed).toBe(false);
		expect(wlan0.loaded).toBeUndefined();
		expect(f.state.file).toBeUndefined();
	});

	test("after a restart, a clear still unsets a hotspot that holds the file", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = NEW;
		await applyHotspotExtraNames(f.deps);
		stopHotspotExtraNamesForTest();
		delete f.config.hotspot_extra_name_passwords;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("off");
		const [wlan0] = f.state.aps as [FakeAp];
		expect(wlan0.pointed).toBe(false);
		expect(wlan0.loaded).toBeUndefined();
		expect(f.state.file).toBeUndefined();
	});

	test("a stored password with a line break never reaches the file", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = [
			{ name: "Cam", password: "first-line\nssid=00 00:00:00:00:00:00 x" },
		];
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		expect(f.writes.filter((write) => write !== null)).toEqual([]);
		expect(f.calls.filter(([, cmd]) => cmd === "set_network")).toEqual([]);
	});

	test("a stored name that became the main name is taken off the hotspot", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = NEW;
		await applyHotspotExtraNames(f.deps);
		f.state.mainNames = ["Cam"];
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		const [wlan0] = f.state.aps as [FakeAp];
		expect(wlan0.pointed).toBe(false);
		expect(f.state.file).toBeUndefined();
	});

	test("a hotspot whose security is not known yet is left alone", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: undefined }] });
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("waiting");
		expect(f.calls).toEqual([]);
	});

	test("an activation replaced before the lock is taken is checked again", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.state.onLock = () => {
			f.state.onLock = undefined;
			f.state.aps = [{ ifname: "wlan0", security: "wpa3-sae" }];
		};
		f.config.hotspot_extra_name_passwords = NEW;
		const status = await applyHotspotExtraNames(f.deps);
		expect(f.calls.filter(([, cmd]) => cmd === "set_network")).toEqual([]);
		expect(status.wpa3Skipped).toBe(true);
	});

	test("after a restart, a refusal returns a hotspot that held the previous file to it", async () => {
		const f = fake({ aps: twoAps() });
		f.config.hotspot_extra_name_passwords = OLD;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("active");
		stopHotspotExtraNamesForTest();
		const [wlan0, wlan1] = f.state.aps as [FakeAp, FakeAp];
		wlan1.refuseReload = true;
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("failed");
		expect(f.state.file).toBe(OLD_FILE);
		expect(wlan0).toMatchObject({ pointed: true, loaded: OLD_FILE });
		expect(wlan1).toMatchObject({ pointed: true, loaded: OLD_FILE });
	});

	test("a clear before any hotspot is found keeps the file until one is, then clears it", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = NEW;
		await applyHotspotExtraNames(f.deps);
		stopHotspotExtraNamesForTest();
		const aps = f.state.aps;
		f.state.aps = [];
		delete f.config.hotspot_extra_name_passwords;
		const early = await applyHotspotExtraNames(f.deps);
		expect(early.state).toBe("waiting");
		expect(f.state.file).toBe("");
		f.state.aps = aps;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("off");
		const [wlan0] = aps as [FakeAp];
		expect(wlan0.pointed).toBe(false);
		expect(wlan0.loaded).toBeUndefined();
		expect(f.state.file).toBeUndefined();
	});

	test("a clear with no hotspot removes a file no hotspot was pointed at", async () => {
		const f = fake();
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("waiting");
		delete f.config.hotspot_extra_name_passwords;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("off");
		expect(f.state.file).toBeUndefined();
	});

	test("a hotspot activated again between its status read and the change keeps its new block", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2", activation: "/a/1" }],
		});
		f.state.onStatus = (ap) => {
			f.state.onStatus = undefined;
			Object.assign(ap, { activation: "/a/2", id: "1", pointed: false });
		};
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("active");
		const sets = f.calls.filter(([, cmd]) => cmd === "set_network");
		expect(sets.map(([, , id]) => id)).toEqual(["1"]);
		expect(f.state.aps[0]).toMatchObject({ pointed: true });
	});

	test("a clear skips a hotspot activated again between its status read and the unset", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2", activation: "/a/1" }],
		});
		f.config.hotspot_extra_name_passwords = NEW;
		await applyHotspotExtraNames(f.deps);
		f.calls.length = 0;
		f.state.onStatus = (ap) => {
			f.state.onStatus = undefined;
			Object.assign(ap, { activation: "/a/2", id: "1", pointed: false });
		};
		delete f.config.hotspot_extra_name_passwords;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("off");
		const sets = f.calls.filter(([, cmd]) => cmd === "set_network");
		expect(sets.map(([, , id]) => id)).toEqual(["1"]);
	});

	test("a hotspot whose adapter is busy is not touched", async () => {
		const f = fake({
			aps: [{ ifname: "wlan0", security: "wpa2" }],
			busy: true,
		});
		f.config.hotspot_extra_name_passwords = NEW;
		expect((await applyHotspotExtraNames(f.deps)).state).toBe("waiting");
		expect(f.calls).toEqual([]);
	});
});

describe("setHotspotExtraNames", () => {
	test("stores a valid list and applies it", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		const result = await setHotspotExtraNames(
			{ entries: [{ name: " Cam ", password: PASS_A }] },
			f.deps,
		);
		expect(result.saved).toBe(true);
		expect(result.problems).toEqual([]);
		// Names are kept exactly: a space is a valid SSID byte.
		expect(f.config.hotspot_extra_name_passwords).toEqual([
			{ name: " Cam ", password: PASS_A },
		]);
		expect(result.status.state).toBe("active");
		expect(JSON.stringify(result)).not.toContain(PASS_A);
	});

	test("a list with a problem is refused as a whole", async () => {
		const f = fake();
		f.config.hotspot_extra_name_passwords = [{ name: "Old", password: PASS_B }];
		const result = await setHotspotExtraNames(
			{
				entries: [
					{ name: "Good", password: PASS_A },
					{ name: "Main", password: PASS_A },
				],
			},
			f.deps,
		);
		expect(result.saved).toBe(false);
		expect(result.problems).toEqual([
			{ index: 1, field: "name", reason: "same_as_main" },
		]);
		expect(f.config.hotspot_extra_name_passwords).toEqual([
			{ name: "Old", password: PASS_B },
		]);
	});

	test("an image without the capability stores nothing", async () => {
		const f = fake({ supported: false });
		const result = await setHotspotExtraNames(
			{ entries: [{ name: "Cam", password: PASS_A }] },
			f.deps,
		);
		expect(result.saved).toBe(false);
		expect(result.problems).toEqual([]);
		expect(result.status.supported).toBe(false);
		expect(f.config.hotspot_extra_name_passwords).toBeUndefined();
	});

	test("a failed save leaves the previous list in effect", async () => {
		const f = fake({ aps: [{ ifname: "wlan0", security: "wpa2" }] });
		f.config.hotspot_extra_name_passwords = [{ name: "Old", password: PASS_B }];
		f.state.saveFails = true;
		await expect(
			setHotspotExtraNames(
				{ entries: [{ name: "Cam", password: PASS_A }] },
				f.deps,
			),
		).rejects.toThrow();
		expect(f.config.hotspot_extra_name_passwords).toEqual([
			{ name: "Old", password: PASS_B },
		]);
		await applyHotspotExtraNames(f.deps);
		expect(f.state.file).toBe(`ssid=4f6c64 00:00:00:00:00:00 ${PASS_B}\n`);
	});

	test("an empty list removes the key", async () => {
		const f = fake();
		f.config.hotspot_extra_name_passwords = [{ name: "Old", password: PASS_B }];
		const result = await setHotspotExtraNames({ entries: [] }, f.deps);
		expect(result.saved).toBe(true);
		expect(result.status.state).toBe("off");
		expect("hotspot_extra_name_passwords" in f.config).toBe(false);
	});
});

describe("config key", () => {
	const ENTRY = { name: "Cam", password: PASS_A };

	test("parses, is bounded, and its value never reaches a log record", () => {
		expect(
			runtimeConfigSchema.parse({ hotspot_extra_name_passwords: [ENTRY] })
				.hotspot_extra_name_passwords,
		).toEqual([ENTRY]);
		expect(
			runtimeConfigSchema.safeParse({
				hotspot_extra_name_passwords: Array.from({ length: 5 }, () => ENTRY),
			}).success,
		).toBe(false);
		expect(
			configLogView({ hotspot_extra_name_passwords: [ENTRY] })
				.hotspot_extra_name_passwords,
		).toBe(REDACTED);
	});

	test("refuses a stored entry the file could not carry", () => {
		for (const entry of [
			{ name: "Cam", password: "line-one\nline-two" },
			{ name: "Cam\n", password: PASS_A },
		])
			expect(
				runtimeConfigSchema.safeParse({ hotspot_extra_name_passwords: [entry] })
					.success,
			).toBe(false);
	});

	test("is withheld from the config frames local clients receive", () => {
		expect(isSensitiveKey("hotspot_extra_name_passwords")).toBe(true);
		const frame = publicLocalConfig({
			max_br: 6000,
			hotspot_extra_name_passwords: [ENTRY],
		});
		expect(JSON.stringify(frame)).not.toContain(PASS_A);
		expect(JSON.stringify(frame)).not.toContain("hotspot_extra_name");
	});

	test("hotspotExtraNamePasswords lists each password for the log export", () => {
		expect(
			hotspotExtraNamePasswords({
				hotspot_extra_name_passwords: [ENTRY, { name: "B", password: PASS_A }],
			} as RuntimeConfig),
		).toEqual([PASS_A]);
	});
});
