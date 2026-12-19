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
import { carryingTracker } from "../modules/system/carrying.ts";
import { isDisruptiveActionPending } from "../modules/system/disruptive-action-reservation.ts";
import {
	resetSshAccountListReader,
	resetSshServiceRunner,
	setSshAccountListReader,
	setSshServiceRunner,
} from "../modules/system/ssh.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import { resetOrchestratorRuntimeForTest } from "../modules/system/update-orchestrator/runtime.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { notificationRemove } from "../modules/ui/notifications.ts";
import {
	sshSetPersistentProcedure,
	sshStartProcedure,
	sshStopProcedure,
} from "../rpc/procedures/system.procedure.ts";

let dir = "";
const env = { ...process.env };
const password = getConfig().ssh_pass;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "power-ssh-"));
	setConfigFilePath(join(dir, "config.json"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	notificationRemove("disruptive_action_refused");
});
afterEach(() => {
	resetSshServiceRunner();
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

for (const action of ["start", "stop", "persist"] as const) {
	test(`SSH ${action} broadcasts the translated disruptive refusal`, async () => {
		// Given current live evidence, not an idle snapshot.
		updateStatus(true);
		const broadcast = spyOn(notifications, "notificationBroadcast");
		// When the actual RPC procedure refuses.
		const context = buildControlContext();
		const result =
			action === "persist"
				? await call(sshSetPersistentProcedure, { enabled: true }, { context })
				: await call(
						action === "start" ? sshStartProcedure : sshStopProcedure,
						undefined,
						{ context },
					);
		// Then the existing machine reason also reaches the translated dismissible surface.
		expect(result).toEqual({ success: false, error: "streaming" });
		expect(broadcast).toHaveBeenCalledWith(
			"disruptive_action_refused",
			"warning",
			expect.any(String),
			10,
			false,
			true,
			false,
			"notifications.disruptiveActionClientTraffic",
		);
		broadcast.mockRestore();
	});
}

async function refusalUnderUnknown(): Promise<unknown[] | undefined> {
	setStreamLivenessSourceForTest(() => "unknown");
	const broadcast = spyOn(notifications, "notificationBroadcast");
	try {
		const result = await call(sshStartProcedure, undefined, {
			context: buildControlContext(),
		});
		expect(result).toEqual({
			success: false,
			error: "stream_liveness_unknown",
		});
		return broadcast.mock.calls.find(
			([name]) => name === "disruptive_action_refused",
		);
	} finally {
		broadcast.mockRestore();
		setStreamLivenessSourceForTest(null);
	}
}

test("SSH start beside an unconfirmed own stream offers Stop Stream", async () => {
	const refusal = await refusalUnderUnknown();
	expect(refusal?.[7]).toBe("notifications.disruptiveActionStreamUnconfirmed");
	expect(refusal?.[2]).toContain("Stop Stream");
});

test("SSH start while client traffic is still checked says to wait, not to stop", async () => {
	// The box's own session is idle; only a client session is unreadable.
	carryingTracker.session("ssh-test", null, performance.now());
	const broadcast = spyOn(notifications, "notificationBroadcast");
	try {
		const result = await call(sshStartProcedure, undefined, {
			context: buildControlContext(),
		});
		expect(result).toEqual({
			success: false,
			error: "stream_liveness_unknown",
		});
		const refusal = broadcast.mock.calls.find(
			([name]) => name === "disruptive_action_refused",
		);
		expect(refusal?.[7]).toBe("notifications.disruptiveActionCarryingChecking");
		expect(refusal?.[2]).toContain("still checking");
		expect(refusal?.[2]).not.toContain("Stop Stream");
	} finally {
		broadcast.mockRestore();
		carryingTracker.session("ssh-test", false, performance.now());
	}
});

test("SSH start rechecks after password provisioning before service submission", async () => {
	// Given password provisioning held without any real credential I/O.
	getConfig().ssh_pass = undefined;
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<string>();
	const passwordCommand = spyOn(commands, "runWithStdin").mockImplementation(
		() => {
			entered.resolve();
			return finished.promise;
		},
	);
	const file = Bun.file;
	writeFileSync(join(dir, "shadow"), "ceralive:$6$fixture:1:0:99999:7:::\n");
	// A password is only set for an account that the account list holds as an
	// ordinary one, and the host that runs this test need not have it.
	setSshAccountListReader(
		() => "ceralive:x:1000:1000::/home/ceralive:/bin/sh\n",
	);
	const read = spyOn(Bun, "file").mockImplementation((path, options) => {
		if (path === "/etc/shadow") return file(join(dir, "shadow"), options);
		if (typeof path === "number") return file(path, options);
		if (typeof path === "string" || path instanceof URL)
			return file(path, options);
		return file(path, options);
	});
	const effects: string[] = [];
	setSshServiceRunner(async (action) => {
		effects.push(action);
	});
	try {
		const request = call(sshStartProcedure, undefined, {
			context: buildControlContext(),
		});
		await entered.promise;
		// When stream liveness becomes live before the provisioning continuation.
		updateStatus(true);
		finished.resolve("");
		const result = await request;
		// Then no service command follows stale admission.
		expect(effects).toEqual([]);
		expect(result).toEqual({ success: false, error: "streaming" });
		// And the refusal leaves nothing held for a command that never ran.
		expect(isDisruptiveActionPending()).toBe(false);
	} finally {
		passwordCommand.mockRestore();
		read.mockRestore();
		resetSshAccountListReader();
	}
});
