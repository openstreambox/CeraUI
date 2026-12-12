/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
 * SSH public keys of the default SSH user.
 *
 * The image keeps the user's authorized keys on the data partition
 * (`/data/ceralive/ssh/authorized_keys`, owned by the user, mode 0600, in a
 * root-owned directory) and links `~/.ssh/authorized_keys` to it at every boot,
 * so a key saved here survives an A/B slot change. This module reads that store
 * and rewrites it atomically. It never follows a link and never creates the
 * store: a device without it has no key list to manage.
 *
 * Only plain keys are accepted: one key per line, a known type, a well-formed
 * key blob and no options prefix. Lines it does not manage (an entry with
 * options, a comment, a key of another type) are kept as they are on every
 * write.
 *
 * The account parameter names whose store is meant. Only the default user
 * exists today; root's store would be a second entry in SSH_KEY_STORES.
 */

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

import {
	SSH_PRIVATE_KEY_RE,
	type SshKeyAddResponse,
	type SshKeyRefusal,
	type SshKeysResponse,
	type SshPublicKey,
} from "@ceraui/rpc/schemas";

import { syncParentDirectory } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";

export type SshKeyAccount = "user";

const SSH_KEY_STORES: Record<SshKeyAccount, string> = {
	user: "/data/ceralive/ssh/authorized_keys",
};

/** Longest single key line accepted from the operator, in UTF-8 bytes. */
export const MAX_KEY_LINE_BYTES = 8192;
/** Most keys the list manages. */
export const MAX_KEYS = 64;
/** Largest store this module reads or writes. */
export const MAX_STORE_BYTES = 256 * 1024;
/** Smallest RSA modulus accepted for a new key. */
export const MIN_RSA_BITS = 2048;
/** OpenSSH refuses larger RSA keys. */
const MAX_RSA_BITS = 16384;

type KeyShape =
	| { kind: "ed25519"; sk: boolean }
	| { kind: "ecdsa"; curve: string; pointBytes: number; sk: boolean }
	| { kind: "rsa" };

const KEY_SHAPES: Readonly<Record<string, KeyShape>> = {
	"ssh-ed25519": { kind: "ed25519", sk: false },
	"sk-ssh-ed25519@openssh.com": { kind: "ed25519", sk: true },
	"ecdsa-sha2-nistp256": {
		kind: "ecdsa",
		curve: "nistp256",
		pointBytes: 65,
		sk: false,
	},
	"ecdsa-sha2-nistp384": {
		kind: "ecdsa",
		curve: "nistp384",
		pointBytes: 97,
		sk: false,
	},
	"ecdsa-sha2-nistp521": {
		kind: "ecdsa",
		curve: "nistp521",
		pointBytes: 133,
		sk: false,
	},
	"sk-ecdsa-sha2-nistp256@openssh.com": {
		kind: "ecdsa",
		curve: "nistp256",
		pointBytes: 65,
		sk: true,
	},
	"ssh-rsa": { kind: "rsa" },
};

/**
 * Key types OpenSSH knows but this list does not take: DSA (refused by current
 * OpenSSH) and certificates (they need a CA setup, not a plain entry).
 */
function isUnsupportedKeyType(token: string): boolean {
	return token === "ssh-dss" || token.endsWith("-cert-v01@openssh.com");
}

function isKeyTypeToken(token: string): boolean {
	return Object.hasOwn(KEY_SHAPES, token) || isUnsupportedKeyType(token);
}

export type ParsedSshKey = {
	type: string;
	blob: string;
	comment: string;
	fingerprint: string;
	bits?: number;
};

export type SshKeyParse =
	| { ok: true; key: ParsedSshKey }
	| { ok: false; reason: SshKeyRefusal };

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// Any control character except tab (normalised to a space below).
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;

/** Reads the SSH wire encoding (RFC 4251 `string`/`mpint`) of a key blob. */
class BlobReader {
	private offset = 0;
	constructor(private readonly bytes: Buffer) {}

	string(): Buffer | undefined {
		if (this.offset + 4 > this.bytes.length) return undefined;
		const length = this.bytes.readUInt32BE(this.offset);
		const start = this.offset + 4;
		if (length > this.bytes.length - start) return undefined;
		this.offset = start + length;
		return this.bytes.subarray(start, start + length);
	}

	get done(): boolean {
		return this.offset === this.bytes.length;
	}
}

/** Bit length of a positive SSH `mpint`, or undefined for zero or negative. */
function mpintBits(value: Buffer): number | undefined {
	let start = 0;
	while (start < value.length && value[start] === 0) start++;
	if (start === value.length) return undefined;
	if (start === 0 && (value[0] ?? 0) & 0x80) return undefined;
	const first = value[start] ?? 0;
	return (value.length - start - 1) * 8 + (32 - Math.clz32(first));
}

/** Checks the decoded blob against the declared type; returns RSA bits if any. */
function checkBlob(
	type: string,
	shape: KeyShape,
	blob: Buffer,
): { ok: true; bits?: number } | { ok: false } {
	const reader = new BlobReader(blob);
	const innerType = reader.string();
	if (innerType?.toString("latin1") !== type) return { ok: false };

	let bits: number | undefined;
	switch (shape.kind) {
		case "ed25519": {
			if (reader.string()?.length !== 32) return { ok: false };
			break;
		}
		case "ecdsa": {
			if (reader.string()?.toString("latin1") !== shape.curve) {
				return { ok: false };
			}
			const point = reader.string();
			if (point?.length !== shape.pointBytes || point[0] !== 0x04) {
				return { ok: false };
			}
			break;
		}
		case "rsa": {
			const exponent = reader.string();
			const modulus = reader.string();
			if (!exponent || !modulus) return { ok: false };
			const exponentBits = mpintBits(exponent);
			bits = mpintBits(modulus);
			if (exponentBits === undefined || bits === undefined) {
				return { ok: false };
			}
			if (bits > MAX_RSA_BITS) return { ok: false };
			break;
		}
	}
	if ("sk" in shape && shape.sk && reader.string() === undefined) {
		return { ok: false };
	}
	if (!reader.done) return { ok: false };
	return bits === undefined ? { ok: true } : { ok: true, bits };
}

export function sshKeyFingerprint(blob: Buffer): string {
	const digest = createHash("sha256").update(blob).digest("base64");
	return `SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Parses one authorized-keys line that must be a plain key: type, base64 key
 * blob, optional comment. The line carries no line break.
 */
export function parseSshKeyLine(line: string): SshKeyParse {
	const text = line.trim();
	if (text === "") return { ok: false, reason: "empty" };
	if (Buffer.byteLength(text, "utf8") > MAX_KEY_LINE_BYTES) {
		return { ok: false, reason: "too_long" };
	}
	if (SSH_PRIVATE_KEY_RE.test(text)) {
		return { ok: false, reason: "private_key" };
	}
	if (CONTROL_RE.test(text)) return { ok: false, reason: "malformed" };

	const tokens = text.split(/[ \t]+/);
	const type = tokens[0] ?? "";
	const shape = Object.hasOwn(KEY_SHAPES, type) ? KEY_SHAPES[type] : undefined;
	if (!shape) {
		if (isUnsupportedKeyType(type))
			return { ok: false, reason: "unknown_type" };
		// A known key type further along means something stands in front of it:
		// an options prefix such as `command="..."`, `from=` or `no-pty`.
		if (tokens.slice(1).some(isKeyTypeToken) || /[=,"]/.test(type)) {
			return { ok: false, reason: "options_not_allowed" };
		}
		return { ok: false, reason: "unknown_type" };
	}

	const encoded = tokens[1] ?? "";
	if (!BASE64_RE.test(encoded) || encoded.length % 4 !== 0) {
		return { ok: false, reason: "malformed" };
	}
	const blob = Buffer.from(encoded, "base64");
	if (blob.toString("base64") !== encoded) {
		return { ok: false, reason: "malformed" };
	}
	const checked = checkBlob(type, shape, blob);
	if (!checked.ok) return { ok: false, reason: "malformed" };

	const key: ParsedSshKey = {
		type,
		blob: encoded,
		comment: tokens.slice(2).join(" "),
		fingerprint: sshKeyFingerprint(blob),
	};
	if (checked.bits !== undefined) key.bits = checked.bits;
	return { ok: true, key };
}

/**
 * Validates a key the operator pasted. A single trailing line break (LF or
 * CRLF, as a copied `.pub` line often carries) is accepted; any other line
 * break means more than one line.
 */
export function validateNewSshKey(input: string): SshKeyParse {
	if (Buffer.byteLength(input, "utf8") > MAX_KEY_LINE_BYTES * 2) {
		return { ok: false, reason: "too_long" };
	}
	if (SSH_PRIVATE_KEY_RE.test(input)) {
		return { ok: false, reason: "private_key" };
	}
	const text = input.trim();
	if (/[\r\n\u2028\u2029]/.test(text)) {
		return { ok: false, reason: "multiple_lines" };
	}
	const parsed = parseSshKeyLine(text);
	if (!parsed.ok) return parsed;
	if (parsed.key.bits !== undefined && parsed.key.bits < MIN_RSA_BITS) {
		return { ok: false, reason: "weak_key" };
	}
	return parsed;
}

export function formatSshKeyLine(key: ParsedSshKey): string {
	return key.comment === ""
		? `${key.type} ${key.blob}`
		: `${key.type} ${key.blob} ${key.comment}`;
}

type StoreLine =
	| { kind: "key"; text: string; key: ParsedSshKey }
	| { kind: "other"; text: string }
	| { kind: "blank"; text: string };

/** Splits a store into lines; CRLF line ends are read as LF. */
export function parseSshKeyStore(content: string): StoreLine[] {
	const lines = content.split("\n").map((line) => line.replace(/\r$/, ""));
	if (lines.at(-1) === "") lines.pop();
	return lines.map((text): StoreLine => {
		const trimmed = text.trim();
		if (trimmed === "" || trimmed.startsWith("#")) {
			return { kind: "blank", text };
		}
		const parsed = parseSshKeyLine(trimmed);
		return parsed.ok
			? { kind: "key", text, key: parsed.key }
			: { kind: "other", text };
	});
}

function serializeStore(lines: readonly StoreLine[]): string {
	return lines.length === 0
		? ""
		: `${lines.map((line) => line.text).join("\n")}\n`;
}

function publicKey(key: ParsedSshKey): SshPublicKey {
	const entry: SshPublicKey = {
		type: key.type,
		fingerprint: key.fingerprint,
		comment: key.comment,
	};
	if (key.bits !== undefined) entry.bits = key.bits;
	return entry;
}

function listedKeys(lines: readonly StoreLine[]): SshPublicKey[] {
	const seen = new Set<string>();
	const keys: SshPublicKey[] = [];
	for (const line of lines) {
		if (line.kind !== "key" || seen.has(line.key.fingerprint)) continue;
		seen.add(line.key.fingerprint);
		keys.push(publicKey(line.key));
	}
	return keys;
}

function respond(lines: readonly StoreLine[]): SshKeysResponse {
	return {
		success: true,
		keys: listedKeys(lines),
		otherLines: lines.filter((line) => line.kind === "other").length,
	};
}

function refuse(reason: SshKeyRefusal, lines?: readonly StoreLine[]) {
	return lines
		? { ...respond(lines), success: false, error: reason }
		: { success: false, error: reason, keys: [], otherLines: 0 };
}

/* ---------------------------------------------------------------------------
 * Store access
 * ------------------------------------------------------------------------- */

export type SshKeyStoreSnapshot = {
	content: string;
	uid: number;
	gid: number;
};

export type SshKeyStoreIo = {
	/** Undefined when there is no usable store. */
	read(account: SshKeyAccount): Promise<SshKeyStoreSnapshot | undefined>;
	/** Throws when the store could not be replaced; it is then unchanged. */
	write(
		account: SshKeyAccount,
		content: string,
		owner: { uid: number; gid: number },
	): Promise<void>;
};

class StoreUnavailable extends Error {}

/** Opens the store without following a link and reads it with its owner. */
async function readStoreFile(file: string): Promise<SshKeyStoreSnapshot> {
	const dir = await lstat(path.dirname(file));
	if (!dir.isDirectory()) throw new StoreUnavailable("not a directory");
	const handle = await open(
		file,
		fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new StoreUnavailable("not a regular file");
		if (stat.size > MAX_STORE_BYTES) throw new StoreUnavailable("too large");
		const bytes = await handle.readFile();
		if (bytes.length > MAX_STORE_BYTES) {
			throw new StoreUnavailable("too large");
		}
		return {
			content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
			uid: stat.uid,
			gid: stat.gid,
		};
	} finally {
		await handle.close();
	}
}

/**
 * Replaces the store atomically: a new file next to it (created exclusively,
 * never through a link), mode 0600 and the store's owner set before any byte
 * lands, flushed, renamed over the store, then the directory flushed. The
 * shared `writeFileAtomicSync` is not used because it neither creates the temp
 * file exclusively nor sets its owner, and this file is read by sshd as the
 * user's own.
 */
async function writeStoreFile(
	file: string,
	content: string,
	owner: { uid: number; gid: number },
): Promise<void> {
	const dir = path.dirname(file);
	const tmp = path.join(
		dir,
		`.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const handle = await open(
		tmp,
		fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_EXCL |
			fsConstants.O_NOFOLLOW,
		0o600,
	);
	try {
		try {
			await handle.chmod(0o600);
			await handle.chown(owner.uid, owner.gid);
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		const current = await lstat(file);
		if (!current.isFile()) throw new Error("store is no longer a file");
		await rename(tmp, file);
	} catch (err) {
		await unlink(tmp).catch(() => undefined);
		throw err;
	}
	try {
		syncParentDirectory(file);
	} catch (err) {
		logger.error(
			`SSH keys: could not flush ${dir} after saving the key list; the change may not survive a power cut: ${errorCode(err)}`,
		);
	}
}

function errorCode(err: unknown): string {
	if (err instanceof StoreUnavailable) return err.message;
	if (err && typeof err === "object" && "code" in err) {
		return String((err as { code: unknown }).code);
	}
	return err instanceof Error ? err.message : String(err);
}

let storePaths: Record<SshKeyAccount, string> = { ...SSH_KEY_STORES };

const fileStoreIo: SshKeyStoreIo = {
	async read(account) {
		try {
			return await readStoreFile(storePaths[account]);
		} catch (err) {
			logger.warn(`SSH keys: the key store is unavailable (${errorCode(err)})`);
			return undefined;
		}
	},
	async write(account, content, owner) {
		await writeStoreFile(storePaths[account], content, owner);
	},
};

// Dev-mock store: an in-memory file, so the dialog can be driven without a
// device. resetMockSshKeys() clears it for test isolation.
let mockStoreContent = "";

export function resetMockSshKeys(content = ""): void {
	mockStoreContent = content;
}

const mockStoreIo: SshKeyStoreIo = {
	async read() {
		return { content: mockStoreContent, uid: 0, gid: 0 };
	},
	async write(_account, content) {
		mockStoreContent = content;
	},
};

let storeIoOverride: SshKeyStoreIo | undefined;

/** Test seam: point the real file store at another path. */
export function setSshKeyStorePathForTest(
	account: SshKeyAccount,
	file: string,
): void {
	storePaths[account] = file;
}

/** Test seam: replace the store access entirely. */
export function setSshKeyStoreIoForTest(io: SshKeyStoreIo | undefined): void {
	storeIoOverride = io;
}

export function resetSshKeyStoreForTest(): void {
	storePaths = { ...SSH_KEY_STORES };
	storeIoOverride = undefined;
	mockStoreContent = "";
}

function storeIo(): SshKeyStoreIo {
	if (storeIoOverride) return storeIoOverride;
	return shouldUseMocks() ? mockStoreIo : fileStoreIo;
}

/* ---------------------------------------------------------------------------
 * Operations
 * ------------------------------------------------------------------------- */

// One mutation at a time, so two adds cannot both read the old list and the
// second write drop the first key.
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T>): Promise<T> {
	const next = queue.then(work, work);
	queue = next.catch(() => undefined);
	return next;
}

async function readLines(
	account: SshKeyAccount,
): Promise<{ lines: StoreLine[]; snapshot: SshKeyStoreSnapshot } | undefined> {
	const snapshot = await storeIo().read(account);
	if (!snapshot) return undefined;
	return { lines: parseSshKeyStore(snapshot.content), snapshot };
}

async function save(
	account: SshKeyAccount,
	lines: StoreLine[],
	snapshot: SshKeyStoreSnapshot,
): Promise<boolean> {
	const content = serializeStore(lines);
	try {
		await storeIo().write(account, content, {
			uid: snapshot.uid,
			gid: snapshot.gid,
		});
		return true;
	} catch (err) {
		logger.error(`SSH keys: could not save the key list (${errorCode(err)})`);
		return false;
	}
}

export async function listSshKeys(
	account: SshKeyAccount = "user",
): Promise<SshKeysResponse> {
	const read = await readLines(account);
	return read ? respond(read.lines) : refuse("store_unavailable");
}

export function addSshKey(
	input: string,
	account: SshKeyAccount = "user",
): Promise<SshKeyAddResponse> {
	const parsed = validateNewSshKey(input);
	return serialized(async () => {
		const read = await readLines(account);
		if (!read) return refuse("store_unavailable");
		if (!parsed.ok) return refuse(parsed.reason, read.lines);
		const { key } = parsed;

		if (
			read.lines.some(
				(line) =>
					line.kind === "key" && line.key.fingerprint === key.fingerprint,
			)
		) {
			return refuse("duplicate", read.lines);
		}
		if (listedKeys(read.lines).length >= MAX_KEYS) {
			return refuse("too_many_keys", read.lines);
		}
		const lines: StoreLine[] = [
			...read.lines,
			{ kind: "key", text: formatSshKeyLine(key), key },
		];
		if (Buffer.byteLength(serializeStore(lines), "utf8") > MAX_STORE_BYTES) {
			return refuse("store_full", read.lines);
		}
		if (!(await save(account, lines, read.snapshot))) {
			return refuse("write_failed", read.lines);
		}
		logger.info(`SSH keys: added ${key.type} key ${key.fingerprint}`);
		return { ...respond(lines), added: publicKey(key) };
	});
}

export function removeSshKey(
	fingerprint: string,
	account: SshKeyAccount = "user",
): Promise<SshKeysResponse> {
	return serialized(async () => {
		const read = await readLines(account);
		if (!read) return refuse("store_unavailable");
		const lines = read.lines.filter(
			(line) => !(line.kind === "key" && line.key.fingerprint === fingerprint),
		);
		if (lines.length === read.lines.length) {
			return refuse("not_found", read.lines);
		}
		if (!(await save(account, lines, read.snapshot))) {
			return refuse("write_failed", read.lines);
		}
		logger.info(`SSH keys: removed key ${fingerprint}`);
		return respond(lines);
	});
}
