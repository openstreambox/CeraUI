/**
 * View mapping for the SSH keys field in the SSH Access dialog.
 *
 * Every refusal token the backend can return has its own sentence. The mapping
 * is a `switch` without a fallback arm, so a token added to the schema does not
 * compile until it has copy, and the test checks the shipped source for that.
 */
import { m } from "@ceraui/i18n/svelte";
import {
	SSH_KEY_INPUT_MAX_LENGTH,
	SSH_PRIVATE_KEY_RE,
	type SshKeyRefusal,
	type SshPublicKey,
} from "@ceraui/rpc/schemas";

export function sshKeyRefusalMessage(reason: SshKeyRefusal): string {
	switch (reason) {
		case "empty":
			return m["advanced.sshKeys.error.empty"]();
		case "multiple_lines":
			return m["advanced.sshKeys.error.multipleLines"]();
		case "too_long":
			return m["advanced.sshKeys.error.tooLong"]();
		case "private_key":
			return m["advanced.sshKeys.error.privateKey"]();
		case "options_not_allowed":
			return m["advanced.sshKeys.error.optionsNotAllowed"]();
		case "unknown_type":
			return m["advanced.sshKeys.error.unknownType"]();
		case "malformed":
			return m["advanced.sshKeys.error.malformed"]();
		case "weak_key":
			return m["advanced.sshKeys.error.weakKey"]();
		case "duplicate":
			return m["advanced.sshKeys.error.duplicate"]();
		case "too_many_keys":
			return m["advanced.sshKeys.error.tooManyKeys"]();
		case "store_full":
			return m["advanced.sshKeys.error.storeFull"]();
		case "not_found":
			return m["advanced.sshKeys.error.notFound"]();
		case "store_unavailable":
			return m["advanced.sshKeys.error.storeUnavailable"]();
		case "write_failed":
			return m["advanced.sshKeys.error.writeFailed"]();
	}
}

/**
 * The refusals the field gives before it sends anything. A private key never
 * leaves the page, and a paste longer than the request may carry would only
 * come back as a rejected call, without its reason.
 */
export function localSshKeyRefusal(draft: string): SshKeyRefusal | undefined {
	if (SSH_PRIVATE_KEY_RE.test(draft)) return "private_key";
	if (draft.length > SSH_KEY_INPUT_MAX_LENGTH) return "too_long";
	return undefined;
}

const TYPE_LABELS: Readonly<Record<string, string>> = {
	"ssh-ed25519": "Ed25519",
	"sk-ssh-ed25519@openssh.com": "Ed25519-SK",
	"ecdsa-sha2-nistp256": "ECDSA P-256",
	"ecdsa-sha2-nistp384": "ECDSA P-384",
	"ecdsa-sha2-nistp521": "ECDSA P-521",
	"sk-ecdsa-sha2-nistp256@openssh.com": "ECDSA-SK P-256",
};

/** Algorithm names are technical identifiers and stay untranslated. */
export function sshKeyTypeLabel(type: string, bits?: number): string {
	if (type === "ssh-rsa") return bits ? `RSA ${bits}` : "RSA";
	const label = Object.hasOwn(TYPE_LABELS, type)
		? TYPE_LABELS[type]
		: undefined;
	return label === undefined ? type : label;
}

export interface SshKeyRow {
	/** The key's identity on the wire; remove sends exactly this. */
	fingerprint: string;
	typeLabel: string;
	/** The comment, or a stand-in when the key has none. */
	name: string;
	/** True when `name` is the stand-in, so the view can de-emphasise it. */
	unnamed: boolean;
}

export function sshKeyRow(key: SshPublicKey): SshKeyRow {
	const comment = key.comment.trim();
	return {
		fingerprint: key.fingerprint,
		typeLabel: sshKeyTypeLabel(key.type, key.bits),
		name: comment || m["advanced.sshKeys.noComment"](),
		unnamed: comment === "",
	};
}
