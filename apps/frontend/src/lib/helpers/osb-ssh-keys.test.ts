// @vitest-environment jsdom
/**
 * The SSH keys view mapping: every refusal has its own sentence, the mapping has
 * no fallback arm, and each key row shows a type label and a name.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { m } from "@ceraui/i18n/svelte";
import { sshKeyRefusalSchema } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import { sshKeyRefusalMessage, sshKeyRow, sshKeyTypeLabel } from "./ssh-keys";

const SOURCE_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"ssh-keys.ts",
);
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;

function strippedSource(): string {
	return readFileSync(SOURCE_PATH, "utf8")
		.replaceAll(/\/\*[\s\S]*?\*\//g, "")
		.replaceAll(/^\s*\/\/.*$/gm, "");
}

describe("sshKeyRefusalMessage", () => {
	const tokens = sshKeyRefusalSchema.options;

	it("gives every refusal token its own non-empty sentence", () => {
		const messages = tokens.map((token) => sshKeyRefusalMessage(token));
		for (const [index, message] of messages.entries()) {
			expect(message.trim(), tokens[index]).not.toBe("");
			expect(message, tokens[index]).not.toBe(tokens[index]);
			expect(message, tokens[index]).not.toMatch(/advanced\.sshKeys/);
		}
		expect(new Set(messages).size).toBe(tokens.length);
	});

	it("says what was wrong in the cases an operator meets first", () => {
		expect(sshKeyRefusalMessage("private_key")).toBe(
			"This is a private key, so it was not saved. Paste the public key instead: the line from the .pub file.",
		);
		expect(sshKeyRefusalMessage("options_not_allowed")).toMatch(/options/);
		expect(sshKeyRefusalMessage("weak_key")).toMatch(/2048/);
		expect(sshKeyRefusalMessage("unknown_type")).toMatch(
			/Ed25519, ECDSA or RSA/,
		);
	});

	it("has no default arm and no nullish fallback in the shipped source", () => {
		const source = strippedSource();
		expect(source).not.toMatch(/\bdefault\s*:/);
		expect(source).not.toContain("??");
	});

	it("the detector finds a planted default arm", () => {
		const planted = `${strippedSource()}\n\t\tdefault:\n\t\t\treturn "";`;
		expect(planted).toMatch(/\bdefault\s*:/);
	});
});

describe("sshKeyTypeLabel", () => {
	it.each([
		["ssh-ed25519", undefined, "Ed25519"],
		["sk-ssh-ed25519@openssh.com", undefined, "Ed25519-SK"],
		["ecdsa-sha2-nistp256", undefined, "ECDSA P-256"],
		["ecdsa-sha2-nistp384", undefined, "ECDSA P-384"],
		["ecdsa-sha2-nistp521", undefined, "ECDSA P-521"],
		["sk-ecdsa-sha2-nistp256@openssh.com", undefined, "ECDSA-SK P-256"],
		["ssh-rsa", 3072, "RSA 3072"],
		["ssh-rsa", undefined, "RSA"],
	] as const)("%s (%s bits) reads %s", (type, bits, label) => {
		expect(sshKeyTypeLabel(type, bits)).toBe(label);
	});

	it("passes an unlisted type through unchanged", () => {
		expect(sshKeyTypeLabel("ssh-future")).toBe("ssh-future");
		// A prototype member is not a label.
		expect(sshKeyTypeLabel("toString")).toBe("toString");
	});
});

describe("sshKeyRow", () => {
	it("uses the comment as the name and keeps the fingerprint", () => {
		expect(
			sshKeyRow({
				type: "ssh-ed25519",
				fingerprint: FINGERPRINT,
				comment: "laptop",
			}),
		).toEqual({
			fingerprint: FINGERPRINT,
			typeLabel: "Ed25519",
			name: "laptop",
			unnamed: false,
		});
	});

	it("names a key without a comment with the stand-in", () => {
		for (const comment of ["", "   "]) {
			const row = sshKeyRow({
				type: "ssh-rsa",
				fingerprint: FINGERPRINT,
				comment,
				bits: 4096,
			});
			expect(row.name).toBe(m["advanced.sshKeys.noComment"]());
			expect(row.name).toBe("Unnamed key");
			expect(row.unnamed).toBe(true);
			expect(row.typeLabel).toBe("RSA 4096");
		}
	});
});
