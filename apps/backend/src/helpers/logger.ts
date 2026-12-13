// allow: SIZE_OK: Single process-wide transport/ring owner; splitting it is outside this change.
import { Writable } from "node:stream";
import winston from "winston";
import { isDevelopment } from "../mocks/mock-config.ts";
import { retainedAddressPartSpans } from "./address-part-redaction.ts";
import { BEARER_RE, modemBearerDiagnosticSpan } from "./bearer-redaction.ts";
import { credentialWordMarker, isSecretWordKey } from "./secret-key-words.ts";
import {
	maskSecretValues,
	type SecretTextRules,
	secretValueSpans,
} from "./secret-text-lexer.ts";
import {
	redactNamedSrtPassphrases,
	retainedSrtPassphraseSpans,
} from "./srt-secret-redaction.ts";
import {
	isStreamIdKey,
	labelledStreamIdLineSpans,
	retainedStreamIdSpans,
} from "./stream-id-secret.ts";

/**
 * Bounded on-disk log retention for non-production runs.
 *
 * Rotation caps total disk use so an SBC's eMMC/SD never fills from logs:
 *   LOG_MAX_SIZE_BYTES per file × LOG_MAX_FILES = LOG_MAX_TOTAL_BYTES ceiling.
 * `tailable: true` keeps the active file at `debug.log` and ages older segments
 * to `debug1.log`…`debug{N}.log`, dropping the oldest past the count. These are
 * named constants — never inline the literals (mirrors heartbeat.ts convention).
 */
export const LOG_MAX_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per file
export const LOG_MAX_FILES = 5; // keep at most 5 segments
export const LOG_MAX_TOTAL_BYTES = LOG_MAX_SIZE_BYTES * LOG_MAX_FILES; // 50 MB ceiling
export const LOG_FILENAME = "debug.log";

/** Marker substituted for any value scrubbed by {@link redact}. */
export const REDACTED = "[REDACTED]";

/**
 * Keys whose VALUE is always a secret regardless of content. Matched
 * case-insensitively as a substring (e.g. `simPin`, `auth_token`, `bcrp_key`,
 * `passwordHash` all match). Centralised here so every transport and all 296
 * call sites are covered by one rule.
 */
const SENSITIVE_KEY_RE =
	/pin|password|passphrase|token|secret|paseto|bcrp|auth|activation.?code|confirmation.?code|matching.?id/i;

/**
 * Value-shaped secrets that can appear under an innocent-looking key (or inside
 * a free-text message): PASETO tokens (`v4.public.*` / `v4.local.*`) and
 * bearer/JWT-like credentials. A JWT is anchored on its mandatory `eyJ` header
 * prefix so ordinary dotted strings (hostnames, versions) are NOT over-redacted.
 */
const PASETO_RE = /v[0-9]+\.(?:public|local)\.[A-Za-z0-9\-_]+/;
const JWT_RE = /eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/;
/** Tailscale (and headscale) auth keys, whatever key or message they ride in. */
const TAILSCALE_KEY_RE = /\b(?:tskey|hskey)-[A-Za-z0-9_-]{8,}/;

/**
 * SMS content is its own redaction class, separate from {@link SENSITIVE_KEY_RE}
 * because that regex is a SUBSTRING match and the honest key names here ("text",
 * "from", "sender") are far too common to redact by substring — `smsCount` and a
 * `from` range bound would both vanish. These are matched WHOLE, after case- and
 * separator-folding, so only a key that genuinely names message content or an
 * originator is scrubbed.
 *
 * A message body routinely carries one-time codes (the bench SIM's inbox holds a
 * literal "Tu pin es: …") and a sender number identifies the subscriber, so both
 * are treated exactly like a PIN: never rendered to any transport.
 */
const SMS_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
	"smstext",
	"smsbody",
	"smsfrom",
	"smssender",
	"smsnumber",
	"messagetext",
	"messagebody",
	"msisdn",
	"sender",
	"sms.content.text",
	"sms.content.number",
]);

/** Whole-key SMS-content test, case- and separator-insensitive. */
export function isSmsSensitiveKey(key: string): boolean {
	return SMS_SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""));
}

/**
 * USSD carrier text is its own class, for the reason SMS content is: a reply
 * carries balances and voucher codes, and a command carries the code the
 * operator dialled.
 *
 * Whole-key like {@link SMS_SENSITIVE_KEYS} and for the same reason — the
 * SUBSTRING regex would scrub every unrelated `response`, `command` and `reply`
 * in the process, including this module's OWN non-secret state fields
 * (`ussdSessionState`, `outcome`, `refusal`).
 */
const USSD_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
	"ussd",
	"ussdcommand",
	"ussdreply",
	"ussdresponse",
	"ussdtext",
	"networknotification",
	"networkrequest",
	"modem.3gpp.ussd.networknotification",
	"modem.3gpp.ussd.networkrequest",
]);

/** Whole-key USSD-content test, case- and separator-insensitive. */
export function isUssdSensitiveKey(key: string): boolean {
	return USSD_SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""));
}

/**
 * GNSS coordinates are their own class, for the reason SMS content is: a fix
 * says where the operator physically IS, and the GPS module's whole contract is
 * that a fix lives in memory for a live display and is never persisted, uploaded
 * — or logged.
 *
 * Whole-key like {@link SMS_SENSITIVE_KEYS} and for the same reason: `lat` and
 * `lon` are far too short to hand to the SUBSTRING regex above, which would
 * then scrub every unrelated `latency`, `translation` and `longPress` on the
 * device.
 *
 * Coarse cell location (`3gpp-lac-ci`, the cell-info module's own gated output)
 * is deliberately NOT here — it is a separate, already-shipping surface, and
 * blanking it would be a silent regression rather than a privacy win.
 */
const GPS_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
	"latitude",
	"longitude",
	"altitude",
	"lat",
	"lon",
	"lng",
	"nmea",
	"nmeasentences",
	"coordinates",
	"gpsraw",
	"gpsnmea",
	"modemlocationgpsrawlatitude",
	"modemlocationgpsrawlongitude",
	"modemlocationgpsrawaltitude",
	"modemlocationgpsnmea",
]);

/** Whole-key GNSS-coordinate test, case- and separator-insensitive. */
export function isGpsSensitiveKey(key: string): boolean {
	return GPS_SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_.-]/g, ""));
}

/**
 * The SIM's OWN number (MSISDN) — its own class, for the reason SMS content is.
 *
 * It CANNOT join {@link SENSITIVE_KEY_RE}: that regex is a SUBSTRING match, so
 * `number` there would blank a slot index, a band count, a `phoneNumberLength`
 * bound and every unrelated `numbers` on the device. These are matched WHOLE
 * after case-, separator- AND dot-folding, so mmcli's
 * `modem.generic.own-numbers` and MM's `Modem.OwnNumbers` are both caught by one
 * rule. `msisdn` stays in {@link SMS_SENSITIVE_KEYS}, its historical home, and
 * is deliberately not duplicated here.
 *
 * The UI DISPLAYS this value behind an explicit reveal. That is a rendering
 * decision about a surface the subscriber already owns; it does not make the
 * number loggable, so it is scrubbed exactly like a PIN.
 */
const OWN_NUMBER_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
	"ownnumber",
	"ownnumbers",
	"phonenumber",
	"phonenumbers",
	"simnumber",
	"subscribernumber",
	"modemgenericownnumbers",
	"modemownnumbers",
]);

/** Whole-key own-number test, case-, separator- and dot-insensitive. */
export function isOwnNumberSensitiveKey(key: string): boolean {
	return OWN_NUMBER_SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_.-]/g, ""));
}

/**
 * A DEVICE LOGIN — the router-WebUI credential store's class, and the APN
 * credential that has always ridden beside it.
 *
 * The PASSWORD half was already covered by {@link SENSITIVE_KEY_RE}, and the
 * other half was not: `username` matches none of `pin|password|token|secret|
 * paseto|bcrp|auth`, so a credential logged as a pair leaked exactly half of
 * itself. The CONTAINER names are the same hole one level up — a
 * `{ credential: { username, password } }` object logged under its own key was
 * walked into rather than blanked.
 *
 * It CANNOT join {@link SENSITIVE_KEY_RE}: that regex is a SUBSTRING match, so
 * `user` there would eat `userAgent`, and `login` would eat every `loginAttempt`
 * counter on the device. These are matched WHOLE after case-, separator- AND
 * dot-folding, so `gsm.username` and `username` are caught by one rule while
 * `usernameRequired`, `hasUsername` and `credentialsSupported` survive intact.
 *
 * `username` is deliberately included even though an APN username is not itself
 * a secret: `shadow-redaction.ts` already blanks it as PII in the mutation-free
 * evidence collector, so treating it differently here would be the two halves of
 * one policy disagreeing.
 */
const CREDENTIAL_SENSITIVE_KEYS: ReadonlySet<string> = new Set<string>([
	"username",
	"usernames",
	"credential",
	"credentials",
	"modemcredential",
	"modemcredentials",
	"routercredential",
	"routercredentials",
	"admincredential",
	"admincredentials",
	"webuiusername",
	"webuipassword",
	"adminusername",
	"routerusername",
	"modemusername",
	"loginusername",
	"gsmusername",
	// Image channel URLs can embed access credentials in the path.
	"channelurl",
]);

/** Whole-key credential test, case-, separator- and dot-insensitive. */
export function isCredentialSensitiveKey(key: string): boolean {
	const normalized = key.toLowerCase().replace(/[_-]/g, "");
	// Rejected settings inputs can put the address in a flattened dotted key.
	return (
		normalized.endsWith(".channelurl") ||
		CREDENTIAL_SENSITIVE_KEYS.has(normalized.replaceAll(".", ""))
	);
}

export { isSecretWordKey };

/**
 * Credential words matched as WHOLE tokens of a key, after splitting on
 * separators (`_`, `-`, `.`, spaces) and camelCase boundaries.
 *
 * {@link SENSITIVE_KEY_RE} is a SUBSTRING match, so it can only hold words that
 * never occur inside innocent keys. `pass` and `key` are the opposite: as
 * substrings they would blank `passthrough`, `bypass` and every `keyframe`, so
 * they were left out, and with them `ssh_pass`, `ssh_pass_hash` and
 * `remote_key`, which the boot-time `config loaded` record then carried in
 * clear text into the journal. Matching tokens closes that without the
 * over-redaction: `ssh_pass` and `sshPass` split to `ssh` + `pass`, while
 * `video_passthrough` and `bypass` keep their single, different token.
 */
const SECRET_KEY_TOKENS: ReadonlySet<string> = new Set<string>([
	"pass",
	"passwd",
	"pwd",
	"psk",
	"passcode",
	"passkey",
	"apikey",
	"authkey",
	"privkey",
	"privatekey",
	"cookie",
	"sshpass",
	"puk",
]);

/**
 * A `key` token is a credential only when the token before it says which
 * kind: `remote_key`, `api_key`, `stream_key`, `pre_shared_key`. A bare `key`,
 * and identifiers such as `stableKey` or `sortKey`, stay readable.
 */
const SECRET_KEY_QUALIFIERS: ReadonlySet<string> = new Set<string>([
	"access",
	"api",
	"auth",
	"bcrp",
	"control",
	"encryption",
	"enrol",
	"enroll",
	"ingest",
	"pairing",
	"pre",
	"preshared",
	"private",
	"priv",
	"relay",
	"remote",
	"secret",
	"session",
	"shared",
	"signing",
	"ssh",
	"stream",
	"tailscale",
	"wifi",
	"wpa",
]);

function keyTokens(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

/** Whole-token credential test; see {@link SECRET_KEY_TOKENS}. */
export function isSecretTokenKey(key: string): boolean {
	const tokens = keyTokens(key);
	return tokens.some(
		(token, index) =>
			// `passThrough` / `pass-through` is a mode, not a credential.
			(SECRET_KEY_TOKENS.has(token) &&
				!(token === "pass" && tokens[index + 1] === "through")) ||
			((token === "key" || token === "keys") &&
				index > 0 &&
				SECRET_KEY_QUALIFIERS.has(tokens[index - 1] ?? "")),
	);
}

/**
 * Every key-side rule in one place, so the plain-object walk, the Error
 * projection and the top-level record format can't drift apart.
 */
export function isSensitiveKey(key: string, parentKey?: string): boolean {
	return isSettingSecretKey(key) || isSecretWordKey(key, parentKey);
}

/**
 * The key rules a value leaving the device as a setting is withheld by: the
 * local `config` frame and add-on state. The whole-word rule is left out
 * there, because it masks names such as `passThrough` that the token rules
 * read as a mode; logs, exports and the bundle apply both.
 */
export function isSettingSecretKey(key: string): boolean {
	return (
		isStreamIdKey(key) ||
		SENSITIVE_KEY_RE.test(key) ||
		isSecretTokenKey(key) ||
		isSmsSensitiveKey(key) ||
		isGpsSensitiveKey(key) ||
		isUssdSensitiveKey(key) ||
		isOwnNumberSensitiveKey(key) ||
		isCredentialSensitiveKey(key)
	);
}

/** Every secret key, SRT passphrases included: what the logger writes and the viewer shows. */
const TEXT_RULES: SecretTextRules = {
	isSecretKey: isSensitiveKey,
	marker: () => REDACTED,
};

/**
 * The key rules applied to JSON and assignments that are already TEXT: a
 * template message that interpolated `JSON.stringify(...)`, a `key=value`
 * phrase, or a journal record that journald split or that no longer parses.
 * Read with the shared lexer (`secret-text-lexer.ts`), so escapes, nested
 * strings, URI queries and cut-off values follow the same rules everywhere.
 */
export function redactKeyValueText(text: string): string {
	return maskSecretValues(text, TEXT_RULES);
}

/**
 * Every text rule, so nothing is left behind. Held values (SRT passphrases,
 * stream IDs, the access part of an update address), labelled stream-ID lines
 * and their continuations, and
 * secret-key values (the shared lexer) are all found on the original text and
 * replaced as one set of spans: a held value with a space in it isn't cut by a
 * key rule, a held value that happens to be a key's name can't hide that key,
 * and a line-ending opener is still seen when its continuation lines are
 * decided. The older SRT field patterns run after, on text whose values the
 * lexer already masked (they can end a value at an escaped quote inside it).
 * The logger writes with this and the log viewer reads with it.
 */
export function redactTextSecrets(text: string): string {
	const held = [
		...retainedSrtPassphraseSpans(text),
		...retainedStreamIdSpans(text),
		...labelledStreamIdLineSpans(text),
		...retainedAddressPartSpans(text),
	].map(({ start, end }) => ({ start, end, marker: REDACTED, key: false }));
	const keys = secretValueSpans(text, TEXT_RULES).map((span) => ({
		...span,
		key: true,
	}));
	const spans = [...held, ...keys].sort(
		(a, b) => a.start - b.start || b.end - a.end,
	);
	let out = "";
	let position = 0;
	let current: { start: number; end: number; marker: string } | undefined;
	const flush = () => {
		if (!current) return;
		out += text.slice(position, current.start) + current.marker;
		position = current.end;
		current = undefined;
	};
	for (const span of spans) {
		if (current && span.start < current.end) {
			// A key's value keeps its own marker (quotes and all) only while it
			// covers everything it overlaps.
			if (span.end > current.end) {
				current.end = span.end;
				current.marker = REDACTED;
			}
			continue;
		}
		flush();
		current = { start: span.start, end: span.end, marker: span.marker };
	}
	flush();
	out += text.slice(position);
	return redactNamedSrtPassphrases(out);
}

/**
 * JSON fields only, SRT passphrase fields left out: the export and the bundle
 * mask those, and `key=` assignments, themselves with typed markers, which a
 * generic marker written first would pre-empt. A credential word key keeps its
 * labelled marker (`ssh_pass` gives `[REDACTED:ssh]`), so the export and the
 * bundle, which read the text after this, still name what was taken out.
 */
const JSON_TEXT_RULES: SecretTextRules = {
	isSecretKey: (key) => isSensitiveKey(key) && !/passphrase/i.test(key),
	marker: (key) => credentialWordMarker(key) ?? REDACTED,
	assignments: false,
};

/**
 * {@link redactKeyValueText} for the journal read side, which runs on every
 * record before the export, the bundle and the viewer; see {@link JSON_TEXT_RULES}.
 */
export function redactJsonKeyValueText(text: string): string {
	return maskSecretValues(text, JSON_TEXT_RULES);
}

const KEY_WALK_MAX_DEPTH = 16;

/**
 * The key rules alone, for records read back from the journal: masks values
 * under sensitive keys (and sensitive pairs inside string leaves) without the
 * write-time value matchers, which rebuild their held-secret variants per
 * string and cost too much across a journal scan. Deeper than
 * {@link KEY_WALK_MAX_DEPTH} levels is masked whole.
 */
export function redactSensitiveKeys(
	value: unknown,
	depth = 0,
	parentKey?: string,
): unknown {
	if (typeof value === "string") return redactJsonKeyValueText(value);
	if (value === null || typeof value !== "object") return value;
	if (depth >= KEY_WALK_MAX_DEPTH) return REDACTED;
	if (Array.isArray(value))
		return value.map((item) => redactSensitiveKeys(item, depth + 1, parentKey));
	const out: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(value))
		out[key] = isSensitiveKey(key, parentKey)
			? REDACTED
			: redactSensitiveKeys(inner, depth + 1, key);
	return out;
}

/**
 * Backstop for the VALUE side: a raw `mmcli -K -s <path>` record pasted into a
 * free-text log line carries the body and the originator on its face. The
 * backend's SMS module is content-free by construction, so this should never
 * fire — it exists so that a future call site logging raw mmcli output cannot
 * quietly reintroduce the leak.
 */
const SMS_RECORD_RE = /sms\.content\.(?:text|number)\s*:/i;

/**
 * The VALUE-side twin of {@link SMS_RECORD_RE}: a raw `mmcli --location-get`
 * record, or a raw NMEA sentence, carries the position on its face. The GPS
 * module never logs either, so this should never fire — it exists so a future
 * call site that logs raw mmcli output cannot quietly reintroduce the leak.
 */
const LOCATION_RECORD_RE =
	/modem\.location\.gps\.(?:raw\.)?(?:latitude|longitude|altitude|nmea)\s*:/i;
const NMEA_SENTENCE_RE = /\$G[A-Z]{1,2}(?:GGA|RMC|GLL|GNS),/;

/**
 * The VALUE-side twin of {@link USSD_SENSITIVE_KEYS}: a raw
 * `mmcli --3gpp-ussd-status` record carries the carrier's reply — a balance, a
 * voucher code — on its face, whatever key it happens to be logged under. The
 * USSD module never logs one, so this should never fire; it exists so a future
 * call site that logs raw mmcli output cannot quietly reintroduce the leak.
 */
const USSD_RECORD_RE =
	/modem\.3gpp\.ussd\.(?:status|network-request|network-notification)\s*:/i;

/**
 * The VALUE-side twin of {@link OWN_NUMBER_SENSITIVE_KEYS}: a raw
 * `mmcli -K -m <id>` record carries the subscriber's number on its face,
 * whatever key it happens to be logged under. mmcli renders a repeated field as
 * `<key>.length` + `<key>.value[N]`, so both spellings are matched. The modem
 * module never logs raw `-K` output, so this should never fire — it exists so a
 * future call site that does cannot quietly reintroduce the leak.
 */
const OWN_NUMBER_RECORD_RE =
	/modem\.generic\.own-numbers(?:\.length|\.value\[\d+])?\s*:/i;

function looksSecret(value: string): boolean {
	return (
		/LPA:1\$/i.test(value) ||
		PASETO_RE.test(value) ||
		JWT_RE.test(value) ||
		(BEARER_RE.test(value) && !modemBearerDiagnosticSpan(value)) ||
		TAILSCALE_KEY_RE.test(value) ||
		SMS_RECORD_RE.test(value) ||
		LOCATION_RECORD_RE.test(value) ||
		NMEA_SENTENCE_RE.test(value) ||
		USSD_RECORD_RE.test(value) ||
		OWN_NUMBER_RECORD_RE.test(value)
	);
}

// Only literal `{}`-shaped objects are walked; Error and other class instances
// pass through unless their error text needs secret redaction.
function isRedactablePlainObject(
	value: unknown,
): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Deep-scrub a single value: drop secret-shaped strings, recurse into arrays
 * and plain objects (redacting sensitive KEYS along the way), and pass
 * everything else through untouched. Ordinary errors retain their identity; errors carrying a credential are
 * projected with scrubbed message, stack and enumerable fields.
 */
function redactValue(value: unknown, parentKey?: string): unknown {
	if (value instanceof Error) {
		const name = redactValue(value.name);
		const message = redactValue(value.message);
		const stack = value.stack ? redactValue(value.stack) : undefined;
		if (
			name === value.name &&
			message === value.message &&
			stack === value.stack &&
			!Object.keys(value).some((key) => isSensitiveKey(key, parentKey))
		)
			return value;
		return {
			...Object.fromEntries(
				Object.entries(value).map(([key, inner]) => [
					key,
					isSensitiveKey(key, parentKey) ? REDACTED : redactValue(inner, key),
				]),
			),
			name,
			message,
			stack,
		};
	}
	if (typeof value === "string") {
		return looksSecret(value) ? REDACTED : redactTextSecrets(value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactValue(item, parentKey));
	}
	if (isRedactablePlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = isSensitiveKey(key, parentKey)
				? REDACTED
				: redactValue(inner, key);
		}
		return out;
	}
	return value;
}

/** Public helper: returns a redacted clone for call sites building metadata. */
export function logRedact(value: unknown): unknown {
	return redactValue(value);
}

/**
 * Winston custom format that scrubs secrets from EVERY record before it reaches
 * any transport (console and file alike), so neither stdout nor `debug.log`
 * leaks a PIN, password, token, PASETO, bcrp key, or bearer/JWT credential.
 *
 * The info object is mutated IN PLACE (its `level`/`message`/`splat` Symbols
 * must survive) — only the enumerable string fields (the message and merged
 * metadata) are rewritten.
 */
export const redact = winston.format((info) => {
	for (const key of Object.keys(info)) {
		info[key] = isSensitiveKey(key) ? REDACTED : redactValue(info[key], key);
	}
	return info;
});

// Shared base in BOTH transport formats so a per-transport serializer can never
// bypass the redact() scrub.
const structuredBase = winston.format.combine(
	winston.format.timestamp(),
	redact(),
);

// Raw ANSI (not chalk/picocolors): zero runtime dep, nothing to break under
// `bun build --compile`. Emitted only when shouldColorizeConsole() is true, so
// CI/piped/production output stays clean 7-bit ASCII.
const ANSI = {
	reset: "\x1b[0m",
	red: "\x1b[31m",
	yellow: "\x1b[33m",
	green: "\x1b[32m",
	dim: "\x1b[2m",
} as const;

const LEVEL_ANSI: Record<string, string> = {
	error: ANSI.red,
	warn: ANSI.yellow,
	info: ANSI.green,
	debug: ANSI.dim,
};

const LEVEL_COLUMN_WIDTH = 5;

const RESERVED_INFO_KEYS = new Set(["level", "message", "timestamp"]);

export interface ConsoleLogInfo {
	level: string;
	message: unknown;
	timestamp?: string | number;
	[key: string]: unknown;
}

// Evaluated per-record (not at load) so the transport reflects the live env:
// non-TTY (CI, piped, redirected) and production never get an ANSI escape.
export function shouldColorizeConsole(): boolean {
	return isDevelopment() && Boolean(process.stdout.isTTY);
}

function formatClockTimestamp(raw: unknown): string {
	const candidate =
		typeof raw === "string" || typeof raw === "number"
			? new Date(raw)
			: new Date();
	const date = Number.isNaN(candidate.getTime()) ? new Date() : candidate;
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	const ss = String(date.getSeconds()).padStart(2, "0");
	const ms = String(date.getMilliseconds()).padStart(3, "0");
	return `${hh}:${mm}:${ss}.${ms}`;
}

// Errors serialize to `{}` under JSON.stringify by default — surface the fields.
function jsonReplacer(
	this: Record<string, unknown>,
	key: string,
	value: unknown,
): unknown {
	// Buffer.toJSON runs before the replacer; inspect the original holder value.
	const original = this[key];
	if (Buffer.isBuffer(original)) {
		const text = original.toString("utf8");
		const scrubbed = redactValue(text);
		return scrubbed === text ? value : scrubbed;
	}
	if (value instanceof Error) {
		// A system or exit code and a tool failure class are typed facts the
		// support download keeps; the message text is bounded there.
		const { code, failureClass } = value as {
			code?: unknown;
			failureClass?: unknown;
		};
		return {
			name: redactValue(value.name),
			message: redactValue(value.message),
			stack: value.stack ? redactValue(value.stack) : undefined,
			...(typeof code === "string" || typeof code === "number" ? { code } : {}),
			...(typeof failureClass === "string" ? { failureClass } : {}),
		};
	}
	return typeof value === "string" ? redactValue(value) : value;
}

function extractMetadata(info: ConsoleLogInfo): Record<string, unknown> {
	const meta: Record<string, unknown> = {};
	for (const key of Object.keys(info)) {
		if (!RESERVED_INFO_KEYS.has(key)) {
			meta[key] = info[key];
		}
	}
	return meta;
}

export function formatConsoleEntry(
	info: ConsoleLogInfo,
	useColor: boolean,
): string {
	const timestamp = formatClockTimestamp(info.timestamp);
	const levelLabel = info.level.padEnd(LEVEL_COLUMN_WIDTH);

	const renderedTimestamp = useColor
		? `${ANSI.dim}${timestamp}${ANSI.reset}`
		: timestamp;
	const renderedLevel = useColor
		? `${LEVEL_ANSI[info.level] ?? ""}${levelLabel}${ANSI.reset}`
		: levelLabel;

	const meta = extractMetadata(info);
	let renderedMeta = "";
	if (Object.keys(meta).length > 0) {
		const json = JSON.stringify(meta, jsonReplacer, 2);
		renderedMeta = `\n${json
			.split("\n")
			.map((line) => `  ${line}`)
			.join("\n")}`;
	}

	return `${renderedTimestamp} ${renderedLevel} ${String(info.message)}${renderedMeta}`;
}

/**
 * Fixed production log schema. One shape for the file transport AND the prod
 * console so journal/log shippers parse a single record format:
 *   { ts, level, msg, module?, processSource?, meta? }
 * `ts` is ISO-8601 UTC; `module` and the owned process role are top-level;
 * every remaining non-reserved field is folded under `meta`.
 */
export interface ProdLogRecord {
	ts: string;
	level: string;
	msg: string;
	module?: string;
	processSource?: "srtla_send";
	meta?: Record<string, unknown>;
}

export interface StructuredLogInfo {
	level: string;
	message: unknown;
	timestamp?: string | number;
	module?: unknown;
	[key: string]: unknown;
}

// Promoted fields must not also appear inside `meta`.
const STRUCTURED_RESERVED_KEYS = new Set([
	"level",
	"message",
	"timestamp",
	"module",
	"processSource",
]);

// winston's timestamp() default is already ISO-8601, but a caller-supplied
// `timestamp` (string/number) is normalised so `ts` is always a valid ISO
// string; an unparseable value is kept verbatim rather than dropped.
function toIsoTimestamp(raw: unknown): string {
	if (typeof raw === "string") {
		const parsed = new Date(raw);
		return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString();
	}
	if (typeof raw === "number") {
		const parsed = new Date(raw);
		if (!Number.isNaN(parsed.getTime())) {
			return parsed.toISOString();
		}
	}
	return new Date().toISOString();
}

/**
 * Serialise a redacted info record to a single line of the fixed production
 * schema. Pure (no ANSI, no color) and journal-friendly — used by both the file
 * transport and the production console. Redaction has already run upstream
 * (`structuredBase`), so this only maps fields; `jsonReplacer` surfaces Error
 * objects that JSON.stringify would otherwise flatten to `{}`.
 */
export function formatProdEntry(info: StructuredLogInfo): string {
	const record: ProdLogRecord = {
		ts: toIsoTimestamp(info.timestamp),
		level: info.level,
		msg: String(info.message),
	};

	if (info.module !== undefined && info.module !== null) {
		record.module = String(info.module);
	}
	if (info.processSource === "srtla_send")
		record.processSource = info.processSource;

	const meta: Record<string, unknown> = {};
	for (const key of Object.keys(info)) {
		if (!STRUCTURED_RESERVED_KEYS.has(key)) {
			meta[key] = info[key];
		}
	}
	if (Object.keys(meta).length > 0) {
		record.meta = meta;
	}

	return JSON.stringify(record, jsonReplacer);
}

/**
 * Per-transport level with a single optional override. When `LOG_LEVEL` is set
 * (non-empty) it wins for EVERY transport; otherwise each transport keeps its
 * default (dev console `info`, production console `debug`, other console
 * `warn`, non-production file `debug`).
 */
export function resolveLogLevel(defaultLevel: string): string {
	const override = process.env.LOG_LEVEL;
	if (typeof override === "string" && override.trim().length > 0) {
		return override.trim();
	}
	return defaultLevel;
}

/**
 * In-memory log ring buffer (observable-logs substrate).
 *
 * A real device surfaces the backend's journal via `journalctl -u
 * ceralive.service`; a dev/CI host has no systemd journal, so the same backend
 * log records are mirrored into this bounded ring. `modules/system/logs.ts`
 * serves the ring (under `shouldUseMocks()`) so the getLog/getSyslog → `log`
 * push → LogsDialog download path is exercisable end-to-end without hardware.
 * The capture is fed by a Winston `Stream` transport at `debug` level, after
 * `redact()` has already scrubbed secrets, so nothing sensitive is retained.
 */
export const LOG_RING_CAPACITY = 1000;

const logRing: string[] = [];
let logRingOffset = 0;
const logListeners = new Set<(line: string, seq: number) => void>();
let logListenerFailureReported = false;
let logListenerDispatchDepth = 0;
const LOG_MESSAGE = Symbol.for("message");
const REENTRANT_LOG = Symbol("listener-reentrant");

function reportLogListenerFailure(): void {
	if (logListenerFailureReported) return;
	logListenerFailureReported = true;
	try {
		console.error("Log ring subscriber failed; logging continues");
	} catch {
		// Diagnostic output is best effort and must never re-enter the logger.
	}
}

const logRingStream = new Writable({
	objectMode: true,
	write(
		info: StructuredLogInfo & {
			[LOG_MESSAGE]: string;
			[REENTRANT_LOG]?: boolean;
		},
		_encoding,
		callback,
	) {
		const line = info[LOG_MESSAGE];
		if (line.length > 0) {
			const seq = logRingOffset + logRing.length;
			logRing.push(line);
			if (logRing.length > LOG_RING_CAPACITY) {
				logRing.shift();
				logRingOffset++;
			}
			if (info[REENTRANT_LOG]) {
				callback();
				return;
			}
			for (const listener of [...logListeners]) {
				logListenerDispatchDepth++;
				try {
					Promise.resolve(listener(line, seq)).catch(reportLogListenerFailure);
				} catch {
					reportLogListenerFailure();
				} finally {
					logListenerDispatchDepth--;
				}
			}
		}
		callback();
	},
});

/** Most-recent backend log lines (oldest first), capped at {@link LOG_RING_CAPACITY}. */
export function getRecentLogLines(): string[] {
	return [...logRing];
}

/** Lines evicted or cleared; offset + ring index is a stable sequence. */
export function getLogRingOffset(): number {
	return logRingOffset;
}

/** Subscribe to redacted ring records; the returned function unsubscribes. */
export function onLogLine(
	listener: (line: string, seq: number) => void,
): () => void {
	logListeners.add(listener);
	return () => {
		logListeners.delete(listener);
	};
}

/** Empty the mock device log ring on Clear while keeping sequence offsets monotonic. */
export function clearRecentLogLines(): void {
	logRingOffset += logRing.length;
	logRing.length = 0;
}

const JOURNAL_PRIORITIES: Readonly<Record<string, number>> = {
	error: 3,
	warn: 4,
	info: 6,
};

export function buildLoggerTransports(env: {
	NODE_ENV?: string;
}): winston.transport[] {
	const production = env.NODE_ENV === "production";
	const transports: winston.transport[] = [
		new winston.transports.Stream({
			stream: logRingStream,
			level: resolveLogLevel("debug"),
			eol: "\n",
			format: winston.format.combine(
				structuredBase,
				winston.format.printf((info) =>
					formatProdEntry(info as StructuredLogInfo),
				),
			),
		}),
		new winston.transports.Console({
			level: resolveLogLevel(
				production ? "debug" : env.NODE_ENV === "development" ? "info" : "warn",
			),
			format: winston.format.combine(
				structuredBase,
				winston.format.printf((info) =>
					isDevelopment()
						? formatConsoleEntry(
								info as ConsoleLogInfo,
								shouldColorizeConsole(),
							)
						: `<${JOURNAL_PRIORITIES[info.level] ?? 7}>${formatProdEntry(info as StructuredLogInfo)}`,
				),
			),
		}),
	];
	if (production) return transports;
	transports.push(
		new winston.transports.File({
			filename: LOG_FILENAME,
			level: resolveLogLevel("debug"),
			maxsize: LOG_MAX_SIZE_BYTES,
			maxFiles: LOG_MAX_FILES,
			tailable: true,
			format: winston.format.combine(
				structuredBase,
				winston.format.printf((info) =>
					formatProdEntry(info as StructuredLogInfo),
				),
			),
		}),
	);
	return transports;
}

export const logger = winston.createLogger({
	format: structuredBase,
	defaultMeta: {},
	transports: buildLoggerTransports(process.env),
});

const writeLogRecord = logger.write;
logger.write = function (
	this: winston.Logger,
	chunk: object,
	encoding?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
): boolean {
	// Tag synchronous callback logs before Winston queues them; keep ring/console output without redispatch.
	const entry =
		logListenerDispatchDepth > 0 ? { ...chunk, [REENTRANT_LOG]: true } : chunk;
	return Reflect.apply(writeLogRecord, this, [entry, encoding, callback]);
};

/** Persisted detail affects the device console only; LOG_LEVEL still wins. */
export function setJournalDetail(detail: "debug" | "info"): void {
	if (process.env.NODE_ENV !== "production") return;
	for (const transport of logger.transports) {
		if (transport instanceof winston.transports.Console) {
			transport.level = resolveLogLevel(detail);
		}
	}
}
