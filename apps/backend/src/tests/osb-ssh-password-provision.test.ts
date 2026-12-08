/*
 * osb-ssh-password-provision.test.ts: who gets a first SSH password, and when.
 *
 * `ensureSshPasswordProvisioned()` makes a password on a device that has none.
 * These cases cover the edges of "has none": settings whose `ssh_pass` is
 * empty, a Reset that is already making one, and an account that must never
 * get one.
 *
 * Every OS effect is injected through the SshPasswordProvisionDeps seam. All
 * passwords and shadow entries here are made up, and generated passwords are
 * compared as equal or not equal only, so a failing assertion prints none.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logger } from "../helpers/logger.ts";
import {
	getConfig,
	getConfigFilePath,
	loadConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	ensureSshPasswordProvisioned,
	getSshPasswordHash,
	resetSshPassword,
	resetSshPasswordStateForTest,
	type SshPasswordProvisionDeps,
	setSshAccountListReader,
	setSshPasswordHash,
} from "../modules/system/ssh.ts";
import type { MessageSocket } from "../modules/ui/message-socket.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

function shadowLine(user: string, hash: string): string {
	return `root:!:19000:0:99999:7:::\n${user}:${hash}:19000:0:99999:7:::\n`;
}

function captureApply(
	calls: Array<{ user: string; password: string }>,
): SshPasswordProvisionDeps["applyPassword"] {
	return async (user, password) => {
		calls.push({ user, password });
	};
}

// A made-up account list: the account of these tests as an ordinary one.
const ACCOUNTS =
	"root:x:0:0:root:/root:/bin/sh\nproduser:x:1000:1000::/home/produser:/bin/sh\n";

/** What a failing `passwd` writes here. It must reach no log line. */
const PASSWD_OUTPUT = "made-up-passwd-output";

/** Every line the backend logs while `run` runs, at any level. */
async function linesLoggedBy(run: () => Promise<unknown>): Promise<string[]> {
	const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
		spyOn(logger, level),
	);
	try {
		await run();
		return spies.flatMap((spy) =>
			spy.mock.calls.map((call) => JSON.stringify(call)),
		);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

let savedNodeEnv: string | undefined;
let savedMockMode: string | undefined;
let savedDeviceType: string | undefined;
let savedSshUser: string | undefined;
let savedSshPass: string | undefined;
let savedSshPasswordHash: string | undefined;

beforeEach(() => {
	savedNodeEnv = process.env.NODE_ENV;
	savedMockMode = process.env.MOCK_MODE;
	savedDeviceType = process.env.CERALIVE_DEVICE_TYPE;
	savedSshUser = setup.ssh_user;
	savedSshPass = getConfig().ssh_pass;
	savedSshPasswordHash = getSshPasswordHash();

	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	delete process.env.CERALIVE_DEVICE_TYPE;
	setSshAccountListReader(() => ACCOUNTS);
});

afterEach(() => {
	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	restore("NODE_ENV", savedNodeEnv);
	restore("MOCK_MODE", savedMockMode);
	restore("CERALIVE_DEVICE_TYPE", savedDeviceType);
	setup.ssh_user = savedSshUser;
	getConfig().ssh_pass = savedSshPass;
	setSshPasswordHash(savedSshPasswordHash);
	resetSshPasswordStateForTest();
	if (notificationExists("ssh_pass_provision"))
		notificationRemove("ssh_pass_provision");
});

describe("settings with an empty password", () => {
	let dir: string;
	let file: string;
	let previousPath: string;

	beforeEach(() => {
		previousPath = getConfigFilePath();
		dir = mkdtempSync(join(tmpdir(), "osb-ssh-password-provision-"));
		file = join(dir, "config.json");
		setConfigFilePath(file);
	});

	afterEach(async () => {
		writeFileSync(file, "{}");
		await loadConfig();
		setConfigFilePath(previousPath);
		rmSync(dir, { recursive: true, force: true });
	});

	test("an empty ssh_pass counts as none: one is made and saved", async () => {
		setup.ssh_user = "produser";
		// `passwd` refuses an empty password, so this file could never be put
		// onto the account. The rest of it is still the owner's settings.
		writeFileSync(file, '{"ssh_pass":"","max_br":4321}');
		await loadConfig();

		expect(Object.hasOwn(getConfig(), "ssh_pass")).toBe(false);
		expect(getConfig().max_br).toBe(4321);

		const calls: Array<{ user: string; password: string }> = [];
		// The real save, into the settings file above.
		await ensureSshPasswordProvisioned({
			readShadow: () => shadowLine("produser", "$y$made-up$entry"),
			applyPassword: captureApply(calls),
			refreshStatus: async () => {},
		});

		expect(calls).toHaveLength(1);
		const applied = calls[0]?.password ?? "";
		expect(/^[A-Za-z0-9]{20}$/.test(applied)).toBe(true);
		expect(getConfig().ssh_pass === applied).toBe(true);
		const saved = JSON.parse(readFileSync(file, "utf8"));
		expect(saved.ssh_pass === applied).toBe(true);
		expect(saved.max_br).toBe(4321);
	});
});

describe("a Reset is already under way", () => {
	test("no second password is made once the Reset made one", async () => {
		setup.ssh_user = "produser";
		getConfig().ssh_pass = undefined;
		setSshPasswordHash(undefined);

		const calls: Array<{ user: string; password: string }> = [];
		const deps: SshPasswordProvisionDeps = {
			readShadow: () => shadowLine("produser", "$y$made-up$entry"),
			// Slow `passwd`: provisioning is called while the Reset still runs.
			applyPassword: async (user, password) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				calls.push({ user, password });
			},
			persist: () => {},
			readSavedPassword: async () => getConfig().ssh_pass,
			refreshStatus: async () => {},
		};
		const socket = {
			data: { senderId: "fixture-sender" },
			send: () => {},
		} as unknown as MessageSocket;

		const [password] = await Promise.all([
			resetSshPassword(socket, deps),
			ensureSshPasswordProvisioned(deps),
		]);

		expect(password).toBeDefined();
		expect(calls).toHaveLength(1);
		expect(getConfig().ssh_pass === password).toBe(true);
	});
});

describe("passwd fails for the first password", () => {
	test("what passwd wrote never reaches the log, only its exit status", async () => {
		setup.ssh_user = "produser";
		getConfig().ssh_pass = undefined;
		setSshPasswordHash(undefined);

		const logged = await linesLoggedBy(() =>
			ensureSshPasswordProvisioned({
				readShadow: () => shadowLine("produser", "!"),
				applyPassword: async () => {
					throw Object.assign(
						new Error(`passwd exited with code 10: ${PASSWD_OUTPUT}`),
						{ code: 10 },
					);
				},
				persist: () => {},
				refreshStatus: async () => {},
			}),
		);

		expect(getConfig().ssh_pass).toBeUndefined();
		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(logged.some((line) => line.includes("exit status 10"))).toBe(true);
		expect(
			notificationExists("ssh_pass_provision")?.msg.includes(PASSWD_OUTPUT),
		).toBe(false);
	});
});

describe("an account that must not get a password", () => {
	test("root gets none", async () => {
		setup.ssh_user = "root";
		getConfig().ssh_pass = undefined;
		setSshPasswordHash(undefined);

		const calls: Array<{ user: string; password: string }> = [];
		await ensureSshPasswordProvisioned({
			readShadow: () => "root:!:19000:0:99999:7:::\n",
			applyPassword: captureApply(calls),
			persist: () => {},
			refreshStatus: async () => {},
		});

		expect(calls).toHaveLength(0);
		expect(getConfig().ssh_pass).toBeUndefined();
	});

	test("an account with the user id 0 under another name gets none", async () => {
		setSshAccountListReader(
			() => "root:x:0:0:root:/root:/bin/sh\nproduser:x:0:0::/root:/bin/sh\n",
		);
		setup.ssh_user = "produser";
		getConfig().ssh_pass = undefined;
		setSshPasswordHash(undefined);

		const calls: Array<{ user: string; password: string }> = [];
		await ensureSshPasswordProvisioned({
			readShadow: () => shadowLine("produser", "!"),
			applyPassword: captureApply(calls),
			persist: () => {},
			refreshStatus: async () => {},
		});

		expect(calls).toHaveLength(0);
		expect(getConfig().ssh_pass).toBeUndefined();
	});
});
