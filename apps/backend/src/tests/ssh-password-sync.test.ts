/*
 * ssh-password-sync.test.ts — boot-time SSH password reconciliation.
 *
 * `ensureSshPasswordSynced()` re-applies the /data-persisted `ssh_pass` to the
 * rootfs-local /etc/shadow after an A/B OTA slot swap (the swap keeps config.json
 * but bakes a fresh, non-matching shadow entry, silently locking the operator
 * out). It mirrors ceralive-ssh-firstboot.sh's host-key restore: compare the
 * persisted hash against the live one and RE-APPLY (never regenerate) the existing
 * password on a mismatch.
 *
 * Like update-ssh-mock-seams.test.ts, every OS effect (the /etc/shadow read and
 * the `passwd` spawn) is injected through the SshPasswordSyncDeps seam, so the
 * suite asserts on whether `passwd` FIRED and with what stdin — never spawning
 * passwd or reading the real shadow file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { initMockService, shouldUseMocks } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	ensureSshPasswordSynced,
	getSshPasswordHash,
	type SshPasswordSyncDeps,
	setSshPasswordHash,
	sshPasswordSyncRetryForTest,
} from "../modules/system/ssh.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";

// A well-formed /etc/shadow document carrying `hash` as `user`'s crypt field.
function shadowLine(user: string, hash: string): string {
	return `root:!:19000:0:99999:7:::\n${user}:${hash}:19000:0:99999:7:::\n`;
}

// Capture every passwd apply as a {user, password} record so a test can prove
// WHICH plaintext was applied (never a freshly-generated one).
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

/** Enter production (real) mode so the sync path actually runs. */
function enterProd(): void {
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	delete process.env.CERALIVE_DEVICE_TYPE;
}

describe("ensureSshPasswordSynced — same-slot boot (hashes match)", () => {
	test("(prod) makes NO passwd call when the OS already matches", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$6$abc$hashvalue");
		expect(shouldUseMocks()).toBe(false);

		const calls: Array<{ user: string; password: string }> = [];
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => shadowLine("produser", "$6$abc$hashvalue"),
			applyPassword: captureApply(calls),
		});

		// Common case: same slot, live shadow hash == cached persisted hash → no-op.
		expect(calls).toHaveLength(0);
	});
});

describe("ensureSshPasswordSynced — fresh OTA slot (hashes differ)", () => {
	test("(prod) re-applies the EXISTING persisted password, never a new one", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		// Cached hash from config.json's ssh_pass_hash (the slot where reset ran)...
		setSshPasswordHash("$6$old$persistedhash");
		expect(shouldUseMocks()).toBe(false);

		const calls: Array<{ user: string; password: string }> = [];
		// ...while THIS freshly-activated slot's shadow still holds the build-time
		// baked hash before the apply, and the re-applied hash after.
		let applied = false;
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () =>
				shadowLine(
					"produser",
					applied ? "$6$new$reappliedhash" : "$6$baked$buildhash",
				),
			applyPassword: async (user, password) => {
				calls.push({ user, password });
				applied = true;
			},
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]?.user).toBe("produser");
		// CRITICAL: the EXISTING persisted plaintext — proving no random password
		// was generated on the sync path.
		expect(calls[0]?.password).toBe("persisted-secret");
		// The cache is re-probed to the post-apply OS hash (consistent with state).
		expect(getSshPasswordHash()).toBe("$6$new$reappliedhash");
	});
});

describe("ensureSshPasswordSynced — nothing to sync", () => {
	test("(prod) no-op (no shadow read, no passwd) when ssh_pass is unset", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = undefined;
		setSshPasswordHash("$6$abc$hashvalue");
		expect(shouldUseMocks()).toBe(false);

		const calls: Array<{ user: string; password: string }> = [];
		let shadowReads = 0;
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => {
				shadowReads++;
				return shadowLine("produser", "$6$def$otherhash");
			},
			applyPassword: captureApply(calls),
		});

		// Bails before comparing — matches the "generate on first startStopSsh"
		// contract for a genuinely fresh device that never had SSH reset.
		expect(shadowReads).toBe(0);
		expect(calls).toHaveLength(0);
	});
});

describe("ensureSshPasswordSynced — boot-safety (never propagates)", () => {
	test("a matching password reports success for boot reconciliation", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$6$abc$hashvalue");

		expect(
			await ensureSshPasswordSynced({
				...QUIET,
				readShadow: () => shadowLine("produser", "$6$abc$hashvalue"),
				applyPassword: captureApply([]),
			}),
		).toBe(true);
	});

	test("unreadable shadow with no cached hash cannot report success", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash(undefined);
		let applies = 0;

		const synced = await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => {
				throw new Error("EACCES: /etc/shadow");
			},
			applyPassword: async () => {
				applies++;
			},
		});

		expect(synced).toBe(false);
		expect(applies).toBe(0);
	});

	test("(prod) a passwd failure is swallowed, not thrown", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$6$old$persistedhash");

		await expect(
			ensureSshPasswordSynced({
				...QUIET,
				readShadow: () => shadowLine("produser", "$6$baked$buildhash"),
				applyPassword: async () => {
					throw new Error("passwd exited with code 1");
				},
			}),
		).resolves.toBe(false);
	});

	test("(prod) a shadow-read failure is swallowed, not thrown", async () => {
		enterProd();
		setup.ssh_user = "produser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$6$old$persistedhash");

		await expect(
			ensureSshPasswordSynced({
				...QUIET,
				readShadow: () => {
					throw new Error("EACCES: /etc/shadow");
				},
				applyPassword: captureApply([]),
			}),
		).resolves.toBe(false);
	});
});

describe("ensureSshPasswordSynced — dev mock seam", () => {
	test("(dev) no shadow read and no passwd apply under mocks", async () => {
		process.env.NODE_ENV = "development";
		delete process.env.MOCK_MODE;
		delete process.env.CERALIVE_DEVICE_TYPE;
		initMockService("multi-modem-wifi");
		setup.ssh_user = "devuser";
		getConfig().ssh_pass = "persisted-secret";
		setSshPasswordHash("$6$old$persistedhash");
		expect(shouldUseMocks()).toBe(true);

		const calls: Array<{ user: string; password: string }> = [];
		let shadowReads = 0;
		await ensureSshPasswordSynced({
			...QUIET,
			readShadow: () => {
				shadowReads++;
				return shadowLine("devuser", "$6$baked$buildhash");
			},
			applyPassword: captureApply(calls),
		});

		expect(shadowReads).toBe(0);
		expect(calls).toHaveLength(0);
	});
});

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

	test("(prod) a failed save is swallowed: the password is on the account", async () => {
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

		expect(getSshPasswordHash() === "$y$made-up$reapplied").toBe(true);
		expect(notificationExists(STANDING)).toBeUndefined();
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
});
