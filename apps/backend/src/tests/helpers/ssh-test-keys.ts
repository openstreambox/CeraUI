/*
 * Synthetic SSH public keys for tests, generated at run time. No key here
 * belongs to anyone: each call makes a fresh key pair and keeps only the
 * public half, encoded the way OpenSSH writes a `.pub` line.
 */

import { generateKeyPairSync, randomBytes } from "node:crypto";

function sshString(value: Buffer | string): Buffer {
	const bytes =
		typeof value === "string" ? Buffer.from(value, "latin1") : value;
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

/** A positive SSH mpint from an unsigned big-endian magnitude. */
function sshMpint(magnitude: Buffer): Buffer {
	let start = 0;
	while (start < magnitude.length - 1 && magnitude[start] === 0) start++;
	const trimmed = magnitude.subarray(start);
	const value =
		(trimmed[0] ?? 0) & 0x80
			? Buffer.concat([Buffer.from([0]), trimmed])
			: trimmed;
	return sshString(value);
}

function fromBase64Url(value: string | undefined): Buffer {
	if (!value) throw new Error("missing JWK member");
	return Buffer.from(value, "base64url");
}

export function blobLine(type: string, parts: Buffer[], comment?: string) {
	const blob = Buffer.concat([sshString(type), ...parts]).toString("base64");
	return comment === undefined
		? `${type} ${blob}`
		: `${type} ${blob} ${comment}`;
}

export function ed25519Line(comment?: string): string {
	const { publicKey } = generateKeyPairSync("ed25519");
	const jwk = publicKey.export({ format: "jwk" });
	return blobLine("ssh-ed25519", [sshString(fromBase64Url(jwk.x))], comment);
}

const CURVES = {
	nistp256: { node: "prime256v1", size: 32 },
	nistp384: { node: "secp384r1", size: 48 },
	nistp521: { node: "secp521r1", size: 66 },
} as const;

/** An uncompressed point of a fresh key pair on the curve. */
function ecdsaPoint(curve: keyof typeof CURVES): Buffer {
	const { node, size } = CURVES[curve];
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: node });
	const jwk = publicKey.export({ format: "jwk" });
	const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(size - b.length), b]);
	return Buffer.concat([
		Buffer.from([0x04]),
		pad(fromBase64Url(jwk.x)),
		pad(fromBase64Url(jwk.y)),
	]);
}

export function ecdsaLine(
	curve: keyof typeof CURVES,
	comment?: string,
): string {
	return blobLine(
		`ecdsa-sha2-${curve}`,
		[sshString(curve), sshString(ecdsaPoint(curve))],
		comment,
	);
}

export function rsaLine(bits: number, comment?: string): string {
	const { publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
	const jwk = publicKey.export({ format: "jwk" });
	return blobLine(
		"ssh-rsa",
		[sshMpint(fromBase64Url(jwk.e)), sshMpint(fromBase64Url(jwk.n))],
		comment,
	);
}

/** A security-key ed25519 entry: random 32-byte point plus an application. */
export function skEd25519Line(comment?: string): string {
	return blobLine(
		"sk-ssh-ed25519@openssh.com",
		[sshString(randomBytes(32)), sshString("ssh:")],
		comment,
	);
}

/** A security-key ECDSA P-256 entry: a real point plus an application. */
export function skEcdsaLine(comment?: string): string {
	return blobLine(
		"sk-ecdsa-sha2-nistp256@openssh.com",
		[
			sshString("nistp256"),
			sshString(ecdsaPoint("nistp256")),
			sshString("ssh:"),
		],
		comment,
	);
}

export { sshMpint, sshString };
