import { expect, test } from "bun:test";
import { logRedact, REDACTED } from "../helpers/logger.ts";
import { buildRedactor } from "../modules/device-logs/redaction.ts";
import { SUPPORT_LOG_TEMPLATES } from "../modules/system/support-log-messages.generated.ts";

/*
  Keep the current "data session" log templates readable on all versions. The
  logger and support bundle also recognize the four older diagnostic phrases
  while continuing to mask ambiguous uses of "bearer" before a word.
*/

const DATA_SESSION_LINES = [
	"modem data session carries no traffic; reconnecting",
	"modem data session reconnect finished",
	"data session check did not complete",
	"automatic data session IP family reconciliation deferred",
];

test.each(DATA_SESSION_LINES)("%s survives both redactors", (line) => {
	const templates = new Set(SUPPORT_LOG_TEMPLATES.map((t) => t.join("")));
	expect(templates.has(line)).toBe(true);
	expect(logRedact({ msg: line })).toEqual({ msg: line });
	expect(buildRedactor([]).text(line)).toEqual({ text: line, redactions: 0 });
});

test('no backend log text puts a word after "bearer"', () => {
	const offenders = SUPPORT_LOG_TEMPLATES.map((t) => t.join("")).filter(
		(text) => /\bbearer\s+[A-Za-z0-9\-._~+/]/i.test(text),
	);
	expect(offenders).toEqual([]);
});

test.each([
	"modem bearer carries no traffic; reconnecting",
	"modem bearer reconnect finished",
	"dead-bearer check did not complete",
	"automatic bearer family reconciliation deferred",
])("the known modem diagnostic survives both redactors: %s", (line) => {
	expect(logRedact({ message: line })).toEqual({ message: line });
	expect(buildRedactor([]).text(line, undefined, { keys: true })).toEqual({
		text: line,
		redactions: 0,
	});
});

test("a held credential still gets masked inside a modem diagnostic", () => {
	const line = "modem bearer carries no traffic; reconnecting";
	const redactor = buildRedactor([{ kind: "fixture", value: "carries" }]);
	expect(redactor.text(line, undefined, { keys: true })).toEqual({
		text: "modem bearer [REDACTED:fixture] no traffic; reconnecting",
		redactions: 1,
	});
});

test("the Authorization query parameter still masks a URL-encoded Bearer value", () => {
	const line = "https://example.test/?authorization=Bearer%20x&mode=cellular";
	const text = "https://example.test/?authorization=[REDACTED]&mode=cellular";
	expect(logRedact(line)).toBe(text);
	expect(buildRedactor([]).text(line, undefined, { keys: true })).toEqual({
		text,
		redactions: 1,
	});
});

test.each([
	"Bearer abc123XYZ.token",
	"Bearer private",
	"Bearer x",
	"bearer ab",
	"bearer alphaword",
	"BEARER alphaword",
	"header snapshot: bearer alphaword",
	'{"bearer":"BEARER alphaword"}',
	"bearer abc.def_ghi",
	"bearer abcdefghijklmnopqrstuvwxyz",
	"request failed with Bearer QWxhZGRpbjpvcGVuIHNlc2FtZQ== attached",
	"Authorization: bearer alphaword",
	"Authorization: bearer carries",
	'{"header":"Bearer x"}',
	"https://example.test/?header=bEaReR x&mode=cellular",
	"header='Bearer x'",
	"bEaReR\r\n\tx",
	"modem bearer carries",
	"modem bearer carries no traffic; reconnecting with extra text",
	"modem bearer carries no traffic; reconnecting\nBearer x",
])("a bearer credential is redacted however short or cased: %s", (line) => {
	expect(logRedact({ note: line })).toEqual({ note: REDACTED });
});

test.each([
	["Authorization: bEaReR x", "Authorization: [REDACTED:token]"],
	['{"header":"Bearer ab"}', '{"header":"[REDACTED:token]"}'],
	[
		"https://example.test/?header=bEaReR x&mode=cellular",
		"https://example.test/?header=[REDACTED:token]&mode=cellular",
	],
	["header='Bearer x'", "header='[REDACTED:token]'"],
	["header: bEaReR\r\n\tx", "header: [REDACTED:token]"],
	["modem bearer carries", "modem [REDACTED:token]"],
	[
		"modem bearer carries no traffic; reconnecting\nBearer x",
		"modem [REDACTED:token] no traffic; reconnecting\n[REDACTED:token]",
	],
])("the journal scrubber masks credentials in %s", (line, text) => {
	expect(buildRedactor([]).text(line, undefined, { keys: true }).text).toBe(
		text,
	);
});
