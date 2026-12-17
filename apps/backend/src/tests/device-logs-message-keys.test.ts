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
	).toBe("restart ssh_pass=[REDACTED:ssh] remote_key=[REDACTED:remote_key] ok");
	expect(redactor.keys('{"ssh_pass_hash":"$6$s$h","n":1}').text).toBe(
		'{"ssh_pass_hash":"[REDACTED:ssh]","n":1}',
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

test("SRT passphrase fields get their typed marker, at any escaping level", () => {
	const redactor = buildRedactor([]);
	const line = 'cfg {"passphrase":"fixture-srt-85"}';
	expect(redactor.keys(line).text).toBe(
		'cfg {"passphrase":"[REDACTED:srt_passphrase]"}',
	);
	const deep = JSON.stringify({
		m: JSON.stringify({ n: JSON.stringify({ passphrase: "fixture-srt-86" }) }),
	});
	for (const text of [
		redactor.keys(deep).text,
		redactor.text(deep, undefined, { keys: true }).text,
	])
		expect(text).not.toContain("fixture-srt-86");
});

test("a key's value that starts a Bearer token doesn't cut the token's match", () => {
	const out = buildRedactor([]).text(
		"token=Bearer fixture-tail-93 end",
		undefined,
		{
			keys: true,
		},
	).text;
	expect(out).not.toContain("fixture-tail-93");
	expect(out).toEndWith(" end");
});

test("a held value across two keys is one typed mask, counted once", () => {
	const redactor = buildRedactor([{ kind: "hotspot", value: "one&token=two" }]);
	for (const result of [
		redactor.keys("psk=one&token=two up"),
		redactor.text("psk=one&token=two up", undefined, { keys: true }),
	]) {
		expect(result.text).toBe("psk=[REDACTED:hotspot] up");
		expect(result.redactions).toBe(1);
	}
});

test("a URI passphrase the older pattern reads past # keeps its typed marker", () => {
	const out = buildRedactor([]).text(
		"srt://fixture?passphrase=fixture-value#note",
		undefined,
		{ keys: true },
	).text;
	expect(out).toContain("[REDACTED:srt_passphrase]");
	expect(out).not.toContain("fixture-value");
});

test("two keys' values widened over one held value are one span", () => {
	const redactor = buildRedactor([{ kind: "ssh", value: "held-a secret=cd" }]);
	for (const result of [
		redactor.keys("token=held-a secret=cdXY tail"),
		redactor.text("token=held-a secret=cdXY tail", undefined, { keys: true }),
	]) {
		expect(result.text).toBe("token=[REDACTED] tail");
		expect(result.redactions).toBe(1);
	}
});

test("the lexer's escaped and encoded forms reach both downloads", () => {
	const redactor = buildRedactor([]);
	for (const line of [
		String.raw`cfg ssh_pass=\"head\\\"fixture-tail\" end`,
		String.raw`srt://f?token=\"head\"fixture-tail&mode=caller`,
		"srt://f?token=fixture-v&%70sk=fixture-tail x",
		JSON.stringify({
			diagnostic: 'ssh_pass="fixture-head\\',
			ssh_pass: "fixture-tail",
		}).slice('{"diagnostic":"'.length),
		String.raw`srt://f?token=\"fixture-head\"&amp;psk=\"one fixture-tail\"`,
		"diagnostic progress=100%username=fixture-tail",
		String.raw`srt://f?token=\"head"fixture-tail&mode=caller`,
		String.raw`cfg ssh_pass=\"head"fixture-tail\" end`,
		String.raw`srt://f?token=\"head\\"fixture-tail&mode=caller`,
		String.raw`cfg ssh_pass=\"head" fixture-tail\" end`,
		String.raw`srt://f?token=\"head" fixture-tail&mode=caller`,
	]) {
		expect(redactor.keys(line).text).not.toContain("fixture-tail");
		expect(redactor.text(line, undefined, { keys: true }).text).not.toContain(
			"fixture-tail",
		);
	}
});
