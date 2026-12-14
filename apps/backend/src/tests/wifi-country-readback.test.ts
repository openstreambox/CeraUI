import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { logger } from "../helpers/logger.ts";
import * as configModule from "../modules/config.ts";
import {
	applyPersistedCountry,
	readBackRegulatoryDomain,
	regulatoryDomainMatches,
	resetRegdomainStateForTest,
	setRegdomainReadbackForTest,
	setRegdomainRunner,
} from "../modules/wifi/regdomain.ts";
import * as wifiModule from "../modules/wifi/wifi.ts";
import {
	setWifiCountry,
	wifiCountryOutcome,
} from "../modules/wifi/wifi-country.ts";
import * as configBroadcast from "../rpc/config-broadcast.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "wifi");
const IW_REG_GET_ES = readFileSync(join(FIXTURES, "iw-reg-get-es.txt"), "utf8");
const IW_REG_GET_WORLD = readFileSync(
	join(FIXTURES, "iw-reg-get-world.txt"),
	"utf8",
);

/** A kernel whose `iw reg get` answers from `dumps` in turn, then repeats the last. */
function kernel(...dumps: string[]) {
	const calls: string[][] = [];
	setRegdomainRunner(async (_bin, args) => {
		calls.push(args);
		if (args[0] !== "reg" || args[1] !== "get") return "";
		const reads = calls.filter((a) => a[0] === "reg" && a[1] === "get");
		return dumps[Math.min(reads.length, dumps.length) - 1] ?? "";
	});
	return {
		calls,
		reads: () => calls.filter((a) => a[0] === "reg" && a[1] === "get").length,
	};
}

beforeEach(() => {
	resetRegdomainStateForTest();
	setRegdomainReadbackForTest({ attempts: 4, intervalMs: 1 });
});

afterEach(() => {
	resetRegdomainStateForTest();
});

describe("reading the regulatory domain back after `iw reg set`", () => {
	test("waits for the kernel to report the new country", async () => {
		const k = kernel(IW_REG_GET_WORLD, IW_REG_GET_ES);
		expect(await readBackRegulatoryDomain("es")).toBe("ES");
		expect(k.reads()).toBe(2);
	});

	test("reports the domain the kernel kept when it ignored the change", async () => {
		const k = kernel(IW_REG_GET_WORLD);
		expect(await readBackRegulatoryDomain("ES")).toBe("00");
		expect(k.reads()).toBe(4);
	});

	test("an unreadable domain stays unknown", async () => {
		setRegdomainRunner(async () => {
			throw new Error("nl80211 not found");
		});
		expect(await readBackRegulatoryDomain("ES")).toBeUndefined();
	});

	test("a stalled `iw reg get` cannot hold the poll past its deadline", async () => {
		setRegdomainReadbackForTest({ attempts: 5, intervalMs: 1, deadlineMs: 40 });
		setRegdomainRunner(async (_bin, args) =>
			args[0] === "reg" && args[1] === "get"
				? new Promise<string>(() => {})
				: "",
		);
		const started = Date.now();
		expect(await readBackRegulatoryDomain("ES")).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(1_000);
	}, 3_000);

	test("matching ignores case and treats an unreadable domain as no mismatch", () => {
		expect(regulatoryDomainMatches("es", "ES")).toBe(true);
		expect(regulatoryDomainMatches("00", "00")).toBe(true);
		expect(regulatoryDomainMatches("ES", undefined)).toBe(true);
		expect(regulatoryDomainMatches("ES", "00")).toBe(false);
		expect(regulatoryDomainMatches("US", "ES")).toBe(false);
	});
});

describe("country change outcome", () => {
	test("a set the kernel ignored is reported as failed, with the domain it kept", () => {
		expect(wifiCountryOutcome("ES", true, "00")).toEqual({
			success: false,
			applied: "ES",
			effective: "00",
			error: "apply_failed",
		});
	});

	test("a set the kernel honoured succeeds", () => {
		expect(wifiCountryOutcome("ES", true, "ES")).toEqual({
			success: true,
			applied: "ES",
			effective: "ES",
		});
		expect(wifiCountryOutcome(undefined, true, "00")).toEqual({
			success: true,
			effective: "00",
		});
	});

	test("an unreadable domain keeps the command's own result", () => {
		expect(wifiCountryOutcome("ES", true, undefined)).toEqual({
			success: true,
			applied: "ES",
		});
		expect(wifiCountryOutcome("ES", false, undefined)).toEqual({
			success: false,
			applied: "ES",
			error: "apply_failed",
		});
	});
});

describe("boot apply of the persisted country", () => {
	test("warns when the kernel keeps another domain", async () => {
		kernel(IW_REG_GET_WORLD);
		const warn = spyOn(logger, "warn");
		try {
			await applyPersistedCountry("ES");
			expect(
				warn.mock.calls.some(([line]) =>
					String(line).includes("kept regulatory domain 00 instead of ES"),
				),
			).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	test("stays quiet when the kernel follows", async () => {
		kernel(IW_REG_GET_ES);
		const warn = spyOn(logger, "warn");
		try {
			await applyPersistedCountry("ES");
			expect(
				warn.mock.calls.some(([line]) =>
					String(line).includes("kept regulatory domain"),
				),
			).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("the country setter", () => {
	test("a final read that fails still reports the domain the readback saw", async () => {
		const spies = [
			spyOn(configModule, "saveConfig").mockImplementation(() => {}),
			spyOn(configBroadcast, "broadcastConfig").mockImplementation(() => {}),
			spyOn(wifiModule, "broadcastWifiState").mockImplementation(() => {}),
		];
		let reads = 0;
		setRegdomainRunner(async (_bin, args) => {
			if (args[0] !== "reg" || args[1] !== "get") return "";
			reads++;
			// The readback sees the kept world domain; the last read fails.
			if (reads > 4) throw new Error("nl80211 busy");
			return IW_REG_GET_WORLD;
		});
		try {
			expect(await setWifiCountry("ES")).toEqual({
				success: false,
				applied: "ES",
				effective: "00",
				error: "apply_failed",
			});
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});
