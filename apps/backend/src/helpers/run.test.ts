import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logger } from "./logger.ts";

import {
	ALLOWED,
	DEFAULT_TIMEOUT_MS,
	RunAbortError,
	RunTimeoutError,
	run,
	runWithStdin,
} from "./run.ts";
import { routineReadTraces } from "./run-trace.ts";

// `sleep`/`bun` are NOT part of the production allowlist (which stays exactly the
// 13 entries defined in run.ts). They are added for the lifetime of THIS suite
// only — so the timeout/abort paths can be exercised against a real sleeping
// child — and removed again in afterAll. The source allowlist is never edited.
const TEST_BINS = ["sleep", "bun"] as const;

beforeAll(() => {
	for (const b of TEST_BINS) ALLOWED.add(b);
});
afterAll(() => {
	for (const b of TEST_BINS) ALLOWED.delete(b);
});

describe("run() timeout + abort (Standard S1)", () => {
	test("DEFAULT_TIMEOUT_MS is 30s", () => {
		expect(DEFAULT_TIMEOUT_MS).toBe(30_000);
	});

	test("a child sleeping past the timeout rejects with RunTimeoutError within budget", async () => {
		const start = Date.now();
		let caught: unknown;
		try {
			await run("sleep", ["10"], { timeout: 150 });
		} catch (err) {
			caught = err;
		}
		const elapsed = Date.now() - start;

		expect(caught).toBeInstanceOf(RunTimeoutError);
		expect((caught as RunTimeoutError).name).toBe("RunTimeoutError");
		expect((caught as RunTimeoutError).cmd).toContain("sleep");
		expect(elapsed).toBeLessThan(3000);
	});

	test("an aborted call cancels and rejects with RunAbortError", async () => {
		const ctrl = new AbortController();
		setTimeout(() => ctrl.abort(), 50);

		let caught: unknown;
		try {
			await run("sleep", ["10"], { timeout: 30_000, signal: ctrl.signal });
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(RunAbortError);
		expect((caught as RunAbortError).name).toBe("RunAbortError");
		expect((caught as RunAbortError).cmd).toContain("sleep");
	});

	test("an already-aborted signal rejects before the child is spawned", async () => {
		const ctrl = new AbortController();
		ctrl.abort();
		await expect(
			run("sleep", ["10"], { signal: ctrl.signal }),
		).rejects.toBeInstanceOf(RunAbortError);
	});

	test("partial stdout is preserved on RunTimeoutError", async () => {
		let caught: unknown;
		try {
			await run(
				"bun",
				["-e", "process.stdout.write('partial-out'); await Bun.sleep(10000);"],
				{ timeout: 1500 },
			);
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(RunTimeoutError);
		expect((caught as RunTimeoutError).partialStdout).toContain("partial-out");
	});

	test("runWithStdin() honours the timeout too", async () => {
		await expect(
			runWithStdin("bun", ["-e", "await Bun.sleep(10000);"], "", {
				timeout: 150,
			}),
		).rejects.toBeInstanceOf(RunTimeoutError);
	});
});

describe("run() normal behaviour (unchanged)", () => {
	test("a successful command resolves with its stdout", async () => {
		const out = await run("bun", ["-e", "process.stdout.write('hello-ok')"]);
		expect(out).toContain("hello-ok");
	});

	test("runWithStdin() feeds stdin and resolves with stdout", async () => {
		const out = await runWithStdin("grep", ["foo"], "foo\nbar\nfoobar\n");
		const lines = out.split("\n").filter((line) => line.length > 0);
		expect(lines).toEqual(["foo", "foobar"]);
	});

	test("runWithStdin() stdin can be opened by path, not only read", async () => {
		// A child that opens /dev/stdin by path (tailscale's `file:/dev/stdin`)
		// gets ENXIO when stdin is a socket, which `stdin: "pipe"` gives in Bun.
		// It also must not be a disk file: the fd's target is an in-memory file.
		const script = [
			"const fs = require('node:fs');",
			"const target = fs.readlinkSync('/proc/self/fd/0');",
			"const text = fs.readFileSync('/dev/stdin', 'utf8');",
			"process.stdout.write(JSON.stringify({ target, text }));",
		].join(" ");
		const out = JSON.parse(
			await runWithStdin("bun", ["-e", script], "s3cret-in"),
		);
		expect(out.text).toBe("s3cret-in");
		expect(out.target).not.toMatch(/^socket:/);
		expect(out.target).toMatch(/^\/memfd:|\(deleted\)$|^pipe:/);
	});

	test("a non-zero exit rejects with the code attached", async () => {
		let caught: unknown;
		try {
			await run("bun", ["-e", "process.exit(3)"]);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code: number }).code).toBe(3);
	});
});

describe("allowlist enforcement (unchanged)", () => {
	test("run() rejects a non-allowlisted binary", async () => {
		await expect(run("cat", ["/etc/hostname"])).rejects.toThrow(
			"binary not allowlisted: cat",
		);
	});

	test("runWithStdin() rejects a non-allowlisted binary", async () => {
		await expect(runWithStdin("cat", [], "x")).rejects.toThrow(
			"binary not allowlisted: cat",
		);
	});
});

describe("run() trace lines for routine network reads", () => {
	// A stand-in `ip` first on PATH: prints a rule table, or fails while the
	// marker file exists. Tracing is decided from bin + argv, so the stand-in
	// exercises the real classification and logging path.
	let dir = "";
	let failMarker = "";
	let savedPath: string | undefined;
	let debug: ReturnType<typeof spyOn>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "run-trace-"));
		failMarker = join(dir, "fail");
		const ip = join(dir, "ip");
		writeFileSync(
			ip,
			`#!/bin/sh\nif [ -e "${failMarker}" ]; then echo boom >&2; exit 2; fi\necho "0: from all lookup local"\n`,
		);
		chmodSync(ip, 0o755);
		savedPath = process.env.PATH;
		process.env.PATH = `${dir}:${savedPath ?? ""}`;
		routineReadTraces.reset();
		debug = spyOn(logger, "debug").mockImplementation(() => logger);
	});

	afterEach(() => {
		debug.mockRestore();
		process.env.PATH = savedPath;
		routineReadTraces.reset();
		rmSync(dir, { recursive: true, force: true });
	});

	const traces = (line: string) =>
		debug.mock.calls.filter((c: unknown[]) => c[0] === line).length;

	test("a polled read is traced on its first run only", async () => {
		for (let i = 0; i < 5; i++) {
			expect(await run("ip", ["rule", "show"])).toContain("lookup local");
		}
		expect(traces("run: ip rule show")).toBe(1);
	});

	test("a change is traced on every run", async () => {
		for (let i = 0; i < 3; i++) {
			await run("ip", ["rule", "add", "fwmark", "0x1", "table", "100"]);
		}
		expect(traces("run: ip rule add fwmark 0x1 table 100")).toBe(3);
	});

	test("a failing polled read names itself in its error, and the next run is traced", async () => {
		await run("ip", ["rule", "show"]);
		await run("ip", ["rule", "show"]);
		expect(traces("run: ip rule show")).toBe(1);

		// Nothing is logged after the fact: the failure's own error says which
		// command it was, and a line written once the call has returned would
		// land after its caller may already have moved on.
		writeFileSync(failMarker, "");
		await expect(run("ip", ["rule", "show"])).rejects.toThrow(
			"Command failed: ip rule show",
		);
		expect(traces("run: ip rule show")).toBe(1);

		rmSync(failMarker);
		await run("ip", ["rule", "show"]);
		expect(traces("run: ip rule show")).toBe(2);
		await run("ip", ["rule", "show"]);
		expect(traces("run: ip rule show")).toBe(2);
	});

	test("a read cancelled before it started leaves its first real run traced", async () => {
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(
			run("ip", ["rule", "show"], { signal: cancelled.signal }),
		).rejects.toBeInstanceOf(Error);
		const before = traces("run: ip rule show");
		await run("ip", ["rule", "show"]);
		expect(traces("run: ip rule show")).toBe(before + 1);
	});

	test("quiet still skips the trace entirely", async () => {
		await run("ip", ["rule", "show"], { quiet: true });
		expect(traces("run: ip rule show")).toBe(0);
	});
});
