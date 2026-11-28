/*
 * Journal message text in the support export and bundle: secret keys are
 * masked by name on the original text (`Redactor.keys`), before the held-value
 * and pattern rules run. Synthetic values only.
 */
import { expect, test } from "bun:test";
import { buildRedactor } from "../modules/device-logs/redaction.ts";

test("a stale value under a secret key is masked though nothing holds it", () => {
	const redactor = buildRedactor([]);
	expect(
		redactor.keys("restart ssh_pass=fixture-stale-41 remote_key=k-52 ok").text,
	).toBe("restart ssh_pass=[REDACTED] remote_key=[REDACTED] ok");
	expect(redactor.keys('{"ssh_pass_hash":"$6$s$h","n":1}').text).toBe(
		'{"ssh_pass_hash":"[REDACTED]","n":1}',
	);
});

test("a value that is exactly one held secret keeps that secret's typed marker", () => {
	const redactor = buildRedactor([
		{ kind: "hotspot", value: "fixture-wpa-63" },
	]);
	expect(redactor.keys("psk=fixture-wpa-63 up").text).toBe(
		"psk=[REDACTED:hotspot] up",
	);
	expect(redactor.keys('{"psk":"fixture-wpa-63"}').text).toBe(
		'{"psk":"[REDACTED:hotspot]"}',
	);
});

test("a held value that crosses a key's value is masked with it whole", () => {
	const redactor = buildRedactor([
		{ kind: "password", value: "fixture-held two" },
	]);
	const out = redactor.keys("token=fixture-held two words").text;
	expect(out).not.toContain("fixture-held");
	expect(out).not.toContain(" two");
	expect(out).toEndWith(" words");
});

test("a held value that is a key's own name doesn't hide the key", () => {
	const redactor = buildRedactor([{ kind: "password", value: "remote_key" }]);
	const keyed = redactor.keys('{"remote_key":"fixture-stale-74"}').text;
	expect(keyed).not.toContain("fixture-stale-74");
	expect(redactor.known(keyed).text).not.toContain("fixture-stale-74");
	expect(redactor.text(keyed).text).not.toContain("fixture-stale-74");
});

test("SRT passphrase fields are left to their own typed rules", () => {
	const redactor = buildRedactor([]);
	const line = 'cfg {"passphrase":"fixture-srt-85"}';
	expect(redactor.keys(line).text).toBe(line);
	expect(redactor.known(line).text).toBe(
		'cfg {"passphrase":"[REDACTED:srt_passphrase]"}',
	);
});
