import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_TEXT_LIMIT } from "@ceraui/rpc/events";
import type { UpdateState } from "@ceraui/rpc/schemas";
import { setAddressPartRedactionSource } from "../helpers/address-part-redaction.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { defaultAptSpaceDeps } from "../modules/system/apt-space-admission.ts";
import { setImageAptSourceReaderForTest } from "../modules/system/image-apt-source.ts";
import { setImageOwnedPackagesReaderForTest } from "../modules/system/image-owned-packages.ts";
import { softwareUpdateOutputPaths } from "../modules/system/software-update-output.ts";
import * as transaction from "../modules/system/software-update-process.ts";
import {
	getUpdateState,
	resetAptReachabilityProbeForTest,
	resetSoftwareUpdateState,
	runSoftwareUpdateCheck,
	setAptCommandRunnerForTest,
	setAptReachabilityProbeForTest,
	startSoftwareUpdate,
	takePackageAttemptEnd,
} from "../modules/system/software-updates.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import { setCeraliveSourcesFileForTest } from "../modules/system/update-apt-channel.ts";
import { setUpdateCapabilityPathForTest } from "../modules/system/update-capabilities.ts";
import { notifyUpdate } from "../modules/system/update-orchestrator/notifications.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	admitAndPrepareStreamStart,
	checkUpdatesNow,
	getOrchestratorState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	initialOrchestratorState,
	PACKAGE_INSTALL_REFUSED,
} from "../modules/system/update-orchestrator/types.ts";
import * as compat from "../rpc/compat.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";
import {
	fakeDeps,
	testQuarantine,
} from "./helpers/orchestrator-runtime-harness.ts";

useSessionOwnerForFile();

afterEach(() => {
	resetOrchestratorRuntimeForTest();
	resetSoftwareUpdateState();
	resetAptReachabilityProbeForTest();
	resetEventEmitterForTest();
	setAptCommandRunnerForTest(null);
	setImageAptSourceReaderForTest(null);
	setImageOwnedPackagesReaderForTest(null);
	setCeraliveSourcesFileForTest(null);
	setUpdateCapabilityPathForTest(null);
	setStreamLivenessSourceForTest(null);
});

const capabilities = {
	mode: "capable",
	features: ["apt-all-packages", "rauc-verity-streaming"],
} as const;

async function defaultPathFixture() {
	const dir = await mkdtemp(join(tmpdir(), "default-path-install-"));
	const capabilityFile = join(dir, "capabilities.json");
	await writeFile(
		capabilityFile,
		JSON.stringify({
			schema: 1,
			features: capabilities.features,
			ota_uid: 42041,
			apt_uid: 42042,
		}),
	);
	setUpdateCapabilityPathForTest(capabilityFile);
	setImageAptSourceReaderForTest(() => null);
	setImageOwnedPackagesReaderForTest(null, join(dir, "no-image-pins"));
	setCeraliveSourcesFileForTest(join(dir, "ceralive.sources"));
	setAptReachabilityProbeForTest(async () => ({
		ipv4: "ok",
		ipv6: "ok",
		used: "any",
		verdict: "any",
		detail: [],
	}));

	const source = "https://apt.ceralive.tv/apt stable/main arm64 Packages";
	return (failing: "simulation" | "holds" | "nothing") => {
		const seen = { simulation: 0, holds: 0 };
		const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
		const failure = {
			exitCode: 100,
			stdout: "",
			stderr: "E: fixture discovery failed",
		};
		setAptCommandRunnerForTest(async (argv) => {
			if (argv[1] === "update") return ok();
			if (argv[0] === "/usr/bin/apt-mark") {
				seen.holds++;
				return failing === "holds" && seen.holds === 2 ? failure : ok();
			}
			if (argv[0] === "/usr/bin/apt-cache") {
				return argv.at(-1) === "policy"
					? ok(
							`Package files:\n 500 ${source}\n     release o=CeraLive,l=CeraLive,n=stable\n     origin apt.ceralive.tv\nPinned packages:\n`,
						)
					: ok(
							`cerastream:\n  Installed: 1.0\n  Candidate: 2.0\n  Version table:\n     2.0 500\n        500 ${source}\n`,
						);
			}
			const offer = ok(
				"1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\nInst cerastream [1.0] (2.0 CeraLive:stable [arm64])\n",
			);
			if (argv.includes("-s") && argv.includes("upgrade")) {
				seen.simulation++;
				return failing === "simulation" && seen.simulation === 2
					? failure
					: offer;
			}
			// The install asks for the versions of the offer once more.
			if (argv.includes("-s") && argv.includes("install")) return offer;
			throw new Error(`Unexpected APT command: ${argv.join(" ")}`);
		});
		return seen;
	};
}

function roomForDownloads() {
	return [
		spyOn(defaultAptSpaceDeps, "run").mockImplementation(async (argv) => ({
			exitCode: 0,
			stdout:
				argv[0] === "/usr/bin/apt-config"
					? "ARCHIVES='/cache/archives/';"
					: "After this operation, 2 kB of additional disk space will be used.\n'https://apt.ceralive.tv/a.deb' a.deb 4000 SHA256:abc\n",
			stderr: "",
		})),
		spyOn(defaultAptSpaceDeps, "stat").mockImplementation(async () => ({
			dev: 1n,
		})),
		spyOn(defaultAptSpaceDeps, "statfs").mockImplementation(async () => ({
			bavail: 10n ** 12n,
			bsize: 1n,
		})),
	];
}

const launcher = transaction.runDetachedAptAll;

/** The real launcher over a unit that ends at once, with this exit code. */
function installUnit(unit: {
	readonly exitCode: number;
	readonly output: string;
	readonly cleanup: () => Promise<void>;
	/** Its output files break off after the first read. */
	readonly breaksOff?: boolean;
}) {
	const outputPaths = softwareUpdateOutputPaths();
	const output = new TextEncoder().encode(unit.output);
	let started = false;
	return spyOn(transaction, "runDetachedAptAll").mockImplementation(
		(args, verdict, handlers) =>
			launcher(args, verdict, handlers, {
				outputPaths,
				inspect: async () =>
					started
						? {
								kind: "finished",
								exitCode: unit.exitCode,
								cleanup: unit.exitCode === 0 ? "stop" : "reset-failed",
							}
						: { kind: "absent" },
				prepareOutput: async () => {},
				start: async () => {
					started = true;
				},
				readOutput: async (file, offset) => {
					if (file !== outputPaths.stdout)
						return { bytes: new Uint8Array(), nextOffset: 0 };
					if (offset > 0 && unit.breaksOff)
						throw new Error("EIO: i/o error, read");
					return { bytes: output.slice(offset), nextOffset: output.length };
				},
				cleanup: unit.cleanup,
				sleep: async () => {},
			}),
	);
}

/** Resolves once the page shows that the launched install failed. */
async function installFailed() {
	for (let look = 0; look < 400; look++) {
		if (getUpdateState().kind === "failed") return;
		await Bun.sleep(5);
	}
	throw new Error(`the install has not failed: ${getUpdateState().kind}`);
}

/** The page's state once the install has ended, or nothing once it `launched`. */
async function installEnd(
	start: () => void | Promise<void>,
	launched?: Promise<undefined>,
) {
	const terminal = Promise.withResolvers<UpdateState | undefined>();
	const broadcast = spyOn(compat, "broadcastMsg").mockImplementation(
		(type, data) => {
			if (type !== "status") return;
			const frame = data as { updating?: unknown; update_state?: UpdateState };
			if (frame.updating === null) terminal.resolve(frame.update_state);
		},
	);
	try {
		await start();
		return await (launched
			? Promise.race([terminal.promise, launched])
			: terminal.promise);
	} finally {
		broadcast.mockRestore();
	}
}

test("default-path install simulation and hold-query failures release the updater for the next check", async () => {
	const failDuringInstall = await defaultPathFixture();
	const quarantine = testQuarantine();
	const outcomes = [];
	for (const failing of ["simulation", "holds"] as const) {
		resetOrchestratorRuntimeForTest();
		resetSoftwareUpdateState();
		const seen = failDuringInstall(failing);

		let imageChecks = 0;
		setOrchestratorRuntimeDepsForTest(
			fakeDeps({
				quarantine,
				loadCapabilities: async () => capabilities,
				runPackageCheck: runSoftwareUpdateCheck,
				startPackageInstall: (ticket) => startSoftwareUpdate(undefined, ticket),
				getPackageInstallWireState: getUpdateState,
				checkOsManifest: async () => {
					imageChecks++;
					return {
						available: false,
						rateLimited: false,
						failed: false,
						reason: "",
					};
				},
			}),
		);
		setOrchestratorStateForTest(initialOrchestratorState(0));
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(getOrchestratorState().phase).toBe("available");

		const wire = await installEnd(async () => {
			expect(await installUpdatesNow({ scope: "packages" })).toEqual({
				started: true,
			});
			expect(getOrchestratorState().phase).toBe("downloading");
		});
		expect(seen[failing]).toBe(2);
		// A separate package check can supersede the wire before the next tick.
		if (failing === "holds") {
			expect(await runSoftwareUpdateCheck()).toBeNull();
			expect(getUpdateState().kind).toBe("available");
		}
		await runOrchestratorTick();
		const phase = getOrchestratorState().phase;
		const before = imageChecks;
		const nextCheck = await checkUpdatesNow();
		outcomes.push({
			failing,
			wire: wire?.kind,
			phase,
			nextCheck,
			nextWire: getUpdateState().kind,
			imageChecked: imageChecks > before,
		});
	}
	expect(outcomes).toEqual(
		["simulation", "holds"].map((failing) => ({
			failing,
			wire: "failed",
			phase: "failed",
			nextCheck: { started: true },
			nextWire: "available",
			imageChecked: true,
		})),
	);
});

test.each(["no stream", "a stream that came up"] as const)(
	"a default-path install does not launch while its versions cannot be saved: %s",
	async (meanwhile) => {
		(await defaultPathFixture())("nothing");
		const quarantine = testQuarantine();
		const save = quarantine.savePending.bind(quarantine);
		let saves = 0;
		quarantine.savePending = async (packages) => {
			// The offer is saved with the request; the disk fills up after that.
			if (++saves !== 2) return save(packages);
			if (meanwhile !== "no stream")
				setStreamLivenessSourceForTest(() => "streaming");
			throw new Error("ENOSPC: no space left on device, write");
		};
		const spies = roomForDownloads();
		const launched = Promise.withResolvers<undefined>();
		const launch = spyOn(transaction, "runDetachedAptAll").mockImplementation(
			async () => {
				launched.resolve(undefined);
				return 100;
			},
		);
		try {
			setOrchestratorRuntimeDepsForTest(
				fakeDeps({
					quarantine,
					loadCapabilities: async () => capabilities,
					runPackageCheck: runSoftwareUpdateCheck,
					startPackageInstall: (ticket) =>
						startSoftwareUpdate(undefined, ticket),
					getPackageInstallWireState: getUpdateState,
					takePackageAttemptEnd,
				}),
			);
			setOrchestratorStateForTest(initialOrchestratorState(0));
			expect(await checkUpdatesNow()).toEqual({ started: true });
			const wire = await installEnd(async () => {
				expect(await installUpdatesNow({ scope: "packages" })).toEqual({
					started: true,
				});
			}, launched.promise);
			expect(launch).not.toHaveBeenCalled();
			expect(saves).toBe(2);
			if (meanwhile !== "no stream") {
				expect(wire?.kind).toBe("available");
				return;
			}
			expect(wire).toMatchObject({ kind: "failed", reason: "not_started" });
			await runOrchestratorTick();
			expect(getOrchestratorState()).toMatchObject({
				phase: "failed",
				failureReason: PACKAGE_INSTALL_REFUSED,
			});
			expect(await checkUpdatesNow()).toEqual({ started: true });
			expect(getUpdateState().kind).toBe("available");
			expect(getOrchestratorState().phase).toBe("available");
		} finally {
			for (const spy of [...spies, launch]) spy.mockRestore();
		}
	},
);

test("a stream start while a failed install's unit is being cleared away stops nothing and blocks the version", async () => {
	(await defaultPathFixture())("nothing");
	const pins: string[] = [];
	const quarantine = testQuarantine(async (text) => {
		pins.push(text);
	});
	const cleaning = Promise.withResolvers<void>();
	const cleaned = Promise.withResolvers<void>();
	let stops = 0;
	const spies = [
		...roomForDownloads(),
		installUnit({
			exitCode: 100,
			output:
				"dpkg: error processing archive cerastream.deb (--unpack):\r\n new cerastream package pre-installation script subprocess returned error exit status 1\r\n",
			cleanup: () => {
				cleaning.resolve();
				return cleaned.promise;
			},
		}),
	];
	try {
		setOrchestratorRuntimeDepsForTest(
			fakeDeps({
				quarantine,
				loadCapabilities: async () => capabilities,
				runPackageCheck: runSoftwareUpdateCheck,
				startPackageInstall: (ticket) => startSoftwareUpdate(undefined, ticket),
				getPackageInstallWireState: getUpdateState,
				stopPackageInstallUnit: async () => {
					stops++;
				},
			}),
		);
		setOrchestratorStateForTest(initialOrchestratorState(0));
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(await installUpdatesNow({ scope: "packages" })).toEqual({
			started: true,
		});
		await cleaning.promise;
		expect(getUpdateState().kind).toBe("downloading");
		expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
		expect(stops).toBe(0);
		cleaned.resolve();
		await installFailed();
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("quarantined");
		expect((await quarantine.read()).packages).toEqual([
			{ name: "cerastream", version: "2.0" },
		]);
		expect(pins.join()).toContain("cerastream");
	} finally {
		cleaned.resolve();
		for (const spy of spies) spy.mockRestore();
	}
});

test.each(["cannot be stopped", "leaves no readable output"] as const)(
	"a version that apt did install is not blocked when its unit %s",
	async (unit) => {
		(await defaultPathFixture())("nothing");
		const pins: string[] = [];
		const quarantine = testQuarantine(async (text) => {
			pins.push(text);
		});
		const spies = [
			...roomForDownloads(),
			installUnit({
				exitCode: 0,
				output:
					"Unpacking cerastream (2.0) over (1.0) ...\r\nSetting up cerastream (2.0) ...\r\n",
				breaksOff: unit === "leaves no readable output",
				cleanup: async () => {
					throw new Error("systemctl stop: Connection timed out");
				},
			}),
		];
		try {
			setOrchestratorRuntimeDepsForTest(
				fakeDeps({
					quarantine,
					loadCapabilities: async () => capabilities,
					runPackageCheck: runSoftwareUpdateCheck,
					startPackageInstall: (ticket) =>
						startSoftwareUpdate(undefined, ticket),
					getPackageInstallWireState: getUpdateState,
				}),
			);
			setOrchestratorStateForTest(initialOrchestratorState(0));
			expect(await checkUpdatesNow()).toEqual({ started: true });
			expect(await installUpdatesNow({ scope: "packages" })).toEqual({
				started: true,
			});
			await installFailed();
			await runOrchestratorTick();
			expect(getOrchestratorState().phase).toBe("failed");
			expect((await quarantine.read()).packages).toEqual([]);
			expect(pins).toEqual([]);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	},
);

test("standalone install discovery failure publishes a plain failure and the next check clears it", async () => {
	const failDuringInstall = await defaultPathFixture();
	const seen = failDuringInstall("simulation");
	expect(await runSoftwareUpdateCheck()).toBeNull();
	const wire = await installEnd(() => {
		expect(startSoftwareUpdate()).toEqual({ started: true });
	});
	expect(seen.simulation).toBe(2);
	expect(wire).toEqual({ kind: "failed", reason: "discovery_failed" });
	expect(await runSoftwareUpdateCheck()).toBeNull();
	expect(getUpdateState().kind).toBe("available");
});

test("refusal events redact the full reason before limiting its length", () => {
	const recorded: unknown[] = [];
	resetEventEmitterForTest({
		bootId: () => "66d8d1808694489b8c3a3fb4795cab24",
		tailSeq: () => 0,
		readEvents: () => [],
		appendEvent: ({ code, params }) => {
			recorded.push({ code, params });
		},
		log: () => {},
	});

	const host = "updates.example.test";
	const part = "Zq3_fixture_address_part_0042";
	const prefix = "x".repeat(EVENT_TEXT_LIMIT - 13);
	const previous = setAddressPartRedactionSource(() => [{ host, part }]);
	try {
		notifyUpdate({
			kind: "refused",
			id: "test-address",
			reason: `${prefix} ${part} tail`,
		});
		notifyUpdate({
			kind: "refused",
			id: "test-credential",
			reason: `${prefix} ${part} eyJfixture.payload.signature`,
		});

		expect(recorded).toContainEqual({
			code: "update_refused",
			params: { id: "test-address", reason: `${prefix} [REDACTED] t` },
		});
		expect(recorded).toContainEqual({
			code: "update_refused",
			params: { id: "test-credential", reason: "[REDACTED]" },
		});
	} finally {
		setAddressPartRedactionSource(previous);
	}
});

test("a long package commit failure reason still produces an update event", async () => {
	setImageAptSourceReaderForTest(() => null);
	const recorded: unknown[] = [];
	resetEventEmitterForTest({
		bootId: () => "66d8d1808694489b8c3a3fb4795cab24",
		tailSeq: () => 0,
		readEvents: () => [],
		appendEvent: ({ code, params }) => {
			recorded.push({ code, params });
		},
		log: () => {},
	});
	const reason = `dpkg failed: ${"x".repeat(EVENT_TEXT_LIMIT)}`;
	const id = randomUUID();
	const dir = await mkdtemp(join(tmpdir(), "default-path-commit-"));
	const quarantine = new UpdateQuarantine(
		join(dir, "quarantine.json"),
		async () => {},
	);
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			quarantine,
			getPackageInstallWireState: () => ({
				kind: "failed",
				reason,
				failure_id: id,
			}),
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "committing",
	});
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "quarantined",
		failureReason: reason,
	});
	expect(recorded).toContainEqual({
		code: "update_failed",
		params: { stage: "commit", reason: reason.slice(0, EVENT_TEXT_LIMIT), id },
	});
	expect(recorded).toContainEqual({
		code: "update_refused",
		params: { reason: reason.slice(0, EVENT_TEXT_LIMIT), id: "commit:1000000" },
	});
});
