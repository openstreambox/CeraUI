import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setupConfigSchema } from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import { superviseForwardListener } from "../modules/ingest/srt-forward.ts";
import { forwardUrls } from "../modules/ingest/srt-forward-core.ts";

test("listener failures retry with bounded backoff, prove idle after cleanup, and stop cancels retry", async () => {
	const states: unknown[] = [],
		delays: number[] = [];
	let attempts = 0;
	const supervisor = superviseForwardListener({
		report: (s) => states.push(s),
		attempt: async () => {
			attempts++;
			throw Error("bind unavailable");
		},
		schedule: (fn, delay) => {
			delays.push(delay);
			return setTimeout(fn, 0);
		},
	});
	await supervisor.ready;
	while (attempts < 8) await Bun.sleep(1);
	await supervisor.stop();
	expect(delays.slice(0, 7)).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000]);
	expect(states.at(-1)).toBe(false);
	const stopped = attempts;
	await Bun.sleep(5);
	expect(attempts).toBe(stopped);
});

test("listener restarts log a fixed reason token and the delay, never raw error text", async () => {
	const info = spyOn(logger, "info").mockImplementation(() => logger);
	const warn = spyOn(logger, "warn").mockImplementation(() => logger);
	let attempts = 0;
	const outcomes: Array<() => Promise<string | undefined>> = [
		async () => "input_disconnected",
		async () => {
			throw Error("getaddrinfo ENOTFOUND relay.example.net");
		},
		async () => {
			// Token-shaped, but not a code this module owns: a host or stream ID.
			throw Error("StudioRelay7");
		},
		async () => {
			throw Error("receiver_changed");
		},
		async () => undefined,
	];
	try {
		const supervisor = superviseForwardListener({
			report: () => {},
			attempt: () =>
				outcomes[Math.min(attempts++, 4)]?.() ?? Promise.resolve(undefined),
			schedule: (fn) => setTimeout(fn, 0),
		});
		while (attempts < 6) await Bun.sleep(1);
		await supervisor.stop();
		expect(info.mock.calls.map((c) => c[0]).slice(0, 1)).toEqual([
			"SRT forwarding listener restarting in 250 ms: input_disconnected",
		]);
		expect(warn.mock.calls.map((c) => c[0]).slice(0, 3)).toEqual([
			"SRT forwarding listener restarting in 500 ms: attempt_failed",
			"SRT forwarding listener restarting in 1000 ms: attempt_failed",
			"SRT forwarding listener restarting in 2000 ms: receiver_changed",
		]);
		expect(info.mock.calls.map((c) => c[0])).toContain(
			"SRT forwarding listener restarting in 4000 ms: attempt_ended",
		);
		const all = [...info.mock.calls, ...warn.mock.calls].map((c) =>
			String(c[0]),
		);
		expect(all.some((m) => /example|StudioRelay7/.test(m))).toBe(false);
	} finally {
		info.mockRestore();
		warn.mockRestore();
	}
});

test("invalid forwarding config cannot fail backend setup; defaults generate a strong secret", () => {
	const valid = setupConfigSchema.parse({
		hw: "rk3588",
		srt_forward: { host: "192.168.4.1" },
	});
	expect(valid.srt_forward?.passphrase.length).toBeGreaterThanOrEqual(16);
	expect(valid.srt_forward?.maxbw).toBeGreaterThan(0);
	const invalid = setupConfigSchema.parse({
		hw: "rk3588",
		srt_forward: { host: "0.0.0.0", passphrase: "short" },
	});
	expect(invalid.srt_forward).toBeUndefined();
});

test("ingest startup never name-signals an unowned surviving sender", () => {
	const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
	expect(main).not.toContain('killall(["srtla_send"])');
	expect(main).toContain('await guardNonCritical("srt-ingest"');
});

import { runForwardAttempt } from "../modules/ingest/srt-forward.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import { setup } from "../modules/setup.ts";
import * as leases from "../modules/streaming/adapter-leases.ts";
import {
	currentLifecycleHolder,
	resetLifecycleInterlock,
	startedStreamCount,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { srtlaSendExec } from "../modules/streaming/streamloop/exec-paths.ts";
import {
	getStreamingProcesses,
	stopAll,
} from "../modules/streaming/streamloop/process-runner.ts";
import {
	CarryingTracker,
	carryingTracker,
	getCarryingLiveness,
} from "../modules/system/carrying.ts";

test.each([
	"accepted",
	"refused",
	"listener exit",
	"stderr end",
	"overflow",
	"spawn failure",
	"selection change",
	"shutdown failure",
	"legacy empty refresh",
	"capable empty refresh",
	"owed reload",
	"writer repair",
	"ips unreadable",
	"token-shaped error",
	"no uplink",
	"stop during readiness",
])("production wiring recovers: %s", async (scenario) => {
	const tracker = new CarryingTracker();
	const session = spyOn(carryingTracker, "session").mockImplementation(
		tracker.session.bind(tracker),
	);
	const read = spyOn(carryingTracker, "read").mockImplementation(
		tracker.read.bind(tracker),
	);
	const info = spyOn(logger, "info");
	const logged = () => info.mock.calls.map((c) => String(c[0]));
	// The attempt hands the supervisor a fixed token; raw errors never reach it.
	const reasons: Record<string, string> = {
		refused: "start_failed:stream_or_update_busy",
		"listener exit": "listener_exited",
		"stderr end": "status_ended",
		overflow: "status_overflow",
		"selection change": "start_failed:receiver_changed",
		"ips unreadable": "start_failed",
		"token-shaped error": "start_failed",
		"no uplink": "start_failed:no_available_network_connections",
		"legacy empty refresh": "bond_refresh_failed",
		accepted: "sender_exited",
	};
	const previous = setup.srt_forward;
	setup.srt_forward = {
		host: "127.0.0.1",
		port: 19401,
		passphrase: "test-only-secret",
		maxbw: 2500000,
	};
	const abort = new AbortController();
	let stderr!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			stderr = c;
		},
	});
	let exit!: (code: number) => void;
	let stopped = 0;
	const signals: string[] = [];
	let refresh: (() => void | Promise<void>) | undefined;
	let republished: ((changed: boolean) => void) | undefined;
	let empty = scenario === "no uplink";
	let changedNext: boolean | undefined;
	let writeFails = false;
	const fakeProc = {
		pid: 4242,
		exitCode: null,
		signalCode: null,
		kill: (signal: string) => {
			signals.push(signal);
			if (signal === "SIGTERM") exit(0);
		},
		exited: new Promise<number>((r) => {
			exit = r;
		}),
		stdout: new ReadableStream({
			start(c) {
				c.close();
			},
		}),
		stderr: stream,
	};
	let sender: { exitListeners: Array<() => void> } | undefined;
	let spawned = 0;
	let ready!: () => void;
	const readiness = new Promise<void>((r) => {
		ready = r;
	});
	let telemetryOptions: unknown;
	// A start that fails after publication releases the adapters it held.
	const released = spyOn(leases, "closeAdapterLeases");
	const deps: Parameters<typeof runForwardAttempt>[1] = {
		getConfig: () => ({
			srtla_addr: "127.0.0.1",
			srtla_port: 19403,
			srt_streamid: "test",
		}),
		getRelays: () => ({}),
		resolveSrtla: async () => {
			// A dependency error shaped like a token can still be a private name.
			if (scenario === "token-shaped error") throw Error("StudioRelay7");
			return "127.0.0.1";
		},
		prepareSrtlaIpAddresses: async (_address, _deps, purpose = "launch") => {
			if (empty && purpose === "launch")
				throw Error("no_available_network_connections");
			return (
				writeFails
					? { ok: false, reason: "ips_write_failed", changed: false }
					: { ok: true, changed: changedNext ?? empty }
			) as never;
		},
		resolveBindMapArgs: async () =>
			scenario === "capable empty refresh" ? ["--allow-empty-bond"] : [],
		spawnForwardLoop: () => {
			spawned++;
			sender = { exitListeners: [] };
			return { ...sender, proc: fakeProc } as never;
		},
		onNetworkInterfacesChange: (listener) => {
			refresh = listener;
			return () => {
				refresh = undefined;
			};
		},
		onBondRepublished: (listener) => {
			republished = listener;
			return () => {
				republished = undefined;
			};
		},
		startLinkTelemetry: (_stats, _ips, options) => {
			telemetryOptions = options;
		},
		stopLinkTelemetry: () => {},
		superviseWorker: () =>
			({
				proc: fakeProc,
				ready:
					scenario === "spawn failure"
						? Promise.reject(Error("startup"))
						: scenario === "stop during readiness"
							? readiness
							: Promise.resolve(),
				shutdown: async () => {
					stopped++;
					if (scenario === "shutdown failure") throw Error("shutdown");
					exit(0);
				},
			}) as never,
		awaitRecoveryBarrier: async () => {},
		isUpdating: () => false,
		getIsStreaming: () => scenario === "refused",
		getStreamLifecycleState: () => "idle",
		admitAndPrepareStreamStart: async () => ({ allowed: true }) as never,
		isRecoveryPending: () => false,
		readIps: async () => {
			if (scenario === "ips unreadable") throw Error("ips unreadable");
			return "127.0.0.1\n";
		},
	};
	const emit = (line: string) =>
		stderr.enqueue(new TextEncoder().encode(`${line}\n`));
	const streamsBefore = startedStreamCount();
	// Sender cleanup uses the owned proc handle, never a name-based sweep.
	const running = runForwardAttempt(abort.signal, deps);
	try {
		if (scenario === "stop during readiness") {
			// Shutdown starts while the listener is still proving readiness, and the
			// phone drops before readiness resolves: the stop stays the reason.
			emit("Accepted SRT source connection");
			while (!logged().includes("SRT forwarding input accepted"))
				await Bun.sleep(1);
			abort.abort();
			emit("SRT source disconnected");
			await Bun.sleep(5);
			ready();
			expect(await running).toBeUndefined();
			expect(
				logged().filter((m) => m.startsWith("SRT forwarding session ended")),
			).toEqual([
				expect.stringMatching(
					/^SRT forwarding session ended after \d+\.\d s: stopped$/,
				),
			]);
			expect(stopped).toBe(1);
			return;
		}
		if (scenario === "listener exit") exit(1);
		else if (scenario === "stderr end") stderr.close();
		else if (scenario === "overflow")
			stderr.enqueue(new Uint8Array(65537).fill(65));
		else if (scenario !== "spawn failure") {
			if (scenario === "selection change")
				deps.getConfig = () => ({
					srtla_addr: "127.0.0.2",
					srtla_port: 19403,
					srt_streamid: "changed",
				});
			emit("Accepted SRT source connection");
		}
		if (scenario === "writer repair") {
			// The check refuses a changed refresh's reload and the next refresh fails
			// to write; the writer's own repair then reloads this sender, with no
			// further netif change.
			while (!refresh || !republished) await Bun.sleep(1);
			const guard = spyOn(srtla, "runWithPublishedBond").mockImplementationOnce(
				() => {
					throw new InterfaceReplacedError();
				},
			);
			try {
				changedNext = true;
				await refresh();
				writeFails = true;
				await refresh();
				expect(signals).not.toContain("SIGHUP");
				writeFails = false;
				// An unchanged repair pays the owed reload ...
				republished?.(false);
				await Bun.sleep(5);
				expect(signals).toEqual(["SIGHUP"]);
				// ... and, with nothing owed, signals nothing.
				republished?.(false);
				await Bun.sleep(5);
				expect(signals).toEqual(["SIGHUP"]);
				republished?.(true);
				await Bun.sleep(5);
				expect(signals).toEqual(["SIGHUP", "SIGHUP"]);
			} finally {
				guard.mockRestore();
			}
			return;
		}
		if (scenario === "owed reload") {
			// The bond check refuses the reload a changed refresh owes; the next
			// refresh, after the reread, delivers it although its rows are unchanged.
			while (!refresh) await Bun.sleep(1);
			const guard = spyOn(srtla, "runWithPublishedBond").mockImplementationOnce(
				() => {
					throw new InterfaceReplacedError();
				},
			);
			try {
				changedNext = true;
				await refresh();
				expect(signals).not.toContain("SIGHUP");
				expect(stopped).toBe(0);
				changedNext = false;
				// A reread whose IP list did not reach disk cannot pay the reload.
				writeFails = true;
				await refresh();
				expect(signals).not.toContain("SIGHUP");
				writeFails = false;
				await refresh();
				expect(signals).toEqual(["SIGHUP"]);
				await refresh();
				expect(signals).toEqual(["SIGHUP"]);
			} finally {
				guard.mockRestore();
			}
			return;
		}
		if (
			scenario === "legacy empty refresh" ||
			scenario === "capable empty refresh"
		) {
			while (!refresh) await Bun.sleep(1);
			empty = true;
			await refresh();
			if (scenario === "legacy empty refresh") {
				expect(signals).not.toContain("SIGHUP");
				expect(await running).toBe(reasons[scenario]);
				expect(signals).toEqual(["SIGTERM"]);
				expect(stopped).toBe(1);
			} else {
				expect(signals).toEqual(["SIGHUP"]);
				expect(stopped).toBe(0);
			}
			return;
		}
		if (scenario !== "accepted" && scenario !== "shutdown failure") {
			if (scenario === "spawn failure")
				await expect(running).rejects.toThrow("startup");
			else expect(await running).toBe(reasons[scenario]);
			// A session is only logged once a phone was accepted.
			const phone =
				scenario === "refused" ||
				scenario === "selection change" ||
				scenario === "ips unreadable" ||
				scenario === "token-shaped error" ||
				scenario === "no uplink";
			expect(logged().includes("SRT forwarding input accepted")).toBe(phone);
			expect(
				logged().filter((m) => m.startsWith("SRT forwarding session ended")),
			).toEqual(
				phone
					? [
							expect.stringMatching(
								new RegExp(
									`^SRT forwarding session ended after \\d+\\.\\d s: ${reasons[scenario]}$`,
								),
							),
						]
					: [],
			);
			expect(spawned).toBe(0);
			expect(stopped).toBe(1);
			expect(currentLifecycleHolder()).toBeUndefined();
			expect(startedStreamCount()).toBe(streamsBefore);
			if (scenario === "ips unreadable" || scenario === "no uplink")
				expect(released).toHaveBeenCalled();
			return;
		}
		while (!spawned) await Bun.sleep(1);
		// Only the sender this attempt launched may confirm a held adapter.
		expect(telemetryOptions).toMatchObject({
			senderPid: 4242,
			senderExecutable: srtlaSendExec,
		});
		expect(released).not.toHaveBeenCalled();
		expect(getCarryingLiveness()).not.toBe("streaming");
		expect(currentLifecycleHolder()).toBe("streaming");
		expect(logged()).toContain("SRT forwarding input accepted");
		expect(startedStreamCount()).toBe(streamsBefore);
		emit("SRT target connected");
		// One session is one stream, however often the target reports itself.
		emit("SRT target connected");
		await Bun.sleep(5);
		expect(startedStreamCount()).toBe(streamsBefore + 1);
		expect(logged()).toContainEqual(
			expect.stringMatching(/^SRT forwarding output connected after \d+ ms$/),
		);
		expect(getCarryingLiveness()).toBe("streaming");
		expect(currentLifecycleHolder()).toBeUndefined();
		expect(tryAcquireLifecycle("streaming").admitted).toBe(false);
		expect(tryAcquireModemMutation("synthetic").admitted).toBe(false);
		expect(getStreamingProcesses()).toHaveLength(0);
		stopAll();
		expect(stopped).toBe(0);
		for (const fn of sender?.exitListeners ?? []) fn();
		// Mark dead before sender cleanup observes it.
		Object.assign(fakeProc, { exitCode: 1 });
		exit(1);
		if (scenario === "shutdown failure")
			await expect(running).rejects.toThrow("shutdown");
		else expect(await running).toBe(reasons[scenario]);
		expect(logged()).toContainEqual(
			expect.stringMatching(
				/^SRT forwarding session ended after \d+\.\d s: sender_exited$/,
			),
		);
		// Log lines carry tokens and timings only: no endpoint or credential.
		expect(logged().join("\n")).not.toMatch(/127\.0\.0\.1|test-only-secret/);
		const mutation = tryAcquireModemMutation("after-cleanup");
		expect(mutation.admitted).toBe(true);
		if (mutation.admitted) mutation.lease.release();
		expect(stopped).toBe(1);
		expect(tryAcquireLifecycle("streaming").admitted).toBe(true);
	} finally {
		abort.abort();
		Object.assign(fakeProc, { exitCode: 0 });
		exit(0);
		await running.catch(() => {});
		setup.srt_forward = previous;
		resetLifecycleInterlock();
		session.mockRestore();
		released.mockRestore();
		read.mockRestore();
		info.mockRestore();
	}
});

import { mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadForwardSecret } from "../modules/ingest/forward-secret.ts";

test("generated secret persists privately and refuses symlinks", async () => {
	const dir = await mkdtemp(join(tmpdir(), "forward-secret-"));
	try {
		const path = join(dir, "secret");
		expect(await loadForwardSecret(path, "generated-test-secret")).toBe(
			"generated-test-secret",
		);
		expect(await loadForwardSecret(path, "different-test-secret")).toBe(
			"generated-test-secret",
		);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		await symlink(path, join(dir, "link"));
		await expect(
			loadForwardSecret(join(dir, "link"), "unused-test-secret"),
		).rejects.toThrow();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

import {
	spawnForwardLoop,
	stopProcessAndWait,
} from "../modules/streaming/streamloop/process-runner.ts";

test("real owned forward process is absent from encoder registry and survives stopAll", async () => {
	const sender = spawnForwardLoop(
		process.execPath,
		["-e", "setInterval(() => {},1000)"],
		() => {},
	);
	try {
		expect(getStreamingProcesses()).not.toContain(sender);
		stopAll();
		await Bun.sleep(60);
		expect(sender.proc.exitCode).toBeNull();
		expect(sender.proc.signalCode).toBeNull();
	} finally {
		await stopProcessAndWait(sender);
	}
});

test.each(["0.0.0.0", "8.8.8.8", "172.32.0.1", "::1"])(
	"refuses non-LAN listener host %s without breaking setup",
	(host) => {
		const config = setupConfigSchema.parse({
			hw: "rk3588",
			srt_forward: { host, passphrase: "test-only-secret" },
		});
		expect(config.srt_forward).toBeUndefined();
		expect(Object.hasOwn(config, "srt_forward")).toBe(true);
	},
);
test.each([9, 80])("rejects a chosen %d-character passphrase", (size) => {
	expect(
		setupConfigSchema.parse({
			hw: "rk3588",
			srt_forward: { host: "127.0.0.1", passphrase: "a".repeat(size) },
		}).srt_forward,
	).toBeUndefined();
});
test("retains ten-character chosen passphrases and applies rate ceiling to both SRT legs", () => {
	const config = setupConfigSchema.parse({
		hw: "rk3588",
		srt_forward: { host: "127.0.0.1", passphrase: "0123456789", maxbw: 500000 },
	});
	expect(config.srt_forward?.passphrase).toBe("0123456789");
	const urls = forwardUrls(
		{ host: "127.0.0.1", port: 4000, passphrase: "0123456789" },
		{ port: 9001, streamid: "synthetic", latency: 200, maxbw: 500000 },
	);
	expect(urls.input).toContain("maxbw=500000");
	expect(urls.output).toContain("maxbw=500000");
});

import { setForwardActive } from "../modules/streaming/forward-activity.ts";
import {
	isLinkTelemetryActive,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";

test("encoder telemetry cleanup cannot retire forward telemetry", async () => {
	const dir = await mkdtemp(join(tmpdir(), "forward-telemetry-"));
	try {
		setForwardActive(true);
		startLinkTelemetry(join(dir, "stats"), []);
		expect(isLinkTelemetryActive()).toBe(true);
		stopLinkTelemetry();
		expect(isLinkTelemetryActive()).toBe(true);
		stopLinkTelemetry(true);
		expect(isLinkTelemetryActive()).toBe(false);
	} finally {
		stopLinkTelemetry(true);
		setForwardActive(false);
		await rm(dir, { recursive: true, force: true });
	}
});

test("a good forwarding session resets listener retry backoff", async () => {
	const delays: number[] = [];
	let attempts = 0;
	const supervisor = superviseForwardListener({
		report: () => {},
		attempt: async (_signal, accepted) => {
			if (++attempts === 3) accepted();
			return undefined;
		},
		schedule: (fn, delay) => {
			delays.push(delay);
			return setTimeout(fn, 0);
		},
	});
	while (attempts < 4) await Bun.sleep(1);
	await supervisor.stop();
	expect(delays.slice(0, 4)).toEqual([250, 500, 250, 500]);
});
