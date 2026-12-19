import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import * as commands from "../helpers/run.ts";
import { getConfig, setConfigFilePath } from "../modules/config.ts";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { isDisruptiveActionPending } from "../modules/system/disruptive-action-reservation.ts";
import {
	resetSshAccountListReader,
	resetSshServiceRunner,
	setSshAccountListReader,
	setSshServiceRunner,
	setSshStatusDepsForTest,
} from "../modules/system/ssh.ts";
import {
	setSshSystemctlProbesForTest,
	sshSystemctlProbes,
} from "../modules/system/ssh-status-probes.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import {
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	initialOrchestratorState,
	type OrchestratorPhase,
} from "../modules/system/update-orchestrator/types.ts";
import { notificationRemove } from "../modules/ui/notifications.ts";
import {
	sshSetPersistentProcedure,
	sshStartProcedure,
	sshStopProcedure,
} from "../rpc/procedures/system.procedure.ts";
import { fixture as slotMirrorFixture } from "./helpers/slot-sync-runtime-harness.ts";

// The first boot of a fresh card mirrors the booted slot onto the other one
// for about two minutes. Stopping sshd, or starting it once this boot's SSH
// hardening has succeeded, writes nothing that mirror copies, so it must not
// wait for it; anything that changes the root does.

let dir = "";
const env = { ...process.env };
const password = getConfig().ssh_pass;
const isolatedProbes = sshSystemctlProbes();
let effects: string[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ssh-slot-mirror-"));
	setConfigFilePath(join(dir, "config.json"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	// A password is already provisioned, so start submits only the unit.
	getConfig().ssh_pass = "fixture";
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	notificationRemove("disruptive_action_refused");
	setStreamLivenessSourceForTest(() => "idle");
	effects = [];
	setSshServiceRunner(async (action) => {
		effects.push(action);
	});
});

afterEach(() => {
	setStreamLivenessSourceForTest(null);
	resetSshServiceRunner();
	resetSshAccountListReader();
	setSshStatusDepsForTest({});
	setSshSystemctlProbesForTest(isolatedProbes);
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	getConfig().ssh_pass = password;
	setConfigFilePath("config.json");
	notificationRemove("disruptive_action_refused");
	for (const key of ["NODE_ENV", "MOCK_MODE", "CERALIVE_STREAMING_MARKER"]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

function inPhase(phase: OrchestratorPhase): void {
	setOrchestratorStateForTest({ ...initialOrchestratorState(0), phase });
}

function sshReports(active: boolean): void {
	setSshStatusDepsForTest({
		systemctlIsActive: async () => ({
			stdout: active ? "active\n" : "inactive\n",
			stderr: "",
		}),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		readShadow: () => "ceralive:$6$fixture:1:0:99999:7:::\n",
		broadcast: () => undefined,
	});
}

const HARDENED = "ActiveState=active\nSubState=exited\n";

/** What systemd says about the unit that ssh.service requires. */
function hardeningReports(show: () => Promise<string>): void {
	setSshSystemctlProbesForTest({
		...isolatedProbes,
		systemctlShowHardening: async () => ({ stdout: await show(), stderr: "" }),
	});
}

/** An account with no saved password, read from fixtures, not from this host. */
function firstPasswordPending() {
	getConfig().ssh_pass = undefined;
	setSshAccountListReader(
		() => "ceralive:x:1000:1000::/home/ceralive:/bin/sh\n",
	);
	const shadow = join(dir, "shadow");
	writeFileSync(shadow, "ceralive:$6$fixture:1:0:99999:7:::\n");
	const file = Bun.file;
	return spyOn(Bun, "file").mockImplementation((path, options) => {
		if (path === "/etc/shadow") return file(shadow, options);
		if (typeof path === "number") return file(path, options);
		if (typeof path === "string" || path instanceof URL)
			return file(path, options);
		return file(path, options);
	});
}

const context = () => ({ context: buildControlContext() });

test("SSH start runs while the slot mirror copies the booted slot", async () => {
	inPhase("syncing");
	sshReports(true);
	hardeningReports(async () => HARDENED);
	const result = await call(sshStartProcedure, undefined, context());
	expect(result).toEqual({ success: true });
	expect(effects).toEqual(["start"]);
});

for (const [state, show] of [
	["failed", async () => "ActiveState=failed\nSubState=failed\n"],
	["never ran", async () => "ActiveState=inactive\nSubState=dead\n"],
	["is running", async () => "ActiveState=activating\nSubState=start\n"],
	["is unreadable", async () => "ActiveState=active\n"],
	["gives no answer", async () => ""],
	[
		"cannot be asked",
		async () => {
			throw new Error("Failed to connect to bus");
		},
	],
] as const satisfies readonly (readonly [string, () => Promise<string>])[]) {
	test(`SSH start waits for the slot mirror when SSH hardening ${state}`, async () => {
		// ssh.service requires the hardening unit, so this start would run it and
		// write sshd's config and host keys into the tree being copied.
		inPhase("syncing");
		sshReports(true);
		hardeningReports(show);
		const result = await call(sshStartProcedure, undefined, context());
		expect(result).toEqual({ success: false, error: "update_in_progress" });
		expect(effects).toEqual([]);
	});
}

test("SSH start without confirmed hardening still runs when no mirror does", async () => {
	inPhase("idle");
	sshReports(true);
	hardeningReports(async () => "ActiveState=failed\nSubState=failed\n");
	const result = await call(sshStartProcedure, undefined, context());
	expect(result).toEqual({ success: true });
	expect(effects).toEqual(["start"]);
});

test("SSH stop runs while the slot mirror copies the booted slot", async () => {
	inPhase("syncing");
	sshReports(false);
	const result = await call(sshStopProcedure, undefined, context());
	expect(result).toEqual({ success: true });
	expect(effects).toEqual(["stop"]);
});

test("SSH start that must first set a password still waits for the slot mirror", async () => {
	// The first password is written to /etc/shadow, which the mirror copies.
	inPhase("syncing");
	sshReports(true);
	hardeningReports(async () => HARDENED);
	getConfig().ssh_pass = undefined;
	const passwordCommand = spyOn(commands, "runWithStdin").mockImplementation(
		async () => "",
	);
	try {
		const result = await call(sshStartProcedure, undefined, context());
		expect(result).toEqual({ success: false, error: "update_in_progress" });
		expect(passwordCommand).not.toHaveBeenCalled();
		expect(effects).toEqual([]);
	} finally {
		passwordCommand.mockRestore();
	}
});

test("no slot mirror begins between the first password and the start that needs it", async () => {
	// Given a mirror that is due, and the first password being set.
	const mirror = slotMirrorFixture();
	inPhase("sync-eligible");
	sshReports(true);
	const read = firstPasswordPending();
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<string>();
	const passwordCommand = spyOn(commands, "runWithStdin").mockImplementation(
		() => {
			entered.resolve();
			return finished.promise;
		},
	);
	setSshServiceRunner(async (action) => {
		await runOrchestratorTick();
		effects.push(`${action} in ${getOrchestratorState().phase}`);
	});
	try {
		const request = call(sshStartProcedure, undefined, context());
		await entered.promise;
		// When the mirror's turn comes while /etc/shadow is being written.
		await runOrchestratorTick();
		// Then it does not begin, then or while ssh starts.
		expect(getOrchestratorState().phase).toBe("sync-eligible");
		expect(mirror.commands).toEqual([]);
		finished.resolve("");
		expect(await request).toEqual({ success: true });
		expect(effects).toEqual(["start in sync-eligible"]);
		expect(mirror.commands).toEqual([]);
		// And it begins on the next turn after the start.
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("syncing");
		expect(mirror.commands).toHaveLength(1);
	} finally {
		finished.resolve("");
		passwordCommand.mockRestore();
		read.mockRestore();
	}
});

test("a first password that cannot be set starts nothing and frees the slot mirror", async () => {
	inPhase("idle");
	sshReports(true);
	const read = firstPasswordPending();
	const passwordCommand = spyOn(commands, "runWithStdin").mockImplementation(
		async () => {
			throw new Error("passwd failed");
		},
	);
	try {
		const result = await call(sshStartProcedure, undefined, context());
		expect(result).toEqual({ success: false });
		expect(passwordCommand).toHaveBeenCalled();
		expect(effects).toEqual([]);
		expect(isDisruptiveActionPending()).toBe(false);
	} finally {
		passwordCommand.mockRestore();
		read.mockRestore();
	}
});

test("SSH boot persistence still waits for the slot mirror", async () => {
	// enable/disable adds or removes a symlink in the tree being copied.
	inPhase("syncing");
	sshReports(false);
	const result = await call(
		sshSetPersistentProcedure,
		{ enabled: true },
		context(),
	);
	expect(result).toEqual({ success: false, error: "update_in_progress" });
});

for (const phase of [
	"restarting-services",
	"committing",
	"os-staging",
] as const) {
	test(`SSH start still waits while the update is ${phase}`, async () => {
		inPhase(phase);
		sshReports(true);
		hardeningReports(async () => HARDENED);
		const result = await call(sshStartProcedure, undefined, context());
		expect(result).toEqual({ success: false, error: "update_in_progress" });
		expect(effects).toEqual([]);
	});
}

test("SSH start beside a live stream is still refused during the mirror", async () => {
	inPhase("syncing");
	sshReports(true);
	hardeningReports(async () => HARDENED);
	setStreamLivenessSourceForTest(() => "streaming");
	const result = await call(sshStartProcedure, undefined, context());
	expect(result).toEqual({ success: false, error: "streaming" });
	expect(effects).toEqual([]);
});

test("SSH start with unproven stream liveness is still refused during the mirror", async () => {
	inPhase("syncing");
	sshReports(true);
	hardeningReports(async () => HARDENED);
	setStreamLivenessSourceForTest(() => "unknown");
	const result = await call(sshStartProcedure, undefined, context());
	expect(result).toEqual({
		success: false,
		error: "stream_liveness_unknown",
	});
	expect(effects).toEqual([]);
});
