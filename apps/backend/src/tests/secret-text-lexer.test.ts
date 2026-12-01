import { describe, expect, test } from "bun:test";

import { isSensitiveKey } from "../helpers/logger.ts";
import {
	maskSecretValues,
	type SecretTextRules,
	secretValueSpans,
} from "../helpers/secret-text-lexer.ts";

const RULES: SecretTextRules = {
	isSecretKey: isSensitiveKey,
	marker: () => "[M]",
};
const mask = (text: string) => maskSecretValues(text, RULES);
const SECRET = "fixture-secret-91";

describe("secret text lexer", () => {
	test.each([
		[
			`{"ssh_pass":"${SECRET}","max_br":5000}`,
			'{"ssh_pass":"[M]","max_br":5000}',
		],
		[`{"pin" : 1234, "port":9000}`, '{"pin" : [M], "port":9000}'],
		[
			JSON.stringify({
				preview: JSON.stringify({ remote_key: `a"${SECRET}` }),
			}),
			JSON.stringify({ preview: JSON.stringify({ remote_key: "[M]" }) }),
		],
		[
			JSON.stringify({
				msg: JSON.stringify({ wrapped: JSON.stringify({ psk: SECRET }) }),
			}),
			JSON.stringify({
				msg: JSON.stringify({ wrapped: JSON.stringify({ psk: "[M]" }) }),
			}),
		],
		[`note token=${SECRET} next`, "note token=[M] next"],
		[
			`srt://h:1?api_key=${SECRET}&latency=120`,
			"srt://h:1?api_key=[M]&latency=120",
		],
	])("masks %s", (input, expected) => {
		expect(mask(input)).toBe(expected);
	});

	test("a value cut off by the end of the text, even after a backslash, is masked to the end", () => {
		for (const text of [
			`{"ssh_pass":"${SECRET}`,
			`{"ssh_pass":"${SECRET}\\`,
			`"{\\"ssh_pass\\":\\"${SECRET}\\`,
		])
			expect(mask(text)).not.toContain(SECRET);
	});

	test("only exactly a marker counts as masked", () => {
		expect(mask("note token=[REDACTED] next")).toBe(
			"note token=[REDACTED] next",
		);
		expect(mask('{"token":"[REDACTED:token]"}')).toBe(
			'{"token":"[REDACTED:token]"}',
		);
		// A marker with anything after it may be the start of a credential.
		expect(mask("note token=[REDACTED], next")).toBe("note token=[M] next");
		expect(mask("note token=[REDACTED]x9 next")).toBe("note token=[M] next");
	});

	test("a single-quoted URI argument keeps its closing quote", () => {
		expect(mask(`caller 'srt://h:1?mode=c&api_key=${SECRET}'`)).toBe(
			"caller 'srt://h:1?mode=c&api_key=[M]'",
		);
		// A quote inside the value is still part of it.
		expect(mask(`caller 'srt://h:1?api_key=ab'cd' x`)).toBe(
			"caller 'srt://h:1?api_key=[M]' x",
		);
	});

	test("ordinary keys, words and text are left alone", () => {
		for (const text of [
			'{"video_passthrough":"auto","stableKey":"usb-1.2","deviceKey":"d-1"}',
			"level=info bypass=1 keyframe_interval=2 note: fine",
			"srt://h:1?mode=caller&latency=120",
			"plain text without pairs",
		])
			expect(mask(text)).toBe(text);
	});

	test("a fragment that starts inside an escaped string is read at its own level", () => {
		const once = JSON.stringify({
			preview: JSON.stringify({ a: 1, ssh_pass: SECRET, b: "x" }),
		});
		const twice = JSON.stringify({ msg: once });
		for (const fragment of [
			once.slice(once.indexOf('\\"ssh_pass')),
			twice.slice(twice.indexOf("ssh_pass") - 4),
			once.slice(once.indexOf('\\"ssh_pass'), once.indexOf(SECRET) + 6),
		])
			expect(mask(fragment)).not.toContain(SECRET.slice(0, 6));
		// An escaped quote inside an ordinary value is no fragment.
		const plain = `{"ok":"a\\"b","max_br":5000}`;
		expect(mask(plain)).toBe(plain);
	});

	test("a fragment five escaping levels deep is still read", () => {
		let fragment = `"ssh_pass":"${SECRET}"}`;
		for (let level = 0; level < 5; level++)
			fragment = JSON.stringify(fragment).slice(1, -1);
		expect(mask(fragment)).not.toContain(SECRET.slice(0, 6));
	});

	test("an escaped quote without an escaped key is no fragment", () => {
		const text = String.raw`path=C:\qpsk=ready label=\"OK\" done`;
		expect(mask(text)).toBe(text);
	});

	test("a fragment with escaped whitespace before its colon is read", () => {
		const fragment = JSON.stringify(`"ssh_pass"\n:"${SECRET}"}`).slice(1, -1);
		expect(mask(fragment)).not.toContain(SECRET.slice(0, 6));
	});

	test("an unrelated escaped field makes no prose out of a fragment", () => {
		const text = String.raw`path=C:\qpsk=ready label=\"OK\" cfg={\"mode\":\"OK\"}`;
		expect(mask(text)).toBe(text);
	});

	test("long backslash runs are read in linear time", () => {
		for (const run of [48_000, 47_999]) {
			const text = `${"\\".repeat(run)}"`;
			const started = performance.now();
			mask(text);
			expect(performance.now() - started).toBeLessThan(500);
		}
	});

	test("an & that starts no assignment stays in the value", () => {
		expect(mask("retry token=fixture&#45;tail-31 done")).toBe(
			"retry token=[M] done",
		);
		expect(mask("srt://h?api_key=a1&mode=c")).toBe(
			"srt://h?api_key=[M]&mode=c",
		);
	});

	test("a key right after a serialized line break is read without the escape", () => {
		expect(mask(String.raw`note\npsk=fixture-psk-2 next`)).not.toContain(
			"fixture-psk-2",
		);
	});

	test("a dotted key is read by its last segment", () => {
		expect(mask(`cfg.streamid=${SECRET} next`)).toBe("cfg.streamid=[M] next");
		expect(mask(`{"wifi.psk":"${SECRET}"}`)).toBe('{"wifi.psk":"[M]"}');
	});

	test("a percent-encoded parameter name after & stays its own parameter", () => {
		expect(mask("srt://f?token=fixture-v&display%20mode=caller")).toBe(
			"srt://f?token=[M]&display%20mode=caller",
		);
	});

	test("a value in escaped quotes runs to the escaped closing quote", () => {
		expect(mask(String.raw`cfg ssh_pass=\"fixture one two\" end`)).toBe(
			String.raw`cfg ssh_pass=\"[M]\" end`,
		);
	});

	test("an escaped quote inside an escaped-quoted value doesn't end it", () => {
		const out = mask(String.raw`cfg ssh_pass=\"head\\\"fixture-tail\" end`);
		expect(out).not.toContain("fixture-tail");
		expect(out).toEndWith(" end");
	});

	test("an escaped-quoted URI value runs on to the next parameter", () => {
		expect(
			mask(String.raw`srt://f?token=\"head\"fixture-tail&mode=caller`),
		).toBe("srt://f?token=[M]&mode=caller");
	});

	test("a percent-encoded parameter name is read decoded", () => {
		expect(mask("srt://f?token=fixture-v&%70sk=fixture-tail x")).toBe(
			"srt://f?token=[M]&%70sk=[M] x",
		);
	});

	test("after a fragment's outer string closes, the line is read aligned", () => {
		const text = JSON.stringify({
			diagnostic: 'ssh_pass="fixture-head\\',
			ssh_pass: SECRET,
		}).slice('{"diagnostic":"'.length);
		expect(mask(text)).not.toContain(SECRET.slice(0, 6));
	});

	test("an HTML-escaped &amp; separates URI parameters", () => {
		expect(
			mask(
				String.raw`srt://f?token=\"fixture-head\"&amp;psk=\"one ${SECRET}\"`,
			),
		).not.toContain(SECRET.slice(0, 6));
	});

	test("a name after a literal percent is still read", () => {
		expect(mask(`progress=100%username=${SECRET} done`)).toBe(
			"progress=100%username=[M] done",
		);
	});

	test("an escaped-quoted value that doesn't close at its level is masked to the delimiter", () => {
		for (const text of [
			String.raw`srt://f?token=\"head"${SECRET}&mode=caller`,
			String.raw`cfg ssh_pass=\"head"${SECRET}\" end`,
			String.raw`srt://f?token=\"head\\"${SECRET}&mode=caller`,
			String.raw`cfg ssh_pass=\"head" ${SECRET}\" end`,
			String.raw`srt://f?token=\"head" ${SECRET}&mode=caller`,
			String.raw`cfg ssh_pass=\"head\\" ${SECRET}\" end`,
		]) {
			const out = mask(text);
			expect(out).not.toContain(SECRET.slice(0, 6));
		}
		expect(
			mask(String.raw`srt://f?token=\"head"${SECRET}&mode=caller`),
		).toEndWith("&mode=caller");
	});

	test("JSON-only rules leave key= assignments to the caller", () => {
		const jsonOnly = { ...RULES, assignments: false };
		expect(
			maskSecretValues(`{"token":"${SECRET}"} psk=${SECRET}`, jsonOnly),
		).toBe(`{"token":"[M]"} psk=${SECRET}`);
	});

	test("spans are in source order and don't overlap", () => {
		const text = `{"a":1,"token":"${SECRET}","b":{"psk":"${SECRET}"}} pin=1 x`;
		const spans = secretValueSpans(text, RULES);
		expect(spans).toHaveLength(3);
		for (let i = 1; i < spans.length; i++)
			expect(spans[i]?.start).toBeGreaterThanOrEqual(spans[i - 1]?.end ?? 0);
	});
});
