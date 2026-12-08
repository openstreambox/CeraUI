/*
 * osb-ssh-password-saved-form.test.ts: what the settings file holds for SSH.
 *
 * This file has a reader outside this repository: the image's first-boot SSH
 * unit. Before sshd starts it reads the settings file and puts the saved entry
 * back onto the account, so that the password shown in the SSH settings logs
 * in on a freshly written system slot. It looks for exactly this:
 *
 *   - one JSON object in UTF-8, each member once
 *   - `ssh_pass` at the top level, a string that is not empty
 *   - `ssh_pass_hash` at the top level, the account's entry for that password
 *   - a file nobody but its owner can read or write (mode 0600)
 *
 * A member renamed or moved into a nested object, or a wider mode, and that
 * unit finds nothing it may use. The account then has no password login for
 * that boot. Change either side only together with the other.
 *
 * Every entry here is made up. Values are compared as equal or not equal and
 * never printed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import {
	getConfigFilePath,
	loadConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { setup } from "../modules/setup.ts";
import {
	ensureSshPasswordProvisioned,
	ensureSshPasswordSynced,
	getSshPasswordHash,
	resetSshAccountListReader,
	setSshAccountListReader,
	setSshPasswordHash,
} from "../modules/system/ssh.ts";

const USER = "produser";
const FIRST_ENTRY = "$y$made-up$first-entry";
const LATER_ENTRY = "$y$made-up$later-entry";

function shadowWith(entry: string): string {
	return `root:!:19000:0:99999:7:::\n${USER}:${entry}:19000:0:99999:7:::\n`;
}

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

/** The file as the first-boot unit meets it: bytes and permission bits. */
function savedFile(file: string) {
	const bytes = readFileSync(file);
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	return {
		text,
		members: JSON.parse(text) as Record<string, unknown>,
		mode: statSync(file).mode & 0o777,
	};
}

let dir: string;
let file: string;
let previousPath: string;
let savedNodeEnv: string | undefined;
let savedMockMode: string | undefined;
let savedDeviceType: string | undefined;
let savedSshUser: string | undefined;
let savedSshPasswordHash: string | undefined;

beforeEach(() => {
	savedNodeEnv = process.env.NODE_ENV;
	savedMockMode = process.env.MOCK_MODE;
	savedDeviceType = process.env.CERALIVE_DEVICE_TYPE;
	savedSshUser = setup.ssh_user;
	savedSshPasswordHash = getSshPasswordHash();

	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	delete process.env.CERALIVE_DEVICE_TYPE;
	setup.ssh_user = USER;
	setSshAccountListReader(() => `${USER}:x:1000:1000::/home/${USER}:/bin/sh\n`);

	previousPath = getConfigFilePath();
	dir = mkdtempSync(join(tmpdir(), "ssh-password-saved-form-"));
	file = join(dir, "config.json");
	setConfigFilePath(file);
});

afterEach(async () => {
	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	restore("NODE_ENV", savedNodeEnv);
	restore("MOCK_MODE", savedMockMode);
	restore("CERALIVE_DEVICE_TYPE", savedDeviceType);
	setup.ssh_user = savedSshUser;

	// Leave the shared settings object empty for the next test file.
	writeFileSync(file, "{}");
	await loadConfig();
	setConfigFilePath(previousPath);
	setSshPasswordHash(savedSshPasswordHash);
	resetSshAccountListReader();
	rmSync(dir, { recursive: true, force: true });
});

/** A first start: no password yet, one is made and saved for real. */
async function makeFirstPassword(): Promise<string> {
	const applied: string[] = [];
	await ensureSshPasswordProvisioned({
		readShadow: () => shadowWith(FIRST_ENTRY),
		applyPassword: async (_user, password) => {
			applied.push(password);
		},
		refreshStatus: async () => {},
	});
	expect(applied).toHaveLength(1);
	return applied[0] ?? "";
}

describe("the two member names", () => {
	test("the settings schema knows them as top-level strings", () => {
		const shape = runtimeConfigSchema.shape;
		expect(Object.hasOwn(shape, "ssh_pass")).toBe(true);
		expect(Object.hasOwn(shape, "ssh_pass_hash")).toBe(true);
		expect(
			runtimeConfigSchema.safeParse({
				ssh_pass: "made-up-password",
				ssh_pass_hash: FIRST_ENTRY,
			}).success,
		).toBe(true);
	});
});

describe("the settings file after a password was made", () => {
	test("is one JSON object with ssh_pass and ssh_pass_hash at the top level", async () => {
		writeFileSync(file, '{"max_br":4321}');
		await loadConfig();

		const applied = await makeFirstPassword();
		const saved = savedFile(file);

		expect(saved.text.startsWith("{")).toBe(true);
		expect(Array.isArray(saved.members)).toBe(false);
		expect(saved.members.max_br).toBe(4321);

		expect(typeof saved.members.ssh_pass).toBe("string");
		expect(applied.length > 0).toBe(true);
		expect(saved.members.ssh_pass === applied).toBe(true);
		expect(saved.members.ssh_pass_hash === FIRST_ENTRY).toBe(true);

		// Each name once, as a member of the outer object and nowhere nested.
		expect(occurrences(saved.text, '"ssh_pass":')).toBe(1);
		expect(occurrences(saved.text, '"ssh_pass_hash":')).toBe(1);
	});

	test("is readable and writable by its owner only", async () => {
		writeFileSync(file, "{}");
		await loadConfig();
		rmSync(file);

		await makeFirstPassword();

		expect(savedFile(file).mode).toBe(0o600);
	});

	test("loses wider permissions it had before", async () => {
		writeFileSync(file, "{}");
		chmodSync(file, 0o644);
		await loadConfig();

		await makeFirstPassword();

		expect(savedFile(file).mode).toBe(0o600);
	});
});

describe("the settings file after the password was set again at start", () => {
	test("holds the same password and the entry the account has now", async () => {
		writeFileSync(file, "{}");
		await loadConfig();
		const applied = await makeFirstPassword();

		// A freshly written system slot: the account holds another entry.
		let entry = "$y$made-up$from-the-image";
		const ready = await ensureSshPasswordSynced({
			readShadow: () => shadowWith(entry),
			applyPassword: async () => {
				entry = LATER_ENTRY;
			},
			retryDelaysMs: [],
		});

		expect(ready).toBe(true);
		const saved = savedFile(file);
		expect(saved.members.ssh_pass === applied).toBe(true);
		expect(saved.members.ssh_pass_hash === LATER_ENTRY).toBe(true);
		expect(saved.members.ssh_pass_hash === FIRST_ENTRY).toBe(false);
		expect(occurrences(saved.text, '"ssh_pass":')).toBe(1);
		expect(occurrences(saved.text, '"ssh_pass_hash":')).toBe(1);
		expect(saved.mode).toBe(0o600);
	});
});
