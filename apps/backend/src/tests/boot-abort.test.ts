import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { abortBoot, type BootGuardLogger } from "../helpers/boot-guard.ts";
import {
	isBootDegraded,
	resetBootReadiness,
} from "../modules/system/readiness.ts";

function recordingLogger(lines: string[]): BootGuardLogger {
	return {
		info: () => {},
		error: (message) => {
			lines.push(message);
		},
	};
}

describe("abortBoot: a critical init that boot did not wait for", () => {
	test("logs it as a critical failure and raises the original error", () => {
		resetBootReadiness();
		const lines: string[] = [];
		const raised: Error[] = [];
		const failure = new Error("modem discovery failed");

		abortBoot("modem-update-loop", failure, {
			logger: recordingLogger(lines),
			raise: (error) => raised.push(error),
		});

		expect(lines).toEqual([
			'boot: CRITICAL init "modem-update-loop" failed; aborting boot',
		]);
		expect(raised).toEqual([failure]);
		expect(raised[0]).toBe(failure);
		// An abort, not a readiness flag.
		expect(isBootDegraded()).toBe(false);
	});

	test("raises an Error for a failure that is not one", () => {
		const raised: Error[] = [];
		abortBoot("modem-update-loop", "no reason given", {
			logger: recordingLogger([]),
			raise: (error) => raised.push(error),
		});
		expect(raised).toHaveLength(1);
		expect(raised[0]).toBeInstanceOf(Error);
		expect(raised[0]?.message).toBe("no reason given");
	});

	test("ends a real process with a failure exit code", async () => {
		const probe = Bun.spawn(
			[
				process.execPath,
				fileURLToPath(
					new URL("./helpers/boot-abort-probe.ts", import.meta.url),
				),
			],
			{
				env: { ...process.env, NODE_ENV: "development", NOTIFY_SOCKET: "" },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 8_000,
				killSignal: "SIGKILL",
			},
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			probe.exited,
			new Response(probe.stdout).text(),
			new Response(probe.stderr).text(),
		]);

		expect(stdout).not.toContain("STILL RUNNING");
		expect(stderr).toContain("injected start failure");
		expect(exitCode).toBe(1);
	}, 15_000);
});
