import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { getConfig, getConfigFilePath } from "../modules/config.ts";
import { routeCommand } from "../modules/remote-control/command-router.ts";
import {
	CommandSchema,
	PROTOCOL_VERSION,
	type Result,
} from "../modules/remote-control/protocol.ts";
import {
	handleSelfFencingConfirm,
	resetSelfFencingState,
} from "../modules/remote-control/self-fencing.ts";
import { buildMsg } from "../modules/ui/websocket-server.ts";
import { object, secrets } from "./helpers/remote-privacy-cases.ts";
import { usePrivacyConfig } from "./helpers/remote-privacy-config.ts";
import {
	authenticateRemote,
	useRemotePrivacySocket,
} from "./helpers/remote-privacy-socket.ts";

usePrivacyConfig();
useRemotePrivacySocket();
afterEach(resetSelfFencingState);

test("SSH credentials stay private while explicit registered config saves work", async () => {
	const remote = await authenticateRemote();
	const initial = remote.sent.find((frame) => "config" in JSON.parse(frame));
	const config: unknown = JSON.parse(initial ?? "{}").config;
	if (!object(config)) throw new Error("missing remote config");
	expect(config).not.toHaveProperty("ssh_pass");
	expect(config).not.toHaveProperty("pairing_secret");

	// The SSH dialog displays/resets passwords; the existing generic config
	// transaction is the remote protocol's stored-parameter write path.
	const password = "new-owner-password";
	const command = CommandSchema.parse({
		v: PROTOCOL_VERSION,
		kind: "command",
		type: "network.reconfig",
		cid: "43fcb783-4ad0-4980-a260-d1fd5f831413",
		role: "owner",
		self_fencing: true,
		payload: { ...config, ssh_pass: password },
	});
	const results: Result[] = [];
	await routeCommand(command, {
		sendResult: (frame) => {
			results.push(frame);
			return true;
		},
		selfFencing: { admitDisruptiveAction: async () => ({ ok: true }) },
	});
	await handleSelfFencingConfirm(command.cid);

	expect(results).toHaveLength(2);
	for (const frame of results) {
		expect(frame.payload.ok).toBe(true);
		expect(frame.payload.applied).not.toHaveProperty("ssh_pass");
		expect(frame.payload.applied).not.toHaveProperty("pairing_secret");
	}
	const persisted = JSON.parse(await readFile(getConfigFilePath(), "utf8"));
	expect(persisted.ssh_pass).toBe(password);
	expect(persisted.pairing_secret).toBe(secrets.pairing_secret);
	remote.sent.length = 0;
	remote.send(buildMsg("config", getConfig()));
	expect(JSON.parse(remote.sent[0] ?? "{}").config).not.toHaveProperty(
		"ssh_pass",
	);
	expect(remote.sent.join("\n")).not.toContain(secrets.pairing_secret);
});

test.each(["before", "after"])(
	"the network watchdog rolls back when it expires %s the legacy SSH save is confirmed",
	async (expiry) => {
		getConfig().country = "BO";
		const network = CommandSchema.parse({
			v: PROTOCOL_VERSION,
			kind: "command",
			type: "network.reconfig",
			cid: crypto.randomUUID(),
			role: "owner",
			self_fencing: true,
			payload: { country: "US" },
		});
		const rollback = Promise.withResolvers<Result["payload"]>();
		// Results withhold both fields, so record what the rollback settled on.
		let settled: unknown;
		let expireNetwork: (() => void) | undefined;
		await routeCommand(network, {
			sendResult: (frame) => {
				if (!frame.self_fencing) {
					const saved = JSON.parse(readFileSync(getConfigFilePath(), "utf8"));
					settled = {
						live: {
							country: getConfig().country,
							ssh_pass: getConfig().ssh_pass,
						},
						saved: { country: saved.country, ssh_pass: saved.ssh_pass },
					};
					rollback.resolve(frame.payload);
				}
				return true;
			},
			selfFencing: {
				admitDisruptiveAction: async () => ({ ok: true }),
				setTimer: (watchdog) => {
					expireNetwork = watchdog;
					const handle = setTimeout(() => {}, 0);
					clearTimeout(handle);
					return handle;
				},
			},
		});
		if (expireNetwork === undefined)
			throw new Error("missing network watchdog");
		const remote = await authenticateRemote();
		const initial = remote.sent.find((frame) => "config" in JSON.parse(frame));
		const config: unknown = JSON.parse(initial ?? "{}").config;
		if (!object(config)) throw new Error("missing remote config");
		// The remote status allowlist sends neither field; the provisional value is live.
		expect(config).not.toHaveProperty("country");
		expect(config).not.toHaveProperty("ssh_pass");
		expect(getConfig().country).toBe("US");

		const password = `${secrets.ssh_pass}-owner-edit`;
		// A legacy full-config save echoes the provisional country it last saw.
		const sshSave = CommandSchema.parse({
			...network,
			cid: crypto.randomUUID(),
			payload: { ...config, country: "US", ssh_pass: password },
		});
		const saved = Promise.withResolvers<Result["payload"]>();
		let committedPassword: unknown;
		await routeCommand(sshSave, {
			sendResult: (frame) => {
				if (!frame.self_fencing) {
					committedPassword = getConfig().ssh_pass;
					saved.resolve(frame.payload);
				}
				return true;
			},
			selfFencing: { admitDisruptiveAction: async () => ({ ok: true }) },
		});
		if (expiry === "before") {
			expireNetwork();
			await rollback.promise;
		}
		await handleSelfFencingConfirm(sshSave.cid);
		if (expiry === "after") expireNetwork();

		const committed = await saved.promise;
		expect(committed.ok).toBe(true);
		expect(committed.reverted).toBe(false);
		expect(committedPassword).toBe(password);
		const reverted = await rollback.promise;
		expect(reverted.ok).toBe(true);
		expect(reverted.reverted).toBe(true);
		// Checked when the rollback settles, so a later confirm cannot repair it.
		expect(settled).toEqual({
			live: { country: "BO", ssh_pass: password },
			saved: { country: "BO", ssh_pass: password },
		});
		// Results never echo either field; the live and saved config show the outcome.
		for (const result of [committed, reverted]) {
			expect(result.applied).not.toHaveProperty("country");
			expect(result.applied).not.toHaveProperty("ssh_pass");
			expect(JSON.stringify(result)).not.toContain(password);
		}
		expect(getConfig().country).toBe("BO");
		expect(getConfig().ssh_pass).toBe(password);
		const persisted = JSON.parse(await readFile(getConfigFilePath(), "utf8"));
		expect(persisted.country).toBe("BO");
		expect(persisted.ssh_pass).toBe(password);
	},
);
