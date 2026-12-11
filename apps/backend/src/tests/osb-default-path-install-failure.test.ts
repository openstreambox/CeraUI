import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_TEXT_LIMIT } from "@ceraui/rpc/events";
import type { UpdateState } from "@ceraui/rpc/schemas";
import { setAddressPartRedactionSource } from "../helpers/address-part-redaction.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { setImageAptSourceReaderForTest } from "../modules/system/image-apt-source.ts";
import { setImageOwnedPackagesReaderForTest } from "../modules/system/image-owned-packages.ts";
import {
	getUpdateState,
	resetAptReachabilityProbeForTest,
	resetSoftwareUpdateState,
	runSoftwareUpdateCheck,
	setAptCommandRunnerForTest,
	setAptReachabilityProbeForTest,
	startSoftwareUpdate,
} from "../modules/system/software-updates.ts";
import { setCeraliveSourcesFileForTest } from "../modules/system/update-apt-channel.ts";
import { setUpdateCapabilityPathForTest } from "../modules/system/update-capabilities.ts";
import { notifyUpdate } from "../modules/system/update-orchestrator/notifications.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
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
	return (failing: "simulation" | "holds") => {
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
			if (argv.includes("-s") && argv.includes("upgrade")) {
				seen.simulation++;
				return failing === "simulation" && seen.simulation === 2
					? failure
					: ok(
							"1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\nInst cerastream [1.0] (2.0 CeraLive:stable [arm64])\n",
						);
			}
			throw new Error(`Unexpected APT command: ${argv.join(" ")}`);
		});
		return seen;
	};
}

async function installEnd(start: () => void | Promise<void>) {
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
		return await terminal.promise;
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
