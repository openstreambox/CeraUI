import type { LogEntry, LogLevel } from "@ceraui/rpc/schemas";
import { z } from "zod";
import { configLogView } from "../../helpers/config-log-view.ts";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import {
	REDACTED,
	redactJsonKeyValueText,
	redactSensitiveKeys,
	redactTextSecrets,
} from "../../helpers/logger.ts";
import { credentialWordMarker } from "../../helpers/secret-key-words.ts";
import { isSensitiveProcedure } from "../../rpc/rpc-logging.ts";
import { sourceOfUnit } from "./catalog.ts";
import { maskCredentialMembers } from "./credential-members.ts";

export type RawJournalRecord = LogEntry & {
	readonly messageId: string | null;
	readonly unitField: string | null;
	readonly pid: number | null;
	readonly eventId?: string;
};

const objectSchema = z.record(z.string(), z.unknown());
const eventMetaSchema = z.object({ event_id: z.string().min(1) });
const MESSAGE_BYTES = 16 * 1024;
// Sharing projections read pre-cut text without adding it to the RPC entry.
const preCut = new WeakMap<
	RawJournalRecord,
	{ readonly unit: string | undefined; readonly message: string | undefined }
>();
const LEGACY_LEVELS: Readonly<Record<string, LogLevel>> = {
	error: "error",
	warn: "warning",
	info: "info",
	debug: "debug",
};
const stringField = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

const RPC_TRACE_RE = /^RPC ([A-Za-z0-9.]{1,200}) (?:ok|err)$/;

/** A `config loaded` record that already carries key names only. */
function isKeyNameList(meta: object): boolean {
	const keys = Object.keys(meta);
	if (keys.length !== 1 || keys[0] !== "keys") return false;
	const list: unknown = (meta as { keys: unknown }).keys;
	return Array.isArray(list) && list.every((key) => typeof key === "string");
}

/**
 * Write-time rules an older build didn't have, applied to its records on
 * replay: a `config loaded` record keeps only the allowlisted config fields
 * (a record of key names only is already safe),
 * and an RPC trace of a procedure whose arguments are never logged loses them.
 */
function replayedMeta(msg: string, meta: object): object {
	if (Array.isArray(meta)) return meta;
	if (msg === "config loaded")
		return isKeyNameList(meta) ? meta : configLogView(meta as RuntimeConfig);
	const rpc = RPC_TRACE_RE.exec(msg);
	if (rpc?.[1] && "args" in meta && isSensitiveProcedure(rpc[1].split(".")))
		return { ...meta, args: REDACTED };
	return meta;
}

/**
 * A replayed value masked with the generic marker gets its credential label
 * where the key has one (`ssh_pass` gives `[REDACTED:ssh]`), so the replayed
 * line still says which credential it held.
 */
function labelReplayed(value: unknown, parentKey?: string): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value))
		return value.map((item) => labelReplayed(item, parentKey));
	const out: Record<string, unknown> = {};
	for (const [key, inner] of Object.entries(value))
		out[key] =
			inner === REDACTED
				? (credentialWordMarker(key, parentKey) ?? REDACTED)
				: labelReplayed(inner, key);
	return out;
}

/**
 * sudo writes the whole command line it runs into the journal. A Wi-Fi password
 * typed as `nmcli … password X` has no key a rule could find, so only the
 * program is kept.
 */
function hideSudoArguments(text: string): string {
	return text
		.replace(/( ; ENV=).*?(?= ; COMMAND=)/s, `$1${REDACTED}`)
		.replace(/( ; COMMAND=\S+)\s.*$/s, `$1 ${REDACTED}`)
		.replace(/^(\s*\S+ : \(command continued\) ).*$/s, `$1${REDACTED}`);
}

export function parseRecord(input: unknown): RawJournalRecord | null {
	const parsed = objectSchema.safeParse(input);
	if (!parsed.success) return null;
	const obj = parsed.data;
	const cursor = stringField(obj.__CURSOR);
	const rawTime = obj.__REALTIME_TIMESTAMP;
	const micros =
		typeof rawTime === "number" ||
		(typeof rawTime === "string" && /^\d+$/.test(rawTime))
			? Number(rawTime)
			: NaN;
	const bootId = stringField(obj._BOOT_ID);
	if (
		!cursor ||
		!Number.isSafeInteger(micros) ||
		micros < 0 ||
		!bootId ||
		!/^[0-9a-f]{32}$/.test(bootId)
	)
		return null;
	// Cursors own ordering; flooring journal microseconds cannot reorder entries.
	const ts = Math.floor(micros / 1000);
	const priority =
		typeof obj.PRIORITY === "string" || typeof obj.PRIORITY === "number"
			? String(obj.PRIORITY)
			: "";
	let level: LogLevel = /^[0-3]$/.test(priority)
		? "error"
		: priority === "4"
			? "warning"
			: priority === "7"
				? "debug"
				: "info";
	const systemUnit = stringField(obj._SYSTEMD_UNIT);
	const identifier = stringField(obj.SYSLOG_IDENTIFIER);
	const unit =
		(systemUnit?.endsWith(".service")
			? stringField(systemUnit.slice(0, -".service".length))
			: null) ??
		identifier ??
		"system";
	let message: string | undefined;
	if (typeof obj.MESSAGE === "string") message = obj.MESSAGE;
	else if (Array.isArray(obj.MESSAGE)) {
		if (obj.MESSAGE.every((v) => Number.isInteger(v) && v >= 0 && v <= 255))
			message = new TextDecoder().decode(Uint8Array.from(obj.MESSAGE));
		else message = obj.MESSAGE.find((v): v is string => typeof v === "string");
	}
	let truncated = message === undefined;
	let text = message ?? "";
	let processSource: "srtla_send" | undefined;
	let eventId: string | undefined;
	if (text.startsWith('{"ts":')) {
		try {
			const structured = objectSchema.safeParse(JSON.parse(text));
			if (structured.success && typeof structured.data.msg === "string") {
				const data = structured.data;
				if (data.processSource === "srtla_send")
					processSource = data.processSource;
				if (data.module === "events" && data.msg === "event") {
					const meta = eventMetaSchema.safeParse(data.meta);
					if (meta.success) eventId = meta.data.event_id;
				}
				text = `${typeof data.module === "string" && data.module ? `[${data.module}] ` : ""}${data.msg}${
					data.meta !== null && typeof data.meta === "object"
						? ` ${JSON.stringify(labelReplayed(redactSensitiveKeys(replayedMeta(String(data.msg), data.meta))))}`
						: ""
				}`;
				if (
					typeof data.level === "string" &&
					Object.hasOwn(LEGACY_LEVELS, data.level)
				)
					level = LEGACY_LEVELS[data.level] ?? level;
			}
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	if (identifier === "sudo") text = hideSudoArguments(text);
	// Records written before a key joined the logger's rules stay in the
	// persistent journal for its whole retention. The key rules run again on
	// every record read, so the viewer, export and bundle don't replay a
	// credential an older build logged: structurally on a parsed record's
	// metadata above, and as text on everything (a split or unparseable
	// record, a message that embedded JSON, another unit's line).
	text = redactJsonKeyValueText(text);
	const clipped = clipJournalMessage(text);
	truncated ||= clipped !== text;
	const messageId = stringField(obj.MESSAGE_ID);
	const rawPid = obj._PID;
	const pid =
		typeof rawPid === "string" && /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
	const record: RawJournalRecord = {
		cursor,
		ts,
		bootId,
		level,
		unit,
		source:
			obj._TRANSPORT === "kernel"
				? "kernel"
				: sourceOfUnit(
						systemUnit ?? identifier ?? "",
						systemUnit ? processSource : undefined,
					),
		message: clipped,
		truncated,
		marker:
			messageId === "a596d6fe7bfa4994828e72309e95d61e" ? "suppressed" : null,
		messageId,
		unitField: stringField(obj.UNIT),
		pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
		...(eventId === undefined ? {} : { eventId }),
	};
	const rawUnit = systemUnit === `${unit}.service` ? systemUnit : undefined;
	if (rawUnit || clipped !== text)
		preCut.set(record, {
			unit: rawUnit,
			message: clipped === text ? undefined : text,
		});
	return record;
}

export function clipJournalMessage(text: string): string {
	const bytes = new TextEncoder().encode(text);
	return bytes.byteLength <= MESSAGE_BYTES
		? text
		: new TextDecoder().decode(bytes.subarray(0, MESSAGE_BYTES), {
				stream: true,
			});
}

export function journalTextBeforeCut(record: RawJournalRecord) {
	return preCut.get(record);
}

export function toLogEntry(record: RawJournalRecord): LogEntry {
	const {
		messageId: _messageId,
		unitField: _unitField,
		pid: _pid,
		eventId: _eventId,
		...entry
	} = record;
	return entry;
}

/**
 * The entry the log viewer shows (query, around, follow). The export and the
 * bundle project records with their own redactors and typed markers; the viewer
 * has no later stage, so the logger's text rules (`redactTextSecrets`: held
 * values, the full key rule with URI and prose assignments, the SRT field
 * patterns) run here, once per record.
 */
export function toViewerEntry(record: RawJournalRecord): LogEntry {
	const entry = toLogEntry(record);
	// On the text before the cut, so a clipped JSON object still parses and
	// a credential under a parent key (`{"ssh":{"hash":…}}`) is still found.
	const original = journalTextBeforeCut(record)?.message ?? entry.message;
	const message = clipJournalMessage(
		redactTextSecrets(maskCredentialMembers(original)),
	);
	return message === entry.message ? entry : { ...entry, message };
}
