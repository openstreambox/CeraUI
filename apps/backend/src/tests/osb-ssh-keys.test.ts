/*
 * SSH public keys of the default SSH user: the validator, the store format and
 * the atomic store write. Every key is synthetic (see helpers/ssh-test-keys.ts);
 * the three OpenSSH vectors below were made with `ssh-keygen` for this test and
 * their private halves deleted.
 */

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	addSshKey,
	listSshKeys,
	MAX_KEY_LINE_BYTES,
	MAX_KEYS,
	MAX_STORE_BYTES,
	parseSshKeyStore,
	removeSshKey,
	resetSshKeyStoreForTest,
	type SshKeyStoreIo,
	setSshKeyStoreIoForTest,
	setSshKeyStorePathForTest,
	validateNewSshKey,
} from "../modules/system/ssh-keys.ts";
import {
	blobLine,
	ecdsaLine,
	ed25519Line,
	rsaLine,
	skEcdsaLine,
	skEd25519Line,
	sshString,
} from "./helpers/ssh-test-keys.ts";

// ssh-keygen output for three synthetic keys (`ssh-keygen -lf`).
const OPENSSH_VECTORS = [
	{
		line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBj5q9B9YGDPO7xEJ3r9DHrIj/dlP0wZRjhjTN6iR9Jj synthetic-test-key",
		fingerprint: "SHA256:cZUb3rdZxdOjMZmYX2MYbdLgZXYxsyVHatmwZsH0f4M",
	},
	{
		line: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDbQQklE69Y4Bn6tFMS78Cv1HNadp/FkWqM9J0VFUCuhbih5vMOXM2ND/zmNbZEzvOGoRrgOBCIkzIwsJMzcuULRL7RUdXpByXdGzhH/QWy+ltlTr+xMKGmBQNEgxCxM7Ngzw6nY6ewJTb3G4lClg8Snd1LBM34C5xF/Oh/+AYxWFFo1qXP3NRv0xwZPNMoBUHSazxyMRpBiJbEpqazd2rkAtoLhrHwU2PngGdqYCLIDBZ1A4g6NCaeAhxN3p+811woQb3oeATq7enU0WYTmDz9wLSVBSBnIMkJtYPpiSxBaNJc8sBq3NR511lreLYuQCt0rsmg5nvztJS3gOm3TIg7fRE6Y7ZTVqV0kFoWG3Y4EII/0VlxDSb7XQeKHWxSHVwo/gxWF2j7AC5EfUZN5P3P4Yu2M/GH7Cy5apJmEYpFLn62ttVCWr4/mLlAHJDIqqFfHtrahq2FMkJeFS/UaQ3X7oEZu7xLE0wwRf2ho6Hv9A0yupZ50rXP04WsG27bMZ8= synthetic-test-key",
		fingerprint: "SHA256:EVa30YBDwv+ykbpJaWlpzVyICDqgndpmZupKy0OgmbY",
		bits: 3072,
	},
	{
		line: "ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBIxrp9DUP4x/GOzRof2o4uX7T9YHV+iZM1wdOWZSW+n2/HaTSIjzamj6mfrjkIUkP0KYemmss/fCUAg9Kecti9VoK0iiRiIEcpoJzkyucZB+xyTaB0KNJifGqLVSTc4xYg== synthetic-test-key",
		fingerprint: "SHA256:t3wtLrO4cEAW0D0bDPfypa/gSO0dM5nt3Oj3bv/BMFw",
	},
];

let rsa2048 = "";
let rsa1024 = "";

beforeAll(() => {
	rsa2048 = rsaLine(2048, "rsa@test");
	rsa1024 = rsaLine(1024, "old@test");
});

function refusal(input: string) {
	const result = validateNewSshKey(input);
	return result.ok ? "accepted" : result.reason;
}

describe("validateNewSshKey: plain keys of known types", () => {
	test("matches ssh-keygen's type, comment and SHA256 fingerprint", () => {
		for (const vector of OPENSSH_VECTORS) {
			const result = validateNewSshKey(vector.line);
			if (!result.ok) throw new Error(`refused ${result.reason}`);
			expect(result.key.fingerprint).toBe(vector.fingerprint);
			expect(result.key.comment).toBe("synthetic-test-key");
			expect(result.key.bits).toBe(vector.bits);
		}
	});

	test("accepts every supported type, with and without a comment", () => {
		const lines = [
			ed25519Line(),
			ed25519Line("laptop"),
			ecdsaLine("nistp256", "a"),
			ecdsaLine("nistp384"),
			ecdsaLine("nistp521", "b c"),
			rsa2048,
			skEd25519Line("token"),
			skEcdsaLine("token-p256"),
		];
		for (const line of lines) expect(refusal(line)).toBe("accepted");
	});

	test("keeps a comment with spaces and normalises tab separators", () => {
		const base = ed25519Line();
		const [type, blob] = base.split(" ");
		const result = validateNewSshKey(`${type}\t${blob}\tmy  work\tlaptop`);
		if (!result.ok) throw new Error(result.reason);
		expect(result.key.comment).toBe("my work laptop");
	});

	test("accepts one trailing LF or CRLF, as a copied .pub line carries", () => {
		const line = ed25519Line("crlf");
		expect(refusal(`${line}\n`)).toBe("accepted");
		expect(refusal(`${line}\r\n`)).toBe("accepted");
		expect(refusal(`  ${line}  `)).toBe("accepted");
	});
});

describe("validateNewSshKey: refusals", () => {
	test("an empty or blank paste", () => {
		expect(refusal("")).toBe("empty");
		expect(refusal("  \r\n ")).toBe("empty");
	});

	test("more than one line, whatever the line break", () => {
		const a = ed25519Line();
		const b = ed25519Line();
		expect(refusal(`${a}\n${b}`)).toBe("multiple_lines");
		expect(refusal(`${a}\r\n${b}\r\n`)).toBe("multiple_lines");
		expect(refusal(`${a}\r${b}`)).toBe("multiple_lines");
		expect(refusal(`${a}\u2028${b}`)).toBe("multiple_lines");
	});

	test("an options prefix in front of the key", () => {
		const key = ed25519Line("k");
		for (const prefix of [
			'command="/bin/true"',
			'command="echo two words"',
			"no-pty",
			"restrict",
			'from="*.example.org",no-agent-forwarding',
			'environment="A=B"',
			"cert-authority",
		]) {
			expect(refusal(`${prefix} ${key}`)).toBe("options_not_allowed");
		}
		expect(refusal(`no-pty ${rsa2048}`)).toBe("options_not_allowed");
		expect(refusal('command="x"')).toBe("options_not_allowed");
	});

	test("a key type this list does not take", () => {
		const blob = Buffer.concat([sshString("ssh-dss"), sshString("x")]);
		expect(refusal(`ssh-dss ${blob.toString("base64")}`)).toBe("unknown_type");
		expect(
			refusal("ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ="),
		).toBe("unknown_type");
		expect(refusal("hello world")).toBe("unknown_type");
	});

	test("a key blob that is not a key of the declared type", () => {
		const ed = ed25519Line();
		const [, edBlob] = ed.split(" ");
		const rsaBlob = rsa2048.split(" ")[1] ?? "";
		const cases = [
			"ssh-ed25519",
			"ssh-ed25519 not*base64",
			"ssh-ed25519 AAAA====",
			`ssh-rsa ${edBlob}`,
			`ssh-ed25519 ${rsaBlob}`,
			// Truncated and extended blobs.
			`ssh-ed25519 ${Buffer.from(edBlob ?? "", "base64")
				.subarray(0, 40)
				.toString("base64")}`,
			`ssh-ed25519 ${Buffer.concat([Buffer.from(edBlob ?? "", "base64"), Buffer.from([0])]).toString("base64")}`,
			// A 31-byte ed25519 key.
			blobLine("ssh-ed25519", [sshString(Buffer.alloc(31, 1))]),
			// An ECDSA blob naming another curve.
			blobLine("ecdsa-sha2-nistp256", [
				sshString("nistp384"),
				sshString(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])),
			]),
			// An ECDSA point that is not uncompressed.
			blobLine("ecdsa-sha2-nistp256", [
				sshString("nistp256"),
				sshString(Buffer.concat([Buffer.from([2]), Buffer.alloc(64, 1)])),
			]),
			// A security key without its application string.
			blobLine("sk-ssh-ed25519@openssh.com", [sshString(Buffer.alloc(32, 1))]),
			// A control character in the comment.
			`${ed} bad\u0007bell`,
		];
		for (const line of cases)
			expect(`${line} -> ${refusal(line)}`).toBe(`${line} -> malformed`);
	});

	test("base64 that only decodes leniently", () => {
		const [, blob] = ed25519Line().split(" ");
		// Strip the padding-free tail so the length is not a multiple of four.
		expect(refusal(`ssh-ed25519 ${blob?.slice(0, -1)}`)).toBe("malformed");
	});

	test("a key or paste over the size bound", () => {
		const key = ed25519Line();
		expect(refusal(`${key} ${"x".repeat(MAX_KEY_LINE_BYTES)}`)).toBe(
			"too_long",
		);
		expect(refusal("x".repeat(MAX_KEY_LINE_BYTES * 2 + 1))).toBe("too_long");
	});

	test("an RSA key under 2048 bits", () => {
		expect(refusal(rsa1024)).toBe("weak_key");
	});

	test("a private key, with its own message", () => {
		const pasted = [
			"-----BEGIN OPENSSH PRIVATE KEY-----",
			"b3BlbnNzaC1rZXktdjEAAAAA",
			"-----END OPENSSH PRIVATE KEY-----",
		].join("\n");
		expect(refusal(pasted)).toBe("private_key");
		expect(refusal("-----BEGIN RSA PRIVATE KEY-----")).toBe("private_key");
	});
});

describe("parseSshKeyStore", () => {
	test("reads CRLF lines and tells keys from other lines", () => {
		const key = ed25519Line("a");
		const content = [
			"# managed elsewhere",
			key,
			`no-pty ${ed25519Line("b")}`,
			"",
			rsa1024,
		].join("\r\n");
		const lines = parseSshKeyStore(`${content}\r\n`);
		expect(lines.map((line) => line.kind)).toEqual([
			"blank",
			"key",
			"other",
			"blank",
			"key",
		]);
		expect(lines[1]?.text).toBe(key);
	});
});

/* ---------------------------------------------------------------------------
 * Store operations on a real file
 * ------------------------------------------------------------------------- */

let root = "";
let dir = "";
let store = "";

function writeStore(content: string, mode = 0o600) {
	writeFileSync(store, content, { mode });
	chmodSync(store, mode);
}

function tempLeftovers(): string[] {
	return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ssh-keys-"));
	dir = join(root, "ssh");
	mkdirSync(dir, { mode: 0o755 });
	store = join(dir, "authorized_keys");
	setSshKeyStorePathForTest("user", store);
});

afterEach(() => {
	resetSshKeyStoreForTest();
	chmodSync(dir, 0o755);
	rmSync(root, { recursive: true, force: true });
});

describe("listSshKeys", () => {
	test("an empty store lists no keys", async () => {
		writeStore("");
		expect(await listSshKeys()).toEqual({
			success: true,
			keys: [],
			otherLines: 0,
		});
	});

	test("lists keys by type, comment and fingerprint, never the key itself", async () => {
		const vector = OPENSSH_VECTORS[0];
		writeStore(`${vector?.line}\n`);
		const result = await listSshKeys();
		expect(result.keys).toEqual([
			{
				type: "ssh-ed25519",
				comment: "synthetic-test-key",
				fingerprint: vector?.fingerprint ?? "",
			},
		]);
		expect(JSON.stringify(result)).not.toContain(
			vector?.line.split(" ")[1] ?? "-",
		);
	});

	test("counts lines it does not show", async () => {
		writeStore(`no-pty ${ed25519Line()}\n# note\n${ed25519Line()}\n`);
		const result = await listSshKeys();
		expect(result.keys).toHaveLength(1);
		expect(result.otherLines).toBe(1);
	});

	test("a missing store is unavailable and is not created", async () => {
		const result = await listSshKeys();
		expect(result).toEqual({
			success: false,
			error: "store_unavailable",
			keys: [],
			otherLines: 0,
		});
		expect(await addSshKey(ed25519Line())).toMatchObject({
			success: false,
			error: "store_unavailable",
		});
		expect(lstatSync(store, { throwIfNoEntry: false })).toBeUndefined();
	});

	test("a store that is a link is unavailable and its target untouched", async () => {
		const target = join(root, "elsewhere");
		writeFileSync(target, "secret\n", { mode: 0o600 });
		symlinkSync(target, store);
		expect((await listSshKeys()).error).toBe("store_unavailable");
		expect((await addSshKey(ed25519Line())).error).toBe("store_unavailable");
		expect(readFileSync(target, "utf8")).toBe("secret\n");
		expect(lstatSync(store).isSymbolicLink()).toBe(true);
	});

	test("a store directory that is a link is unavailable", async () => {
		const realDir = join(root, "real");
		mkdirSync(realDir);
		writeFileSync(join(realDir, "authorized_keys"), "");
		const linkedDir = join(root, "linked");
		symlinkSync(realDir, linkedDir);
		setSshKeyStorePathForTest("user", join(linkedDir, "authorized_keys"));
		expect((await listSshKeys()).error).toBe("store_unavailable");
	});

	test("a store over the size bound is unavailable", async () => {
		writeStore(`# ${"x".repeat(MAX_STORE_BYTES)}\n`);
		expect((await listSshKeys()).error).toBe("store_unavailable");
	});
});

describe("addSshKey and removeSshKey", () => {
	test("adds a key as one plain line, mode 0600, owner kept, no temp file left", async () => {
		writeStore("", 0o644);
		const before = statSync(store);
		const key = ed25519Line("phone");
		const result = await addSshKey(`${key}\r\n`);
		expect(result.success).toBe(true);
		expect(result.keys.map((k) => k.comment)).toEqual(["phone"]);
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
		const after = statSync(store);
		expect(after.mode & 0o777).toBe(0o600);
		expect(after.uid).toBe(before.uid);
		expect(after.gid).toBe(before.gid);
		expect(after.ino).not.toBe(before.ino);
		expect(tempLeftovers()).toEqual([]);
	});

	test("gives the new file the store's owner before it replaces the store", async () => {
		// Without root every new file is ours anyway, so watch the call itself.
		writeStore("", 0o600);
		const { uid, gid } = statSync(store);
		const probe = await open(store, "r");
		const fileHandle = Object.getPrototypeOf(probe);
		await probe.close();
		const chown = spyOn(fileHandle, "chown");
		try {
			expect((await addSshKey(ed25519Line())).success).toBe(true);
			expect(chown.mock.calls).toEqual([[uid, gid]]);
		} finally {
			chown.mockRestore();
		}
	});

	test("hands the store's own owner to the writer", async () => {
		const owners: { uid: number; gid: number }[] = [];
		let content = "";
		const io: SshKeyStoreIo = {
			async read() {
				return { content, uid: 1234, gid: 5678 };
			},
			async write(_account, next, owner) {
				owners.push(owner);
				content = next;
			},
		};
		setSshKeyStoreIoForTest(io);
		expect((await addSshKey(ed25519Line())).success).toBe(true);
		expect(owners).toEqual([{ uid: 1234, gid: 5678 }]);
	});

	test("keeps every line it does not manage, in place", async () => {
		const kept = [
			"# operator note",
			`no-pty ${ed25519Line("restricted")}`,
			ed25519Line("first"),
		];
		writeStore(`${kept.join("\r\n")}\r\n`);
		const added = ed25519Line("second");
		const result = await addSshKey(added);
		expect(result.otherLines).toBe(1);
		expect(readFileSync(store, "utf8")).toBe(
			`${[...kept, added].join("\n")}\n`,
		);
	});

	test("refuses a duplicate key, even under another comment", async () => {
		const key = ed25519Line("one");
		writeStore(`${key}\n`);
		const [type, blob] = key.split(" ");
		const result = await addSshKey(`${type} ${blob} other-name`);
		expect(result).toMatchObject({ success: false, error: "duplicate" });
		expect(result.keys).toHaveLength(1);
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
	});

	test("a refused key leaves the store as it was", async () => {
		const key = ed25519Line();
		writeStore(`${key}\n`);
		const before = statSync(store).ino;
		const result = await addSshKey(`command="/bin/sh" ${ed25519Line()}`);
		expect(result).toMatchObject({
			success: false,
			error: "options_not_allowed",
		});
		expect(result.keys).toHaveLength(1);
		expect(statSync(store).ino).toBe(before);
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
	});

	test("refuses a key past the most keys the list holds", async () => {
		const keys = Array.from({ length: MAX_KEYS }, () => ed25519Line());
		writeStore(`${keys.join("\n")}\n`);
		expect((await addSshKey(ed25519Line())).error).toBe("too_many_keys");
	});

	test("a store with no room in bytes is full, not over the key count", async () => {
		// 256 comment lines of 1 KiB each: no key listed, no byte to spare.
		const content = `# ${"x".repeat(1021)}\n`.repeat(MAX_STORE_BYTES / 1024);
		writeStore(content);
		const result = await addSshKey(ed25519Line());
		expect(result).toMatchObject({ success: false, error: "store_full" });
		expect(result.keys).toEqual([]);
		expect(readFileSync(store, "utf8")).toBe(content);
	});

	test("an add names the key it saved, not the first new row", async () => {
		writeStore("");
		const a = ed25519Line("a");
		const b = ed25519Line("b");
		const [first, second] = await Promise.all([addSshKey(a), addSshKey(b)]);
		expect(first.added?.comment).toBe("a");
		expect(second.added?.comment).toBe("b");
		// The second answer lists both keys; its own is the second row.
		expect(second.keys.map((k) => k.comment)).toEqual(["a", "b"]);
		expect(second.added?.fingerprint).toBe(second.keys[1]?.fingerprint);
	});

	test("two adds at once both land", async () => {
		writeStore("");
		const a = ed25519Line("a");
		const b = ed25519Line("b");
		const [first, second] = await Promise.all([addSshKey(a), addSshKey(b)]);
		expect(first.success && second.success).toBe(true);
		expect(readFileSync(store, "utf8")).toBe(`${a}\n${b}\n`);
	});

	test("removes the key with that fingerprint and nothing else", async () => {
		const keep = ed25519Line("keep");
		const drop = ed25519Line("drop");
		writeStore(`# note\n${keep}\n${drop}\n${drop}\n`);
		const listed = await listSshKeys();
		const target = listed.keys.find((k) => k.comment === "drop");
		if (!target) throw new Error("missing key");
		const result = await removeSshKey(target.fingerprint);
		expect(result.success).toBe(true);
		expect(result.keys.map((k) => k.comment)).toEqual(["keep"]);
		expect(readFileSync(store, "utf8")).toBe(`# note\n${keep}\n`);
		expect(statSync(store).mode & 0o777).toBe(0o600);
	});

	test("an unknown fingerprint is not found and changes nothing", async () => {
		const key = ed25519Line();
		writeStore(`${key}\n`);
		const result = await removeSshKey(OPENSSH_VECTORS[0]?.fingerprint ?? "");
		expect(result).toMatchObject({ success: false, error: "not_found" });
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a write that fails leaves the old store and no temp file",
		async () => {
			const key = ed25519Line();
			writeStore(`${key}\n`);
			chmodSync(dir, 0o555);
			const result = await addSshKey(ed25519Line());
			chmodSync(dir, 0o755);
			expect(result).toMatchObject({ success: false, error: "write_failed" });
			expect(result.keys).toHaveLength(1);
			expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
			expect(tempLeftovers()).toEqual([]);
		},
	);

	test("a write that fails after the temp file exists removes it", async () => {
		const key = ed25519Line();
		writeStore(`${key}\n`);
		const probe = await open(store, "r");
		const fileHandle = Object.getPrototypeOf(probe);
		await probe.close();
		const sync = spyOn(fileHandle, "sync").mockImplementation(async () => {
			throw Object.assign(new Error("I/O error"), { code: "EIO" });
		});
		try {
			const result = await addSshKey(ed25519Line());
			expect(sync).toHaveBeenCalledTimes(1);
			expect(result).toMatchObject({ success: false, error: "write_failed" });
		} finally {
			sync.mockRestore();
		}
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);
		expect(tempLeftovers()).toEqual([]);
	});

	test("a writer that throws is reported as write_failed", async () => {
		const io: SshKeyStoreIo = {
			async read() {
				return { content: "", uid: 0, gid: 0 };
			},
			async write() {
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			},
		};
		setSshKeyStoreIoForTest(io);
		expect(await addSshKey(ed25519Line())).toEqual({
			success: false,
			error: "write_failed",
			keys: [],
			otherLines: 0,
		});
	});
});
