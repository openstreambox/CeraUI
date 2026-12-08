/*
 * ssh-password-reset.test.ts: a Reset whose save fails.
 *
 * Reset is how an owner takes a password out of use. `resetSshPassword()` may
 * answer only once the account, this process and the settings file hold one
 * password: the new one on success, the previous one on a failure. A save that
 * fails after `passwd` already ran is undone, and what cannot be undone is a
 * standing notice that names what is left, not the 10 s "Failed to reset".
 *
 * Every OS effect is injected through the SshPasswordProvisionDeps seam. All
 * passwords and shadow entries here are made up, and they are compared as
 * equal or not equal only, so a failing assertion prints none of them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	getConfig,
	getConfigFilePath,
	loadConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	getSshPasswordHash,
	resetSshPassword,
	type SshPasswordProvisionDeps,
	setSshPasswordHash,
} from "../modules/system/ssh.ts";
import type { MessageSocket } from "../modules/ui/message-socket.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

const USER = "produser";
const PREVIOUS = "previous-made-up";
const PREVIOUS_ENTRY = "$y$made-up$previous";
const STANDING = "ssh_pass_reset_unsettled";

type Notice = { name: string; duration: number; is_persistent: boolean };

/** A client socket that records the notices sent to it alone. */
function client(notices: Notice[]): MessageSocket {
	return {
		data: { senderId: "fixture-sender" },
		send: (frame: string) => {
			const show = JSON.parse(frame).notification?.show ?? [];
			notices.push(...show);
		},
	} as unknown as MessageSocket;
}

/**
 * The account, the file and the calls made on them. `passwd` gives each
 * password an entry of its own, as a new salt does on a device.
 */
function device(options: {
	savedPassword?: string | undefined;
	failSaves?: number;
	failApplyOf?: string;
	unreadableFile?: boolean;
}) {
	const state = {
		applied: [] as string[],
		account: PREVIOUS as string,
		saves: 0,
		savedPassword: options.savedPassword,
		statusRefreshes: 0,
	};
	let failSaves = options.failSaves ?? 0;
	const deps: SshPasswordProvisionDeps = {
		readShadow: () =>
			`root:!:19000:0:99999:7:::\n${USER}:$y$made-up$${state.applied.length}:19000:0:99999:7:::\n`,
		applyPassword: async (_user, password) => {
			if (password === options.failApplyOf)
				throw new Error("passwd exited with code 1");
			state.applied.push(password);
			state.account = password;
		},
		persist: () => {
			state.saves++;
			if (failSaves > 0) {
				failSaves--;
				throw new Error("ENOSPC: no space left on device");
			}
			state.savedPassword = getConfig().ssh_pass;
		},
		readSavedPassword: async () => {
			if (options.unreadableFile) throw new Error("EIO: i/o error");
			return state.savedPassword;
		},
		refreshStatus: async () => {
			state.statusRefreshes++;
		},
	};
	return { state, deps };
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
	setup.ssh_user = USER;
	getConfig().ssh_pass = PREVIOUS;
	setSshPasswordHash(PREVIOUS_ENTRY);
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
	if (notificationExists(STANDING)) notificationRemove(STANDING);
});

describe("resetSshPassword: the save succeeds", () => {
	test("account, process and file hold the new password", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toMatch(/^[A-Za-z0-9]{20}$/);
		expect(state.applied).toHaveLength(1);
		expect(state.account === password).toBe(true);
		expect(getConfig().ssh_pass === password).toBe(true);
		expect(state.savedPassword === password).toBe(true);
		expect(getSshPasswordHash() === "$y$made-up$1").toBe(true);
		expect(notices).toHaveLength(0);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("a failed status refresh after the save does not report a failure", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), {
			...deps,
			refreshStatus: async () => {
				throw new Error("status probe failed");
			},
		});

		expect(password).toBeDefined();
		expect(state.savedPassword === password).toBe(true);
		expect(notices).toHaveLength(0);
	});
});

describe("resetSshPassword: the save fails", () => {
	test("the previous password is put back and the Reset reports a failure", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS, failSaves: 1 });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		// `passwd` ran twice: the new password, then the previous one again.
		expect(state.applied).toHaveLength(2);
		expect(state.applied[0] === PREVIOUS).toBe(false);
		expect(state.applied[1] === PREVIOUS).toBe(true);
		expect(state.account === PREVIOUS).toBe(true);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(state.savedPassword === PREVIOUS).toBe(true);
		// The entry `passwd` made when it put the password back, not the old one.
		expect(getSshPasswordHash() === "$y$made-up$2").toBe(true);
		// The file already held the previous password: no second write.
		expect(state.saves).toBe(1);
		expect(state.statusRefreshes).toBe(1);

		expect(notices.map((n) => [n.name, n.duration])).toEqual([
			["ssh_pass_reset", 10],
		]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("a write that failed with the new file in place is written again", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];
		let saves = 0;

		const password = await resetSshPassword(client(notices), {
			...deps,
			persist: () => {
				saves++;
				state.savedPassword = getConfig().ssh_pass;
				// The first write replaced the file and then failed.
				if (saves === 1) throw new Error("EIO: fsync failed");
			},
		});

		expect(password).toBeUndefined();
		expect(saves).toBe(2);
		expect(state.account === PREVIOUS).toBe(true);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(state.savedPassword === PREVIOUS).toBe(true);
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("without a previous password nothing is put back and none is kept", async () => {
		getConfig().ssh_pass = undefined;
		setSshPasswordHash(undefined);
		const { state, deps } = device({ failSaves: 1 });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(1);
		expect(getConfig().ssh_pass).toBeUndefined();
		expect(getSshPasswordHash()).toBeUndefined();
		expect(state.savedPassword).toBeUndefined();
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});
});

describe("resetSshPassword: the failed save cannot be undone", () => {
	test("a failed put-back is a standing notice, not the 10 s one", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			failApplyOf: PREVIOUS,
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		// The account keeps the new password; process and file keep the previous.
		expect(state.account === PREVIOUS).toBe(false);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(getSshPasswordHash() === PREVIOUS_ENTRY).toBe(true);
		expect(state.savedPassword === PREVIOUS).toBe(true);
		expect(state.statusRefreshes).toBe(1);

		expect(notices).toHaveLength(0);
		const standing = notificationExists(STANDING);
		expect(standing?.type).toBe("error");
		expect(standing?.duration).toBe(0);
		expect(standing?.isPersistent).toBe(true);
		expect(standing?.msg).toContain("could not be put back");
		expect(standing?.msg).toContain("until the next restart");
	});

	test("a file that cannot be read is a standing notice", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			unreadableFile: true,
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(state.account === PREVIOUS).toBe(true);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(notices).toHaveLength(0);
		const standing = notificationExists(STANDING);
		expect(standing?.msg).toContain("could not be checked");
		expect(standing?.msg).not.toContain("could not be put back");
	});

	test("the next Reset that works takes the standing notice away", async () => {
		const failing = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			failApplyOf: PREVIOUS,
		});
		await resetSshPassword(client([]), failing.deps);
		expect(notificationExists(STANDING)).toBeDefined();

		const working = device({ savedPassword: PREVIOUS });
		const password = await resetSshPassword(client([]), working.deps);

		expect(password).toBeDefined();
		expect(notificationExists(STANDING)).toBeUndefined();
	});
});

describe("resetSshPassword: one after another", () => {
	test("a second Reset started meanwhile puts back the first one's password", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		let saves = 0;
		const sequenced: SshPasswordProvisionDeps = {
			...deps,
			// Slow `passwd`, so the two Resets would overlap if they could.
			applyPassword: async (user, password) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				await deps.applyPassword(user, password);
			},
			persist: () => {
				saves++;
				if (saves === 2) throw new Error("ENOSPC: no space left on device");
				state.savedPassword = getConfig().ssh_pass;
			},
		};

		const [first, second] = await Promise.all([
			resetSshPassword(client([]), sequenced),
			resetSshPassword(client([]), sequenced),
		]);

		expect(first).toBeDefined();
		expect(second).toBeUndefined();
		// First: new. Second: its own new one, then the first one's again.
		expect(state.applied).toHaveLength(3);
		expect(state.applied[2] === first).toBe(true);
		expect(state.account === first).toBe(true);
		expect(getConfig().ssh_pass === first).toBe(true);
		expect(state.savedPassword === first).toBe(true);
	});
});

describe("resetSshPassword: settings that are not available", () => {
	let dir: string;
	let previousPath: string;

	beforeEach(() => {
		previousPath = getConfigFilePath();
		dir = mkdtempSync(join(tmpdir(), "ssh-password-reset-"));
	});

	afterEach(async () => {
		writeFileSync(join(dir, "config.json"), "{}");
		await loadConfig();
		setConfigFilePath(previousPath);
		rmSync(dir, { recursive: true, force: true });
	});

	test("the account is not touched", async () => {
		// A settings file the backend refuses to read: a member named twice.
		setConfigFilePath(join(dir, "config.json"));
		writeFileSync(
			join(dir, "config.json"),
			'{"modem_provisioning":false,"modem_provisioning":true}',
		);
		await expect(loadConfig()).rejects.toThrow();

		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];
		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(0);
		expect(state.saves).toBe(0);
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});
});
