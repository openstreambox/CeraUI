/*
 * A credential named by its parent key (`{"ssh":{"hash":…}}`) is masked in
 * the viewer and the export as it is in the bundle, with the same labelled
 * marker, also when the record is longer than the stored message. A
 * credential word key keeps its label when the record is read. Synthetic
 * values only.
 */
import { expect, test } from "bun:test";
import {
	journalTextBeforeCut,
	parseRecord,
	toViewerEntry,
} from "../modules/device-logs/parse.ts";
import { buildRedactor } from "../modules/device-logs/redaction.ts";
import { journalObject } from "./helpers/device-journal-record.ts";

const HASH = "fixture-parent-hash-41";

function read(message: string) {
	const record = parseRecord(
		journalObject({ _SYSTEMD_UNIT: "ceralive.service", MESSAGE: message }),
	);
	if (!record) throw new Error("invalid fixture");
	return record;
}

const nested = `[config] config loaded {"ssh":{"hash":"${HASH}"},"autostart":false}`;

test("the viewer masks a credential under its parent key", () => {
	const message = toViewerEntry(read(nested)).message;
	expect(message).not.toContain(HASH);
	expect(message).toBe(
		'[config] config loaded {"ssh":{"hash":"[REDACTED:ssh]"},"autostart":false}',
	);
});

test("the viewer masks it in a record longer than the stored message", () => {
	const long = `[config] config loaded {"ssh":{"hash":"${HASH}"},"note":"${"x".repeat(17_000)}"}`;
	const record = read(long);
	expect(record.truncated).toBe(true);
	const message = toViewerEntry(record).message;
	expect(message).not.toContain(HASH);
	expect(message).toStartWith(
		'[config] config loaded {"ssh":{"hash":"[REDACTED:ssh]"},"note":"xxx',
	);
});

test("the export masks a credential under its parent key", () => {
	const record = read(nested);
	const text = journalTextBeforeCut(record)?.message ?? record.message;
	const out = buildRedactor([]).keys(text).text;
	expect(out).not.toContain(HASH);
	expect(out).toBe(
		'[config] config loaded {"ssh":{"hash":"[REDACTED:ssh]"},"autostart":false}',
	);
});

test("a credential word key keeps its label when the record is read", () => {
	const record = read('[config] saved {"ssh_pass":"fixture-ssh-pass-42"}');
	const text = journalTextBeforeCut(record)?.message ?? record.message;
	expect(text).toBe('[config] saved {"ssh_pass":"[REDACTED:ssh]"}');
	expect(toViewerEntry(record).message).toBe(
		'[config] saved {"ssh_pass":"[REDACTED:ssh]"}',
	);
});
