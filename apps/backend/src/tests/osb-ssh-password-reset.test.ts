/*
 * osb-ssh-password-reset.test.ts: a Reset whose save fails.
 *
 * Reset is how an owner takes a password out of use. `resetSshPassword()` may
 * answer only once the account, this process and the settings file hold one
 * password: the new one on success, the previous one on a failure. A save that
 * fails after `passwd` already ran is undone, and what cannot be undone is a
 * standing notice that names what is left, not the 10 s "Failed to reset". The
 * previous password goes back only onto an account whose entry, read before
 * the Reset, was the saved one.
 *
 * Every OS effect is injected through the SshPasswordProvisionDeps seam. All
 * passwords and shadow entries here are made up, and they are compared as
 * equal or not equal only, so a failing assertion prints none of them.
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
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	classifySshAccount,
	ensureSshPasswordSynced,
	getSshPasswordHash,
	getSshStatus,
	resetMockSshState,
	resetSshPassword,
	resetSshPasswordStateForTest,
	type SshPasswordProvisionDeps,
	setSshAccountListReader,
	setSshPasswordHash,
	sshPasswordSyncRetryForTest,
} from "../modules/system/ssh.ts";
import type { MessageSocket } from "../modules/ui/message-socket.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

const USER = "produser";
const PREVIOUS = "previous-made-up";
const PREVIOUS_ENTRY = "$y$made-up$previous";
const STANDING = "ssh_pass_reset_unsettled";
/** What a failing `passwd` writes here. It must reach no log line. */
const PASSWD_OUTPUT = "made-up-passwd-output";
const START_STEP_ERROR = "ssh_pass_sync";

type Notice = { name: string; duration: number; is_persistent: boolean };

/** A made-up account list in which `user` has the user id `uid`. */
function accountList(user: string, uid: string): string {
	return `root:x:0:0:root:/root:/bin/sh\n${user}:x:${uid}:${uid}::/home/${user}:/bin/sh\n`;
}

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
 * password an entry of its own, as a new salt does on a device. Before the
 * first `passwd` the account has the saved entry, unless `entryBefore` names
 * another one or `unreadableBefore` says it cannot be read then.
 */
function device(options: {
	savedPassword?: string | undefined;
	failSaves?: number;
	failApplyOf?: string;
	unreadableFile?: boolean;
	entryBefore?: string;
	unreadableBefore?: boolean;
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
		readShadow: () => {
			const before = state.applied.length === 0;
			if (before && options.unreadableBefore) throw new Error("EIO: i/o error");
			const entry = before
				? (options.entryBefore ?? PREVIOUS_ENTRY)
				: `$y$made-up$${state.applied.length}`;
			return `root:!:19000:0:99999:7:::\n${USER}:${entry}:19000:0:99999:7:::\n`;
		},
		applyPassword: async (_user, password) => {
			if (password === options.failApplyOf)
				throw Object.assign(
					new Error(`passwd exited with code 10: ${PASSWD_OUTPUT}`),
					{ code: 10 },
				);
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
	setup.ssh_user = USER;
	getConfig().ssh_pass = PREVIOUS;
	setSshPasswordHash(PREVIOUS_ENTRY);
	setSshAccountListReader(() => accountList(USER, "1000"));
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
	resetMockSshState();
	for (const name of [STANDING, START_STEP_ERROR])
		if (notificationExists(name)) notificationRemove(name);
});

describe("resetSshPassword: the save succeeds", () => {
	test("account, process and file hold the new password", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(/^[A-Za-z0-9]{20}$/.test(password ?? "")).toBe(true);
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

	test("a save by another writer while the new entry is read stores the previous pair", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		// What a save at that moment would write: this process's pair.
		const pairs: Array<{ previousPassword: boolean; previousEntry: boolean }> =
			[];

		const password = await resetSshPassword(client([]), {
			...deps,
			readShadow: async () => {
				await Promise.resolve();
				if (state.applied.length > 0)
					pairs.push({
						previousPassword: getConfig().ssh_pass === PREVIOUS,
						previousEntry: getSshPasswordHash() === PREVIOUS_ENTRY,
					});
				return deps.readShadow();
			},
		});

		expect(password).toBeDefined();
		// Never the new password beside the previous entry.
		expect(pairs).toEqual([{ previousPassword: true, previousEntry: true }]);
		expect(getConfig().ssh_pass === password).toBe(true);
		expect(getSshPasswordHash() === "$y$made-up$1").toBe(true);
	});

	test("the error of a failed start step is taken away too", async () => {
		notificationBroadcast(START_STEP_ERROR, "error", "made-up", 0, true);
		const { deps } = device({ savedPassword: PREVIOUS });

		const password = await resetSshPassword(client([]), deps);

		expect(password).toBeDefined();
		expect(notificationExists(START_STEP_ERROR)).toBeUndefined();
	});
});

describe("resetSshPassword: an account that must not get a password", () => {
	test("root is refused before passwd runs", async () => {
		setup.ssh_user = "root";
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(0);
		expect(state.saves).toBe(0);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(notices.map((n) => [n.name, n.duration])).toEqual([
			["ssh_pass_reset", 10],
		]);
	});

	test("an account with the user id 0 under another name is refused too", async () => {
		setSshAccountListReader(() => accountList(USER, "0"));
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(0);
		expect(state.saves).toBe(0);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(notices.map((n) => [n.name, n.duration])).toEqual([
			["ssh_pass_reset", 10],
		]);
	});

	test("an account list that cannot be read refuses, since the id is unknown", async () => {
		setSshAccountListReader(() => {
			throw new Error("EIO: i/o error");
		});
		const { state, deps } = device({ savedPassword: PREVIOUS });

		const password = await resetSshPassword(client([]), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(0);
	});

	test("an account that the list does not hold is refused, since the id is unknown", async () => {
		setSshAccountListReader(() => accountList("another", "1000"));
		const { state, deps } = device({ savedPassword: PREVIOUS });

		const password = await resetSshPassword(client([]), deps);

		expect(password).toBeUndefined();
		expect(state.applied).toHaveLength(0);
	});

	test("the account is looked at again at the moment passwd would run", async () => {
		// Ordinary when the Reset begins, the user id 0 by the time it is its turn.
		let reads = 0;
		setSshAccountListReader(() =>
			accountList(USER, reads++ === 0 ? "1000" : "0"),
		);
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(reads).toBeGreaterThan(1);
		expect(state.applied).toHaveLength(0);
		expect(state.saves).toBe(0);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(notices.map((n) => [n.name, n.duration])).toEqual([
			["ssh_pass_reset", 10],
		]);
	});

	test("the user id is read from the account's own lines", () => {
		expect(classifySshAccount(accountList(USER, "1000"), USER)).toBe(
			"ordinary",
		);
		expect(classifySshAccount(accountList(USER, "0"), USER)).toBe("user-id-0");
		// Not `root`'s line, and not a longer name that begins the same.
		expect(classifySshAccount(accountList(`${USER}2`, "0"), USER)).toBe(
			"not-listed",
		);
		// A second line for the same name counts as well.
		expect(
			classifySshAccount(
				`${accountList(USER, "1000")}${USER}:x:0:0::/root:/bin/sh\n`,
				USER,
			),
		).toBe("user-id-0");
		// An id that is no plain number says nothing, so it counts as 0.
		expect(classifySshAccount(accountList(USER, "+0"), USER)).toBe("user-id-0");
		expect(classifySshAccount(`${USER}:x\n`, USER)).toBe("user-id-0");
		expect(classifySshAccount("", USER)).toBe("not-listed");
	});
});

describe("resetSshPassword: passwd or its entry fails", () => {
	test("an unreadable refresh still disables Copy after passwd changes the entry and fails", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const unreadable = () => {
			throw new Error("shadow unavailable");
		};
		const password = await resetSshPassword(client([]), {
			...deps,
			applyPassword: async (user, given) => {
				await deps.applyPassword(user, given);
				throw new Error("passwd exited with code 1");
			},
			refreshStatus: async () => {
				const status = await getSshStatus({
					systemctlIsActive: async () => ({ stdout: "active", stderr: "" }),
					systemctlIsEnabled: async () => ({ stdout: "enabled", stderr: "" }),
					readShadow: unreadable,
					broadcast: () => {},
				});
				expect(status?.user_pass).toBe(true);
				state.statusRefreshes++;
			},
		});
		expect(password).toBeUndefined();
		expect(state.statusRefreshes).toBe(1);
	});

	test("a boot retry clears the reset warning once the saved password is restored", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			entryBefore: "$y$made-up$other",
		});
		const retry = Promise.withResolvers<void>();
		try {
			let first = true;
			const synced = await ensureSshPasswordSynced({
				...deps,
				applyPassword: async (user, password) => {
					if (first) {
						first = false;
						throw new Error("passwd exited with code 1");
					}
					await deps.applyPassword(user, password);
				},
				retryDelaysMs: [1],
				sleep: () => retry.promise,
				afterLateSync: async () => {},
			});
			expect(synced).toBe(false);
			// Substitute a successful retry after Reset has finished.
			expect(await resetSshPassword(client([]), deps)).toBeUndefined();
			expect(notificationExists(STANDING)?.msg).toContain(
				"until the next restart",
			);
		} finally {
			retry.resolve();
			await sshPasswordSyncRetryForTest();
		}
		expect(state.account).toBe(PREVIOUS);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("a passwd that reports a failure but changed the account: nothing is put back, the state is said", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), {
			...deps,
			applyPassword: async (_user, given) => {
				// On the account, yet refused.
				state.applied.push(given);
				state.account = given;
				throw new Error("passwd exited with code 1");
			},
		});

		expect(password).toBeUndefined();
		// No second `passwd`: the previous password is not put onto an account
		// whose state is not known.
		expect(state.applied).toHaveLength(1);
		expect(state.applied.some((given) => given === PREVIOUS)).toBe(false);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(getSshPasswordHash() === PREVIOUS_ENTRY).toBe(true);
		expect(state.saves).toBe(0);
		expect(state.statusRefreshes).toBe(1);
		// Standing and for every client, not the 10 s notice.
		expect(notices).toHaveLength(0);
		const standing = notificationExists(STANDING);
		expect(standing?.type).toBe("error");
		expect(standing?.isPersistent).toBe(true);
		expect(standing?.msg).toContain("is not known");
		expect(standing?.msg).toContain("Reset it again");
	});

	test("what passwd wrote never reaches the log, only its exit status", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });

		const logged = await linesLoggedBy(() =>
			resetSshPassword(client([]), {
				...deps,
				applyPassword: async (_user, given) => {
					state.applied.push(given);
					state.account = given;
					throw Object.assign(
						new Error(`passwd exited with code 10: ${PASSWD_OUTPUT}`),
						{ code: 10 },
					);
				},
			}),
		);

		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(logged.some((line) => line.includes("exit status 10"))).toBe(true);
		expect(notificationExists(STANDING)?.msg.includes(PASSWD_OUTPUT)).toBe(
			false,
		);
	});

	test("nor does it when passwd left the account as it was", async () => {
		const { deps } = device({ savedPassword: PREVIOUS });

		const logged = await linesLoggedBy(() =>
			resetSshPassword(client([]), {
				...deps,
				applyPassword: async () => {
					throw Object.assign(
						new Error(`passwd exited with code 10: ${PASSWD_OUTPUT}`),
						{ code: 10 },
					);
				},
			}),
		);

		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(logged.some((line) => line.includes("exit status 10"))).toBe(true);
	});

	test("a passwd that failed without an exit status is logged as such", async () => {
		const { deps } = device({ savedPassword: PREVIOUS });

		const logged = await linesLoggedBy(() =>
			resetSshPassword(client([]), {
				...deps,
				applyPassword: async () => {
					throw new Error(`spawn failed: ${PASSWD_OUTPUT}`);
				},
			}),
		);

		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(logged.some((line) => line.includes("exit status unknown"))).toBe(
			true,
		);
	});

	test("a refused passwd leaves everything and looks at the account again", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), {
			...deps,
			applyPassword: async () => {
				throw new Error("passwd exited with code 1");
			},
		});

		expect(password).toBeUndefined();
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(getSshPasswordHash() === PREVIOUS_ENTRY).toBe(true);
		expect(state.saves).toBe(0);
		// Should the account have changed all the same, the status shows it.
		expect(state.statusRefreshes).toBe(1);
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("a new entry that cannot be read is a failure, and the previous password goes back", async () => {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), {
			...deps,
			readShadow: () => {
				// Readable before `passwd` ran, not after it.
				if (state.applied.length > 0) throw new Error("EIO: i/o error");
				return deps.readShadow();
			},
		});

		expect(password).toBeUndefined();
		// Nothing was saved without its entry.
		expect(state.saves).toBe(0);
		expect(state.applied).toHaveLength(2);
		expect(state.applied[1] === PREVIOUS).toBe(true);
		expect(state.account === PREVIOUS).toBe(true);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(getSshPasswordHash() === PREVIOUS_ENTRY).toBe(true);
		expect(state.savedPassword === PREVIOUS).toBe(true);
		expect(notices.map((n) => [n.name, n.duration])).toEqual([
			["ssh_pass_reset", 10],
		]);
		expect(notificationExists(STANDING)).toBeUndefined();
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

describe("resetSshPassword: the previous password goes back only onto an account that had it", () => {
	const STATUS_PROBES = {
		systemctlIsActive: async () => ({ stdout: "inactive\n", stderr: "" }),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		broadcast: () => {},
		readShadow: () => {
			throw new Error("EIO: i/o error");
		},
	};

	/** One `passwd` only, the previous pair kept, and the standing notice. */
	async function expectNotPutBack(
		state: ReturnType<typeof device>["state"],
		notices: Notice[],
		previousEntry: string | undefined,
	) {
		expect(state.applied).toHaveLength(1);
		expect(state.applied.some((given) => given === PREVIOUS)).toBe(false);
		expect(state.account === PREVIOUS).toBe(false);
		expect(getConfig().ssh_pass === PREVIOUS).toBe(true);
		expect(getSshPasswordHash() === previousEntry).toBe(true);
		expect(state.savedPassword === PREVIOUS).toBe(true);
		// Standing and for every client, not the 10 s notice.
		expect(notices).toHaveLength(0);
		const standing = notificationExists(STANDING);
		expect(standing?.type).toBe("error");
		expect(standing?.isPersistent).toBe(true);
		expect(standing?.msg).toContain("could not be put back");
		expect(standing?.msg).toContain("until the next restart");
		// The dialog says that the shown password is not set.
		expect((await getSshStatus(STATUS_PROBES))?.user_pass).toBe(true);
	}

	test("another entry than the saved one before the Reset: no second passwd", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			entryBefore: "$y$made-up$another",
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		await expectNotPutBack(state, notices, PREVIOUS_ENTRY);
	});

	test("an entry that could not be read before the Reset: no second passwd", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			unreadableBefore: true,
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		await expectNotPutBack(state, notices, PREVIOUS_ENTRY);
	});

	test("no saved entry to compare with: no second passwd", async () => {
		setSshPasswordHash(undefined);
		const { state, deps } = device({ savedPassword: PREVIOUS, failSaves: 1 });
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		await expectNotPutBack(state, notices, undefined);
	});

	test("neither a saved entry nor a readable one: no second passwd", async () => {
		setSshPasswordHash(undefined);
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			unreadableBefore: true,
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		await expectNotPutBack(state, notices, undefined);
	});

	test("a new entry that cannot be read, on an account with another entry before: no second passwd", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			entryBefore: "$y$made-up$another",
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), {
			...deps,
			readShadow: () => {
				if (state.applied.length > 0) throw new Error("EIO: i/o error");
				return deps.readShadow();
			},
		});

		expect(password).toBeUndefined();
		expect(state.saves).toBe(0);
		await expectNotPutBack(state, notices, PREVIOUS_ENTRY);
	});

	test("the file is still made to hold the previous password", async () => {
		const { state, deps } = device({
			savedPassword: PREVIOUS,
			entryBefore: "$y$made-up$another",
		});
		let saves = 0;

		await resetSshPassword(client([]), {
			...deps,
			persist: () => {
				saves++;
				state.savedPassword = getConfig().ssh_pass;
				// The first write replaced the file and then failed.
				if (saves === 1) throw new Error("EIO: fsync failed");
			},
		});

		expect(saves).toBe(2);
		expect(state.applied).toHaveLength(1);
		expect(state.savedPassword === PREVIOUS).toBe(true);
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

	test("what passwd wrote in the put-back never reaches the log, only its exit status", async () => {
		const { deps } = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			failApplyOf: PREVIOUS,
		});

		const logged = await linesLoggedBy(() =>
			resetSshPassword(client([]), deps),
		);

		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(logged.some((line) => line.includes("exit status 10"))).toBe(true);
		expect(notificationExists(STANDING)?.msg.includes(PASSWD_OUTPUT)).toBe(
			false,
		);
	});

	test("after a failed put-back the status says so without a readable entry", async () => {
		const probes = {
			systemctlIsActive: async () => ({ stdout: "inactive\n", stderr: "" }),
			systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
			broadcast: () => {},
			readShadow: () => {
				throw new Error("EIO: i/o error");
			},
		};
		const failing = device({
			savedPassword: PREVIOUS,
			failSaves: 1,
			failApplyOf: PREVIOUS,
		});
		await resetSshPassword(client([]), failing.deps);

		expect((await getSshStatus(probes))?.user_pass).toBe(true);

		// A Reset that works puts a saved password onto the account again.
		const working = device({ savedPassword: PREVIOUS });
		await resetSshPassword(client([]), working.deps);

		const status = await getSshStatus(probes);
		expect(Object.hasOwn(status ?? {}, "user_pass")).toBe(false);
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

describe("resetSshPassword: a status refresh that began before it and ends after it", () => {
	/**
	 * Holds the first `is-active` probe of a refresh until a Reset is over, and
	 * records each `user_pass` that clients are sent.
	 */
	async function overlap(options: {
		passwdReportsFailure: boolean;
		/** Runs while the late refresh reads the account once more. */
		duringSecondRead?: (reset: () => Promise<unknown>) => Promise<unknown>;
	}) {
		const { state, deps } = device({ savedPassword: PREVIOUS });
		const sent: Array<boolean | undefined> = [];
		const probes = {
			systemctlIsActive: async () => ({ stdout: "active\n", stderr: "" }),
			systemctlIsEnabled: async () => ({ stdout: "enabled\n", stderr: "" }),
			readShadow: deps.readShadow,
			broadcast: (status: { user_pass?: boolean }) => {
				sent.push(status.user_pass);
			},
		};
		const reset = () =>
			resetSshPassword(client([]), {
				...deps,
				applyPassword: async (user, given) => {
					await deps.applyPassword(user, given);
					if (options.passwdReportsFailure)
						throw new Error("passwd exited with code 1");
				},
				refreshStatus: async () => {
					await getSshStatus(probes);
				},
			});

		// What clients know before: the account has the saved password.
		expect((await getSshStatus(probes))?.user_pass).toBe(false);

		const accountRead = Promise.withResolvers<void>();
		const probe = Promise.withResolvers<void>();
		let reads = 0;
		const late = getSshStatus({
			...probes,
			systemctlIsActive: async () => {
				await probe.promise;
				return probes.systemctlIsActive();
			},
			readShadow: async () => {
				const entry = await deps.readShadow();
				reads++;
				if (reads === 1) accountRead.resolve();
				if (reads === 2) await options.duringSecondRead?.(reset);
				return entry;
			},
		});
		await accountRead.promise;
		const password = await reset();
		probe.resolve();
		const status = await late;
		return { state, sent, password, status, reads };
	}

	test("a Reset that worked: the new password stays shown as set", async () => {
		const { password, status, sent } = await overlap({
			passwdReportsFailure: false,
		});

		expect(password).toBeDefined();
		expect(status?.user_pass).toBe(false);
		expect(sent).toEqual([false]);
	});

	test("a passwd that reported a failure but changed the account: the old password stays shown as not set", async () => {
		const { password, status, sent } = await overlap({
			passwdReportsFailure: true,
		});

		expect(password).toBeUndefined();
		expect(status?.user_pass).toBe(true);
		expect(sent).toEqual([false, true]);
	});

	test("another Reset while the account is read again: it is read once more", async () => {
		const { state, status, sent, reads } = await overlap({
			passwdReportsFailure: false,
			duringSecondRead: (reset) => reset(),
		});

		expect(state.applied).toHaveLength(2);
		expect(reads).toBe(3);
		expect(status?.user_pass).toBe(false);
		expect(sent).toEqual([false]);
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

describe("resetSshPassword: the settings file itself is read after a failed save", () => {
	let dir: string;
	let file: string;
	let previousPath: string;

	beforeEach(async () => {
		previousPath = getConfigFilePath();
		dir = mkdtempSync(join(tmpdir(), "ssh-password-reset-file-"));
		file = join(dir, "config.json");
		setConfigFilePath(file);
		writeFileSync(
			file,
			JSON.stringify({ ssh_pass: PREVIOUS, ssh_pass_hash: PREVIOUS_ENTRY }),
		);
		await loadConfig();
	});

	afterEach(async () => {
		writeFileSync(file, "{}");
		await loadConfig();
		setConfigFilePath(previousPath);
		rmSync(dir, { recursive: true, force: true });
	});

	/** The device's seams without `readSavedPassword`: the real reader runs. */
	function withRealReader(persist: () => void) {
		const { state, deps } = device({});
		const { readSavedPassword: _stub, ...rest } = deps;
		return { state, deps: { ...rest, persist } };
	}

	function fileHoldsPrevious(): boolean {
		return JSON.parse(readFileSync(file, "utf8")).ssh_pass === PREVIOUS;
	}

	test("a file that still holds the previous password is not written again", async () => {
		let saves = 0;
		const { state, deps } = withRealReader(() => {
			saves++;
			throw new Error("ENOSPC: no space left on device");
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(saves).toBe(1);
		expect(state.account === PREVIOUS).toBe(true);
		expect(fileHoldsPrevious()).toBe(true);
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("a file that already holds the new password gets the previous one back", async () => {
		let saves = 0;
		const { state, deps } = withRealReader(() => {
			saves++;
			saveConfig();
			// The first write replaced the file and then failed.
			if (saves === 1) throw new Error("EIO: fsync failed");
		});
		const notices: Notice[] = [];

		const password = await resetSshPassword(client(notices), deps);

		expect(password).toBeUndefined();
		expect(saves).toBe(2);
		expect(state.account === PREVIOUS).toBe(true);
		expect(fileHoldsPrevious()).toBe(true);
		expect(notices.map((n) => n.name)).toEqual(["ssh_pass_reset"]);
		expect(notificationExists(STANDING)).toBeUndefined();
	});
});
