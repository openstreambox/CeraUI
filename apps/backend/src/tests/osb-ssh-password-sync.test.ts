/*
 * osb-ssh-password-sync.test.ts: what the start step leaves behind.
 *
 * `ensureSshPasswordSynced()` puts the saved password onto the account of a
 * freshly written system slot. These cases cover what happens around it: the
 * settings are saved with the entry the account has now, a `passwd` that fails
 * is tried again and stays a standing error until it works, and the status
 * says that the saved password is not on the account for as long as that is so.
 *
 * Every OS effect is injected through the SshPasswordSyncDeps seam. All
 * passwords and shadow entries here are made up.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logger } from "../helpers/logger.ts";
import { initMockService, shouldUseMocks } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	applyLateSshPasswordSync,
	ensureSshPasswordSynced,
	getCachedSshStatus,
	getSshPasswordHash,
	getSshStatus,
	resetMockSshState,
	resetSshPassword,
	resetSshPasswordStateForTest,
	resetSshPersistenceRunner,
	resetSshServiceRunner,
	type SshPasswordSyncDeps,
	setSshAccountListReader,
	setSshPasswordHash,
	setSshPersistenceRunner,
	setSshServiceRunner,
	sshPasswordSyncRetryForTest,
	startStopSsh,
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
): SshPasswordSyncDeps["applyPassword"] {
	return async (user, password) => {
		calls.push({ user, password });
	};
}

// The seams a test does not look at: no save into a real settings file, no
// further tries on a timer, nothing done to the ssh unit.
const QUIET: Pick<
	SshPasswordSyncDeps,
	"persist" | "retryDelaysMs" | "sleep" | "afterLateSync"
> = {
	persist: () => {},
	retryDelaysMs: [],
	sleep: async () => {},
	afterLateSync: async () => {},
};

const STANDING = "ssh_pass_sync";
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

// A made-up account list: the accounts of these tests as ordinary ones.
const ACCOUNTS =
	"root:x:0:0:root:/root:/bin/sh\nproduser:x:1000:1000::/home/produser:/bin/sh\ndevuser:x:1001:1001::/home/devuser:/bin/sh\n";

let savedNodeEnv: string | undefined;
let savedMockMode: string | undefined;
let savedDeviceType: string | undefined;
let savedSshUser: string | undefined;
let savedSshPass: string | undefined;
let savedSshPersistent: boolean | undefined;
let savedSshPasswordHash: string | undefined;

beforeEach(() => {
	savedNodeEnv = process.env.NODE_ENV;
	savedMockMode = process.env.MOCK_MODE;
	savedDeviceType = process.env.CERALIVE_DEVICE_TYPE;
	savedSshUser = setup.ssh_user;
	savedSshPass = getConfig().ssh_pass;
	savedSshPersistent = getConfig().ssh_persistent;
	savedSshPasswordHash = getSshPasswordHash();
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
	// Taken away, not set to undefined: an own member with no value is another
	// settings object than one that never had the choice.
	if (savedSshPersistent === undefined) delete getConfig().ssh_persistent;
	else getConfig().ssh_persistent = savedSshPersistent;
	setSshPasswordHash(savedSshPasswordHash);
	resetSshPasswordStateForTest();
	resetSshPersistenceRunner();
	resetSshServiceRunner();
	resetMockSshState();
	if (notificationExists(STANDING)) notificationRemove(STANDING);
});

/** Enter production (real) mode so the sync path actually runs. */
function enterProd(): void {
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	delete process.env.CERALIVE_DEVICE_TYPE;
}

describe("ensureSshPasswordSynced: the settings after a re-apply", () => {
	test("(prod) a re-apply saves the settings with the entry it made", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		// Settings from before the entry was saved hold a password and no entry.
		setSshPasswordHash(undefined);

		let applied = false;
		const entryAtSave: Array<string | undefined> = [];
		const synced = await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () =>
				shadowLine("produser", applied ? "$y$made-up$reapplied" : "!"),
			applyPassword: async () => {
				applied = true;
			},
			persist: () => {
				entryAtSave.push(getSshPasswordHash());
			},
		});

		expect(synced).toBe(true);
		// One save, and it carries the entry `passwd` just wrote.
		expect(entryAtSave).toHaveLength(1);
		expect(entryAtSave[0] === "$y$made-up$reapplied").toBe(true);
		expect(getConfig().ssh_pass === "persisted-secret").toBe(true);
	});

	test("(prod) no save when the account already has the password", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$same");

		let saves = 0;
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => shadowLine("produser", "$y$made-up$same"),
			applyPassword: captureApply([]),
			persist: () => {
				saves++;
			},
		});

		expect(saves).toBe(0);
	});

	test("(prod) a failed save does not undo the re-apply, and is not left unsaid", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		let applied = false;
		await expect(
			ensureSshPasswordSynced({
				...QUIET,
				readShadow: () =>
					shadowLine(
						"produser",
						applied ? "$y$made-up$reapplied" : "$y$made-up$slot",
					),
				applyPassword: async () => {
					applied = true;
				},
				persist: () => {
					throw new Error("ENOSPC: no space left on device");
				},
			}),
		).resolves.toBe(true);
		await sshPasswordSyncRetryForTest();

		// The account has the password and this process knows its entry. The file
		// does not, and with no further try left that is a standing error.
		expect(getSshPasswordHash() === "$y$made-up$reapplied").toBe(true);
		const standing = notificationExists(STANDING);
		expect(standing?.type).toBe("error");
		expect(standing?.duration).toBe(0);
		expect(standing?.isPersistent).toBe(true);
		expect(standing?.msg).toContain("Failed to save the settings");
		expect(standing?.msg).toContain("Reset it");
	});

	test("(prod) a failed save is tried again without another passwd", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		let applies = 0;
		let saves = 0;
		let lateSyncs = 0;
		const entryAtSave: Array<string | undefined> = [];
		const synced = await ensureSshPasswordSynced({
			readShadow: () =>
				shadowLine(
					"produser",
					applies > 0 ? "$y$made-up$reapplied" : "$y$made-up$slot",
				),
			applyPassword: async () => {
				applies++;
			},
			persist: () => {
				saves++;
				if (saves === 1) throw new Error("ENOSPC: no space left on device");
				entryAtSave.push(getSshPasswordHash());
			},
			retryDelaysMs: [10, 20],
			sleep: async () => {},
			afterLateSync: async () => {
				lateSyncs++;
			},
		});
		await sshPasswordSyncRetryForTest();

		// Ready for the start sequence at once; the save alone was owed.
		expect(synced).toBe(true);
		expect(applies).toBe(1);
		expect(saves).toBe(2);
		expect(entryAtSave).toHaveLength(1);
		expect(entryAtSave[0] === "$y$made-up$reapplied").toBe(true);
		expect(lateSyncs).toBe(0);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("(prod) a save that is still owed is said even when the last try learnt nothing", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		let applies = 0;
		let reads = 0;
		const synced = await ensureSshPasswordSynced({
			readShadow: () => {
				reads++;
				// Readable around the start step's `passwd`, not after it.
				if (reads > 2) throw new Error("EIO: i/o error");
				return shadowLine(
					"produser",
					applies > 0 ? "$y$made-up$reapplied" : "$y$made-up$slot",
				);
			},
			applyPassword: async () => {
				applies++;
			},
			persist: () => {
				throw new Error("ENOSPC: no space left on device");
			},
			retryDelaysMs: [10, 20],
			sleep: async () => {},
			afterLateSync: async () => {},
		});
		await sshPasswordSyncRetryForTest();

		expect(synced).toBe(true);
		expect(applies).toBe(1);
		expect(reads).toBe(4);
		expect(notificationExists(STANDING)?.msg).toContain(
			"Failed to save the settings",
		);
	});

	test("(prod) a Reset that worked meanwhile is not followed by the error of the save before it", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		let entry = "$y$made-up$slot";
		let syncApplies = 0;
		let resetDone = false;
		const readShadow = () => shadowLine("produser", entry);
		const synced = await ensureSshPasswordSynced({
			readShadow,
			applyPassword: async () => {
				syncApplies++;
				// Refused at the start step, set by the one later try.
				if (syncApplies === 1) throw new Error("passwd exited with code 1");
				entry = "$y$made-up$reapplied";
			},
			persist: () => {
				throw new Error("ENOSPC: no space left on device");
			},
			retryDelaysMs: [10],
			sleep: async () => {},
			// The last thing the tries do, and during it a Reset works.
			afterLateSync: async () => {
				const password = await resetSshPassword(
					{ data: { senderId: "fixture-sender" }, send: () => {} } as never,
					{
						readShadow,
						applyPassword: async () => {
							entry = "$y$made-up$reset";
						},
						persist: () => {},
						refreshStatus: async () => {},
					},
				);
				resetDone = password !== undefined;
			},
		});
		await sshPasswordSyncRetryForTest();

		expect(synced).toBe(false);
		expect(syncApplies).toBe(2);
		expect(resetDone).toBe(true);
		expect(getSshPasswordHash() === "$y$made-up$reset").toBe(true);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("(prod) an entry that cannot be read back keeps the stored one and is tried again", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		let applies = 0;
		let reads = 0;
		let lateSyncs = 0;
		const entryAtSave: Array<string | undefined> = [];
		const entryAfterStartStep: Array<string | undefined> = [];
		const synced = await ensureSshPasswordSynced({
			readShadow: () => {
				reads++;
				// The read right after the first `passwd` fails.
				if (reads === 2) throw new Error("EIO: i/o error");
				return shadowLine(
					"produser",
					applies > 0 ? `$y$made-up$reapplied-${applies}` : "$y$made-up$slot",
				);
			},
			applyPassword: async () => {
				applies++;
			},
			persist: () => {
				entryAtSave.push(getSshPasswordHash());
			},
			retryDelaysMs: [10],
			sleep: async () => {
				entryAfterStartStep.push(getSshPasswordHash());
			},
			afterLateSync: async () => {
				lateSyncs++;
			},
		});
		await sshPasswordSyncRetryForTest();

		// Not counted as ready without its entry, and the stored entry is not
		// replaced by a gap that a save by another writer would store.
		expect(synced).toBe(false);
		expect(entryAfterStartStep).toHaveLength(1);
		expect(entryAfterStartStep[0] === "$y$made-up$stored").toBe(true);
		// The next try sets it again, reads the entry and saves it.
		expect(applies).toBe(2);
		expect(entryAtSave).toHaveLength(1);
		expect(entryAtSave[0] === "$y$made-up$reapplied-2").toBe(true);
		expect(lateSyncs).toBe(1);
		expect(notificationExists(STANDING)).toBeUndefined();
	});
});

describe("ensureSshPasswordSynced: an account that must not get a password", () => {
	test("(prod) root is refused before any read or passwd", async () => {
		enterProd();
		setup.ssh_user = "root";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		const calls: Array<{ user: string; password: string }> = [];
		let shadowReads = 0;
		const synced = await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => {
				shadowReads++;
				return "root:$y$made-up$slot:19000:0:99999:7:::\n";
			},
			applyPassword: captureApply(calls),
		});

		expect(synced).toBe(false);
		expect(shadowReads).toBe(0);
		expect(calls).toHaveLength(0);
	});

	test("(prod) an account with the user id 0 under another name is refused too", async () => {
		setSshAccountListReader(
			() => "root:x:0:0:root:/root:/bin/sh\nproduser:x:0:0::/root:/bin/sh\n",
		);
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		const calls: Array<{ user: string; password: string }> = [];
		let shadowReads = 0;
		const synced = await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => {
				shadowReads++;
				return shadowLine("produser", "$y$made-up$slot");
			},
			applyPassword: captureApply(calls),
		});

		expect(synced).toBe(false);
		expect(shadowReads).toBe(0);
		expect(calls).toHaveLength(0);
	});
});

describe("ensureSshPasswordSynced: the account at a later try", () => {
	test("(prod) a later try looks at the account again before passwd", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");

		// Ordinary at the start step, the user id 0 by the time of the next try.
		let later = false;
		setSshAccountListReader(() =>
			later
				? "root:x:0:0:root:/root:/bin/sh\nproduser:x:0:0::/root:/bin/sh\n"
				: ACCOUNTS,
		);
		let applies = 0;
		const synced = await ensureSshPasswordSynced({
			readShadow: () => shadowLine("produser", "$y$made-up$slot"),
			applyPassword: async () => {
				applies++;
				throw new Error("passwd exited with code 1");
			},
			persist: () => {},
			retryDelaysMs: [10, 20],
			sleep: async () => {
				later = true;
			},
			afterLateSync: async () => {},
		});
		await sshPasswordSyncRetryForTest();

		expect(synced).toBe(false);
		// The start step's one call, and none from the two later tries.
		expect(applies).toBe(1);
		expect(notificationExists(STANDING)).toBeDefined();
	});
});

describe("ensureSshPasswordSynced: passwd fails at the start step", () => {
	/** `passwd` fails `failures` times, then works. */
	function flakyAccount(failures: number) {
		const state = {
			tries: 0,
			applied: [] as string[],
			saves: 0,
			lateSyncs: 0,
			pauses: [] as number[],
			standingDuringPause: [] as boolean[],
		};
		const deps: SshPasswordSyncDeps = {
			readShadow: () =>
				shadowLine(
					"produser",
					state.applied.length > 0 ? "$y$made-up$reapplied" : "$y$made-up$slot",
				),
			applyPassword: async (_user, password) => {
				state.tries++;
				if (state.tries <= failures)
					throw new Error("passwd exited with code 1");
				state.applied.push(password);
			},
			persist: () => {
				state.saves++;
			},
			retryDelaysMs: [10, 20, 30],
			sleep: async (ms) => {
				state.pauses.push(ms);
				state.standingDuringPause.push(
					notificationExists(STANDING) !== undefined,
				);
			},
			afterLateSync: async () => {
				state.lateSyncs++;
			},
		};
		return { state, deps };
	}

	function arrange(): void {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");
	}

	test("(prod) what passwd wrote never reaches the log, only its exit status", async () => {
		arrange();

		const logged = await linesLoggedBy(async () => {
			await ensureSshPasswordSynced({
				...QUIET,
				readShadow: () => shadowLine("produser", "$y$made-up$slot"),
				applyPassword: async () => {
					throw Object.assign(
						new Error(`passwd exited with code 10: ${PASSWD_OUTPUT}`),
						{ code: 10 },
					);
				},
				// One later try, so that its line is looked at too.
				retryDelaysMs: [10],
			});
			await sshPasswordSyncRetryForTest();
		});

		expect(logged.some((line) => line.includes(PASSWD_OUTPUT))).toBe(false);
		expect(
			logged.filter((line) => line.includes("exit status 10")),
		).toHaveLength(2);
		expect(notificationExists(STANDING)?.msg.includes(PASSWD_OUTPUT)).toBe(
			false,
		);
	});

	test("(prod) the start step answers at once and tries again after a pause", async () => {
		arrange();
		const { state, deps } = flakyAccount(2);

		// The answer of the start step: not ready, with a standing error.
		expect(await ensureSshPasswordSynced(deps)).toBe(false);
		expect(state.tries).toBe(1);
		const standing = notificationExists(STANDING);
		expect(standing?.type).toBe("error");
		expect(standing?.duration).toBe(0);
		expect(standing?.isPersistent).toBe(true);

		await sshPasswordSyncRetryForTest();

		// Two pauses: the second try failed too, the third worked.
		expect(state.pauses).toEqual([10, 20]);
		expect(state.standingDuringPause).toEqual([true, true]);
		expect(state.tries).toBe(3);
		expect(state.applied).toHaveLength(1);
		expect(state.applied[0] === "persisted-secret").toBe(true);
		expect(getSshPasswordHash() === "$y$made-up$reapplied").toBe(true);
		// The settings are saved, the error is taken back, and what the start
		// sequence skipped is done once.
		expect(state.saves).toBe(1);
		expect(state.lateSyncs).toBe(1);
		expect(notificationExists(STANDING)).toBeUndefined();
	});

	test("(prod) the standing error stays when every try fails", async () => {
		arrange();
		const { state, deps } = flakyAccount(Number.POSITIVE_INFINITY);

		expect(await ensureSshPasswordSynced(deps)).toBe(false);
		await sshPasswordSyncRetryForTest();

		expect(state.pauses).toEqual([10, 20, 30]);
		expect(state.tries).toBe(4);
		expect(state.applied).toHaveLength(0);
		expect(state.saves).toBe(0);
		expect(state.lateSyncs).toBe(0);
		expect(getSshPasswordHash() === "$y$made-up$stored").toBe(true);
		expect(notificationExists(STANDING)).toBeDefined();
	});

	test("(prod) a password set meanwhile ends the tries without another passwd", async () => {
		arrange();
		const { state, deps } = flakyAccount(Number.POSITIVE_INFINITY);

		const synced = await ensureSshPasswordSynced({
			...deps,
			sleep: async () => {
				// A Reset that worked during the pause: account and cached entry agree.
				setSshPasswordHash("$y$made-up$slot");
			},
		});
		expect(synced).toBe(false);
		await sshPasswordSyncRetryForTest();

		expect(state.tries).toBe(1);
		expect(state.lateSyncs).toBe(1);
		expect(notificationExists(STANDING)).toBeUndefined();
	});
	test("(prod) a try that learns nothing keeps the standing error", async () => {
		arrange();
		let reads = 0;
		let tries = 0;
		let lateSyncs = 0;
		const synced = await ensureSshPasswordSynced({
			readShadow: () => {
				reads++;
				// Readable at the start step, not after it.
				if (reads > 1) throw new Error("EIO: i/o error");
				return shadowLine("produser", "$y$made-up$slot");
			},
			applyPassword: async () => {
				tries++;
				throw new Error("passwd exited with code 1");
			},
			persist: () => {},
			retryDelaysMs: [10, 20, 30],
			sleep: async () => {},
			afterLateSync: async () => {
				lateSyncs++;
			},
		});
		expect(synced).toBe(false);
		await sshPasswordSyncRetryForTest();

		expect(reads).toBe(4);
		expect(tries).toBe(1);
		expect(lateSyncs).toBe(0);
		expect(notificationExists(STANDING)).toBeDefined();
	});
});

describe("the SSH status after a passwd that failed", () => {
	const probes = {
		systemctlIsActive: async () => ({ stdout: "inactive\n", stderr: "" }),
		systemctlIsEnabled: async () => ({ stdout: "disabled\n", stderr: "" }),
		broadcast: () => {},
	};
	const unreadable = () => {
		throw new Error("EIO: i/o error");
	};

	function arrange(): void {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$y$made-up$stored");
	}

	test("(prod) says so even when the account's entry cannot be read", async () => {
		arrange();
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => shadowLine("produser", "$y$made-up$slot"),
			applyPassword: async () => {
				throw new Error("passwd exited with code 1");
			},
		});
		await sshPasswordSyncRetryForTest();

		const status = await getSshStatus({ ...probes, readShadow: unreadable });

		expect(status?.user_pass).toBe(true);
	});

	test("(prod) says nothing about the password when nothing is known", async () => {
		arrange();

		const status = await getSshStatus({ ...probes, readShadow: unreadable });

		expect(status).toBeDefined();
		expect(Object.hasOwn(status ?? {}, "user_pass")).toBe(false);
	});

	test("(prod) a later try that sets the password takes it back", async () => {
		arrange();
		let tries = 0;
		await ensureSshPasswordSynced({
			readShadow: () =>
				shadowLine(
					"produser",
					tries > 1 ? "$y$made-up$reapplied" : "$y$made-up$slot",
				),
			applyPassword: async () => {
				tries++;
				if (tries === 1) throw new Error("passwd exited with code 1");
			},
			persist: () => {},
			retryDelaysMs: [10],
			sleep: async () => {},
			afterLateSync: async () => {},
		});
		await sshPasswordSyncRetryForTest();

		const status = await getSshStatus({ ...probes, readShadow: unreadable });

		expect(Object.hasOwn(status ?? {}, "user_pass")).toBe(false);
	});
});

describe("after a later try set the password", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "osb-ssh-password-sync-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test('(prod) the saved "SSH stays on" choice is applied and the status read again', async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		getConfig().ssh_persistent = true;
		setSshPasswordHash("$y$made-up$reapplied");

		const verbs: string[] = [];
		setSshPersistenceRunner(async (action) => {
			verbs.push(action);
		});
		setSshServiceRunner(async (action) => {
			verbs.push(action);
		});
		const disabled = async () => ({ stdout: "disabled\n", stderr: "" });

		await applyLateSshPasswordSync(
			{
				bootMarkerPath: join(dir, "ssh-persistence-reconciled"),
				systemctlIsEnabled: disabled,
			},
			{
				systemctlIsActive: async () => ({ stdout: "active\n", stderr: "" }),
				systemctlIsEnabled: async () => ({ stdout: "enabled\n", stderr: "" }),
				readShadow: () => shadowLine("produser", "$y$made-up$reapplied"),
				broadcast: () => {},
			},
		);

		// What the start sequence held back while the password was not ready.
		expect(verbs).toEqual(["enable", "start"]);
		expect(getCachedSshStatus()?.user_pass).toBe(false);
		expect(getCachedSshStatus()?.active).toBe(true);
	});
});

describe("the SSH status under mocks", () => {
	test("(dev) a saved password is never reported as not on the account", async () => {
		process.env.NODE_ENV = "development";
		delete process.env.MOCK_MODE;
		delete process.env.CERALIVE_DEVICE_TYPE;
		initMockService("multi-modem-wifi");
		setup.ssh_user = "devuser";
		getConfig().ssh_pass = "persisted-secret";
		expect(shouldUseMocks()).toBe(true);

		const socket = { send: () => {} } as unknown as MessageSocket;
		await startStopSsh(socket, "start_ssh");

		// No account stands behind the mock: the dialog would otherwise say that
		// the password is not set on the device and take Copy away.
		expect(getCachedSshStatus()?.active).toBe(true);
		expect(getCachedSshStatus()?.user_pass).toBe(false);
	});
});
