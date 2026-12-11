import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnWithTimeoutResult } from "../helpers/bounded-spawn.ts";
import { setUpdateReleaseReaderForTest } from "../modules/system/board-update-admission.ts";
import type { OsStageControlLease } from "../modules/system/update-orchestrator/os-stage-control-lease.ts";
import {
	disarmOsActivation,
	rewindManifestSerial,
} from "../modules/system/update-orchestrator/os-take-back.ts";

const IDLE = "ActiveState=inactive\nJob=\n";
const BUSY = "ActiveState=activating\nJob=42\n";

function lease(held: () => boolean): OsStageControlLease {
	return { held, async [Symbol.asyncDispose]() {} } as OsStageControlLease;
}

function runner(
	show: string,
	onProbe: () => void = () => {},
): {
	run: typeof import("../helpers/spawn-policy.ts").spawnWithTimeout;
	calls: string[][];
} {
	const calls: string[][] = [];
	const run = async (argv: string[]): Promise<SpawnWithTimeoutResult> => {
		calls.push(argv);
		if (argv[1] === "show") onProbe();
		return { exitCode: 0, stdout: argv[1] === "show" ? show : "", stderr: "" };
	};
	return { run, calls };
}
const starts = (calls: string[][]) =>
	calls.filter((argv) => argv[1] === "start");

beforeEach(() => setUpdateReleaseReaderForTest(() => ""));
afterEach(() => setUpdateReleaseReaderForTest(null));

describe("disarming a waiting activation", () => {
	test("starts the disarm once the arm unit is settled", async () => {
		const { run, calls } = runner(IDLE);
		await disarmOsActivation(
			lease(() => true),
			run,
			async () => false,
		);
		expect(starts(calls)).toEqual([
			["systemctl", "start", "ceralive-rauc-arm@take-back.service"],
		]);
	});

	test("an arm from outside that lands after the disarm is not reported as disarmed", async () => {
		// The operator's own arm takes only the helper's lock, so both probes can
		// see an idle unit while the marker is back.
		const { run, calls } = runner(IDLE);
		await expect(
			disarmOsActivation(
				lease(() => true),
				run,
				async () => true,
			),
		).rejects.toMatchObject({ reason: "activation_arm_unsettled" });
		expect(starts(calls)).toHaveLength(1);
	});

	test("refuses while an earlier arm is still running", async () => {
		const { run, calls } = runner(BUSY);
		await expect(
			disarmOsActivation(
				lease(() => true),
				run,
			),
		).rejects.toThrow();
		expect(starts(calls)).toEqual([]);
	});

	test("does not start the disarm when CONTROL is lost during the probe", async () => {
		let held = true;
		const { run, calls } = runner(IDLE, () => {
			held = false;
		});
		await expect(
			disarmOsActivation(
				lease(() => held),
				run,
			),
		).rejects.toThrow();
		expect(starts(calls)).toEqual([]);
	});
});

describe("rewinding the manifest serial", () => {
	let dir = "";
	const record = {
		schema: 1,
		channel: "stable",
		version: "7.1.1",
		stagedAt: 1_000,
		serial: 9,
		origin: "owner",
	} as const;
	const file = () => join(dir, "manifest-serial.stable");

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ceraui-os-rewind-"));
		writeFileSync(file(), "9\n");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("moves the serial one below the taken-back manifest", async () => {
		await rewindManifestSerial(
			record,
			async () => 9,
			dir,
			() => true,
		);
		expect(readFileSync(file(), "utf8")).toBe("8\n");
	});

	test("writes nothing once CONTROL was lost during the read", async () => {
		await expect(
			rewindManifestSerial(
				record,
				async () => 9,
				dir,
				() => false,
			),
		).rejects.toThrow();
		expect(readFileSync(file(), "utf8")).toBe("9\n");
	});
});
