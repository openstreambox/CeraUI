import { describe, expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as spawnPolicy from "../helpers/spawn-policy.ts";
import { withDeviceType } from "../modules/system/device-detection.ts";
import * as updates from "../modules/system/software-updates.ts";
import { stopPackageInstallUnitForStream } from "../modules/system/update-orchestrator/stream-abort.ts";
import {
	loadUpdateSettings,
	saveUpdateSettings,
} from "../modules/system/update-settings.ts";
import { rankTransports } from "../modules/system/update-transport/core.ts";
import { UpdateTransferError } from "../modules/system/update-transport/pin.ts";
import { aptEntryHarness } from "./helpers/apt-transport-entry-harness.ts";
import { FETCH_FAILURE, sample } from "./helpers/apt-transport-fixture.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";

useSessionOwnerForFile();

const RANKED = [sample("eth0", "ethernet", 6), sample("wlan0", "wifi", 4)];
const { t, install } = aptEntryHarness();

test("install fetches under the pin with failover, then launches the unit unpinned", async () => {
	// Given the IPv6 archive fetch cannot connect.
	let fetches = 0;
	t.download = async () =>
		++fetches === 1
			? FETCH_FAILURE
			: { exitCode: 0, stdout: "Get:1 x\n", stderr: "" };
	await withDeviceType("real", async () => {
		const { h, launches, run } = await install(RANKED);
		await using _h = h;
		// When the install continuation runs.
		await run();
		// Then every apt-get ran pinned, the fetch moved to IPv4, and the unit launched after teardown.
		const fetched = t.commands.filter(({ argv }) => argv[1] === "-d");
		expect(fetched.map(({ argv }) => argv.at(-1))).toEqual([
			"Acquire::ForceIPv6=true",
			"Acquire::ForceIPv4=true",
		]);
		expect(t.commands.every(({ pinned }) => pinned)).toBe(true);
		expect(launches).toEqual([false]);
	});
});

test("install whose every pair fails to fetch ends on the existing failed-transaction path", async () => {
	// Given both pairs fail to fetch archives.
	t.download = async () => FETCH_FAILURE;
	await withDeviceType("real", async () => {
		const { h, launches, run } = await install(RANKED);
		await using _h = h;
		// When the install continuation runs.
		await run();
		// Then the unit never launched and apt's own failure is the recorded reason.
		expect(launches).toEqual([]);
		expect(updates.getUpdateState()).toMatchObject({
			kind: "failed",
			reason: FETCH_FAILURE.stderr.trim(),
		});
	});
});

test("install with no healthy pair refuses with the existing reason and fetches nothing", async () => {
	await withDeviceType("real", async () => {
		// Given only a captive pair.
		const { h, launches, run } = await install([
			sample("eth0", "ethernet", 4, "captive-http"),
		]);
		await using _h = h;
		// When the install continuation runs.
		await run();
		// Then the existing captive refusal stands and nothing was fetched or launched.
		expect(updates.getUpdateState()).toMatchObject({
			kind: "failed",
			reason: "A captive portal prevented the software update.",
		});
		expect(t.commands.some(({ argv }) => argv[1] === "-d")).toBe(false);
		expect(launches).toEqual([]);
	});
});

test("a stream start during the pinned fetch aborts it, releases the rule and launches nothing", async () => {
	const fetching = Promise.withResolvers<void>();
	t.download = (signal) => {
		fetching.resolve();
		return new Promise((resolve) =>
			signal?.addEventListener("abort", () =>
				resolve({ exitCode: 0, stdout: "", stderr: "" }),
			),
		);
	};
	await withDeviceType("real", async () => {
		// Given the install is fetching under the pin.
		const { h, pins, launches, run } = await install(RANKED);
		await using _h = h;
		const pending = run();
		await fetching.promise;
		expect(pins.active()).toBe(true);
		spyOn(spawnPolicy, "spawnWithTimeout").mockResolvedValue({
			exitCode: 0,
			stdout: "",
			stderr: "",
		});
		// When the orchestrator stops the package install for an admitted stream.
		await stopPackageInstallUnitForStream();
		await pending;
		// Then the rule is gone and the unit never launched.
		expect(pins.active()).toBe(false);
		expect(launches).toEqual([]);
		expect(updates.isUpdating()).toBe(false);
	});
});

describe("an install while packages may not use cellular", () => {
	const MODEM = sample("wwan0", "cellular", 4, "clear", true);
	const DEAD_WIFI = sample("wlan0", "wifi", 4, "blocked");
	const packagesOverCellular = (allowed: boolean) =>
		writeFile(
			join(t.dir, "settings.json"),
			JSON.stringify({ allowPackagesOverCellular: allowed }),
		);
	const fetches = () => t.commands.filter(({ argv }) => argv[1] === "-d");

	// The offline Wi-Fi is joined, so "only metered uplinks remain" is false and
	// the orchestrator starts the install.
	test.each([
		["ready", false],
		["on hold after a dropped transfer", true],
	] as const)("never fetches over a modem that is %s", async (_state, held) => {
		await withDeviceType("real", async () => {
			// Given an offline Wi-Fi, a working modem and the switch off.
			await packagesOverCellular(false);
			const { h, pins, launches, run } = await install([DEAD_WIFI, MODEM]);
			await using _h = h;
			if (held)
				await pins.pin
					.run("apt", rankTransports([MODEM]), async () => {
						throw new UpdateTransferError("blocked");
					})
					.catch(() => undefined);
			expect(pins.pin.unhealthyUntil("wwan0", 4) !== undefined).toBe(held);
			// When the install continuation runs.
			await run();
			// Then it ends as it does without a modem, and nothing was fetched.
			expect(fetches()).toEqual([]);
			expect(launches).toEqual([]);
			expect(updates.getUpdateState()).toMatchObject({
				kind: "failed",
				reason: "The software repositories are unreachable.",
			});
		});
	});

	test("does not move a cut Wi-Fi download to the modem", async () => {
		t.download = async () => FETCH_FAILURE;
		await withDeviceType("real", async () => {
			// Given a working Wi-Fi, a working modem and the switch off.
			await packagesOverCellular(false);
			const { h, launches, run } = await install([
				sample("wlan0", "wifi", 4),
				MODEM,
			]);
			await using _h = h;
			// When the Wi-Fi drops during the download.
			await run();
			// Then the Wi-Fi was the only link tried.
			expect(fetches()).toHaveLength(1);
			expect(launches).toEqual([]);
			expect(updates.getUpdateState()).toMatchObject({
				kind: "failed",
				reason: FETCH_FAILURE.stderr.trim(),
			});
		});
	});

	test.each([true, null])(
		"a revoked download cannot fail over to a link with metered=%p",
		async (metered) => {
			await withDeviceType("real", async () => {
				const prefs = await loadUpdateSettings();
				saveUpdateSettings({ ...prefs, allowPackagesOverCellular: true });
				const { h, pins, launches, run } = await install([
					sample("wlan0", "wifi", 6),
					sample("wwan0", "cellular", 4, "clear", metered),
				]);
				await using _h = h;
				t.download = async () => {
					saveUpdateSettings({ ...prefs, allowPackagesOverCellular: false });
					return FETCH_FAILURE;
				};
				await run();
				expect(fetches()).toHaveLength(1);
				expect(pins.calls.some((line) => line.includes("dev wwan0"))).toBe(
					false,
				);
				expect(launches).toEqual([]);
			});
		},
	);

	test("reads settings it cannot parse as no permission", async () => {
		await withDeviceType("real", async () => {
			await writeFile(join(t.dir, "settings.json"), "{");
			const { h, launches, run } = await install([DEAD_WIFI, MODEM]);
			await using _h = h;
			await run();
			expect(fetches()).toEqual([]);
			expect(launches).toEqual([]);
		});
	});

	test("uses the modem on hold once packages may use cellular", async () => {
		await withDeviceType("real", async () => {
			// Given the same links and a held modem, with the switch on.
			await packagesOverCellular(true);
			const { h, pins, launches, run } = await install([DEAD_WIFI, MODEM]);
			await using _h = h;
			await pins.pin
				.run("apt", rankTransports([MODEM]), async () => {
					throw new UpdateTransferError("blocked");
				})
				.catch(() => undefined);
			// When the install continuation runs; Then it fetches and launches.
			await run();
			expect(fetches()).toHaveLength(1);
			expect(launches).toEqual([false]);
		});
	});
});
