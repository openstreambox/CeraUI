/*
 * Log and export redaction applies both key rule sets: the setting rules
 * (stream IDs, tokens, named credentials) and the credential word rule with
 * its parent key. Each case below is caught by one set only, so dropping
 * either set leaks it. The local config frame keeps the setting rules alone.
 * Synthetic values only.
 */
import { expect, test } from "bun:test";
import { publicLocalConfig } from "../helpers/local-config-projection.ts";
import {
	isSettingSecretKey,
	logRedact,
	REDACTED,
	redactSensitiveKeys,
} from "../helpers/logger.ts";
import { isSecretWordKey } from "../helpers/secret-key-words.ts";
import { buildRedactor } from "../modules/device-logs/redaction.ts";

const WORD_ONLY: Array<[string, string | undefined]> = [
	["hash", "ssh"],
	["key", "remote"],
	["wireguard_key", undefined],
	["passThrough", undefined],
];
const SETTING_ONLY = ["srt_streamid", "activation_code", "session_cookie"];

test("each case is caught by one rule set only", () => {
	for (const [key, parent] of WORD_ONLY) {
		expect(isSecretWordKey(key, parent)).toBe(true);
		expect(isSettingSecretKey(key)).toBe(false);
	}
	for (const key of SETTING_ONLY) {
		expect(isSettingSecretKey(key)).toBe(true);
		expect(isSecretWordKey(key)).toBe(false);
	}
});

test("a log record masks values under either rule set", () => {
	const out = logRedact({
		ssh: { hash: "fixture-ssh-hash-11" },
		remote: { key: "fixture-remote-key-12" },
		wireguard_key: "fixture-wg-13",
		srt_streamid: "fixture-stream-14",
		activation_code: "fixture-activation-15",
		session_cookie: "fixture-cookie-16",
		max_br: 5000,
	});
	expect(out).toEqual({
		ssh: { hash: REDACTED },
		remote: { key: REDACTED },
		wireguard_key: REDACTED,
		srt_streamid: REDACTED,
		activation_code: REDACTED,
		session_cookie: REDACTED,
		max_br: 5000,
	});
});

test("the key walk passes the parent key down to nested values", () => {
	expect(
		redactSensitiveKeys({ outer: { ssh: { hash: "fixture-ssh-hash-21" } } }),
	).toEqual({ outer: { ssh: { hash: REDACTED } } });
});

test("journal text masks credential members and setting keys, with labels where they have one", () => {
	const redactor = buildRedactor([]);
	const line =
		'{"ssh":{"hash":"fixture-ssh-hash-31"},"wireguard_key":"fixture-wg-32","srt_streamid":"fixture-stream-33"}';
	const { text } = redactor.text(line, undefined, { keys: true });
	for (const value of [
		"fixture-ssh-hash-31",
		"fixture-wg-32",
		"fixture-stream-33",
	])
		expect(text).not.toContain(value);
	expect(text).toContain('"hash":"[REDACTED:ssh]"');
	expect(redactor.keys("restart ssh_pass=fixture-stale-34 ok").text).toBe(
		"restart ssh_pass=[REDACTED:ssh] ok",
	);
});

test("the local config frame keeps a mode named like a pass word; the log masks it", () => {
	const config = { passThrough: "auto", max_br: 5000 };
	expect(publicLocalConfig(config)).toMatchObject({ passThrough: "auto" });
	expect(logRedact(config)).toEqual({ passThrough: REDACTED, max_br: 5000 });
});
