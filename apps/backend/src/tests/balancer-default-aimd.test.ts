import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	DEVICE_DEFAULT_BALANCER,
	migrateAdaptiveBalancer,
	RUNTIME_CONFIG_DEFAULTS,
} from "../helpers/config-schemas.ts";
import {
	getConfig,
	getConfigFilePath,
	loadConfig,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";

// `aimd` is the device default from image 8.1. `adaptive`, the earlier default,
// can sit at the bitrate floor after a link cut; `aimd` drops on the cut and
// climbs back. Every box already stores `adaptive` because the default was
// written on save, so a one-time move takes a stored `adaptive` to `aimd`, and a
// marker keeps an operator's later explicit `adaptive`.

const HASH = `$2b$10$${"a".repeat(53)}`;

describe("aimd is the device default balancer", () => {
	test("the runtime default and the request fallback are both aimd", () => {
		expect(DEVICE_DEFAULT_BALANCER).toBe("aimd");
		expect(RUNTIME_CONFIG_DEFAULTS.balancer).toBe("aimd");
	});
});

describe("migrateAdaptiveBalancer is pure and runs once", () => {
	test("a stored adaptive becomes aimd and records the marker", () => {
		expect(migrateAdaptiveBalancer({ balancer: "adaptive" })).toEqual({
			balancer: "aimd",
			balancer_aimd_migrated: true,
		});
	});

	test("another explicit balancer is untouched; only the marker is added", () => {
		expect(migrateAdaptiveBalancer({ balancer: "fixed" })).toEqual({
			balancer: "fixed",
			balancer_aimd_migrated: true,
		});
		expect(migrateAdaptiveBalancer({ balancer: "aimd" })).toEqual({
			balancer: "aimd",
			balancer_aimd_migrated: true,
		});
	});

	test("an absent balancer stays absent", () => {
		const out = migrateAdaptiveBalancer({ max_br: 6000 });
		expect(out).toEqual({ max_br: 6000, balancer_aimd_migrated: true });
		expect("balancer" in out).toBe(false);
	});

	test("after the marker, an explicit adaptive is kept", () => {
		const chosen = {
			balancer: "adaptive",
			balancer_aimd_migrated: true,
		} as const;
		expect(migrateAdaptiveBalancer(chosen)).toBe(chosen);
	});

	test("running it twice changes nothing more", () => {
		const once = migrateAdaptiveBalancer({
			balancer: "adaptive",
			max_br: 6000,
		});
		expect(migrateAdaptiveBalancer(once)).toEqual(once);
	});

	test("the input object is not mutated", () => {
		const input = { balancer: "adaptive" } as const;
		migrateAdaptiveBalancer(input);
		expect(input).toEqual({ balancer: "adaptive" });
	});
});

describe("loadConfig moves a stored adaptive to aimd once", () => {
	let dir: string;
	let file: string;
	let previous: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "balancer-default-"));
		file = join(dir, "config.json");
		previous = getConfigFilePath();
		setConfigFilePath(file);
	});

	afterEach(() => {
		setConfigFilePath(previous);
		rmSync(dir, { recursive: true, force: true });
	});

	const onDisk = () => JSON.parse(readFileSync(file, "utf8"));

	test("a stored adaptive loads as aimd and is written back with the marker", async () => {
		writeFileSync(
			file,
			JSON.stringify({
				balancer: "adaptive",
				max_br: 6000,
				password_hash: HASH,
			}),
		);
		await loadConfig();
		expect(getConfig().balancer).toBe("aimd");
		expect(getConfig().balancer_aimd_migrated).toBe(true);
		const saved = onDisk();
		expect(saved.balancer).toBe("aimd");
		expect(saved.balancer_aimd_migrated).toBe(true);
		expect(saved.max_br).toBe(6000);
		// The load-time write keeps the credentials the file held.
		expect(saved.password_hash).toBe(HASH);
	});

	test("the load-time write changes only the two balancer keys in the file", async () => {
		// Fields a load normalizes in memory (a derived source, defaults, a
		// clamped latency) and a key this version does not know must reach disk
		// as they were read, so a rollback finds its own file.
		const stored = {
			balancer: "adaptive",
			pipeline: "hdmi",
			srt_latency: 1000,
			future_setting: { kept: true },
			password_hash: HASH,
		};
		writeFileSync(file, JSON.stringify(stored));
		await loadConfig();
		expect(onDisk()).toEqual({
			...stored,
			balancer: "aimd",
			balancer_aimd_migrated: true,
		});
	});

	test("adaptive chosen after the move survives a save and a reload", async () => {
		writeFileSync(file, JSON.stringify({ balancer: "adaptive" }));
		await loadConfig();
		expect(getConfig().balancer).toBe("aimd");

		getConfig().balancer = "adaptive";
		saveConfig();
		await loadConfig();
		expect(getConfig().balancer).toBe("adaptive");
		expect(onDisk().balancer).toBe("adaptive");
		expect(onDisk().balancer_aimd_migrated).toBe(true);
	});

	test("a box on fixed keeps fixed and its file is not rewritten at load", async () => {
		const bytes = JSON.stringify({ balancer: "fixed", max_br: 6000 });
		writeFileSync(file, bytes);
		await loadConfig();
		expect(getConfig().balancer).toBe("fixed");
		expect(readFileSync(file, "utf8")).toBe(bytes);
		// The marker still reaches disk with the next ordinary save.
		saveConfig();
		expect(onDisk().balancer).toBe("fixed");
		expect(onDisk().balancer_aimd_migrated).toBe(true);
	});

	test("a box with no stored balancer gets aimd from the defaults", async () => {
		writeFileSync(file, JSON.stringify({ max_br: 6000 }));
		await loadConfig();
		expect(getConfig().balancer).toBe("aimd");
	});

	test("a first boot without config.json loads aimd and writes nothing", async () => {
		await loadConfig();
		expect(getConfig().balancer).toBe("aimd");
		expect(existsSync(file)).toBe(false);
	});
});
