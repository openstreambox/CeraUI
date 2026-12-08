import type { LogEntry } from "@ceraui/rpc/schemas";
import { credentialStoresState } from "../../helpers/credential-store-state.ts";
import { collectHeldSecrets, SHORT_VALUE_EXPORT_KINDS } from "./bundle-data.ts";
import { exportEntry, type KnownMatch } from "./export-format.ts";
import {
	clipJournalMessage,
	journalTextBeforeCut,
	type RawJournalRecord,
	toLogEntry,
} from "./parse.ts";
import { buildRedactor, MIN_REDACTED_LENGTH } from "./redaction.ts";

const entities: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00a0",
};

function unwrapped(text: string): string {
	return text
		.replace(/[\r\n\p{Default_Ignorable_Code_Point}]/gu, "")
		.normalize("NFC");
}

function decoded(text: string, formSpaces: boolean): string {
	return text.replace(
		/(?:%[0-7][\da-f])+|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}|\+|&(?:#(?:x[\da-f]+|\d+)|amp|lt|gt|quot|apos|nbsp);/gi,
		(token) => {
			if (token === "+") return formSpaces ? " " : token;
			if (token.startsWith("%")) {
				try {
					return decodeURIComponent(token);
				} catch (error) {
					if (!(error instanceof URIError)) throw error;
					// An invalid scalar cannot invalidate adjacent valid escapes.
					return token;
				}
			}
			const entity = token.slice(1, -1).toLowerCase();
			if (!entity.startsWith("#")) return entities[entity] ?? token;
			const point = entity.startsWith("#x")
				? Number.parseInt(entity.slice(2), 16)
				: Number(entity.slice(1));
			return point <= 0x10ffff ? String.fromCodePoint(point) : token;
		},
	);
}

type ExportRefusal =
	| "CREDENTIALS_LOADING"
	| "CREDENTIAL_TOO_SHORT"
	| "READ_FAILED";
type CredentialPolicy =
	| {
			readonly ok: false;
			readonly error: ExportRefusal;
			readonly footer?: string;
	  }
	| {
			readonly ok: true;
			readonly known: KnownMatch;
			readonly unredacted: readonly string[];
			readonly changed: () => boolean;
			/** A text was withheld and no marker could be shown in its place. */
			readonly unmarked: () => boolean;
			readonly project: (record: RawJournalRecord) => LogEntry;
			readonly format: (entry: LogEntry) => string;
	  };

/** What `known` returns when it withholds a whole message. */
const WHOLE_MESSAGE: ReadonlySet<string> = new Set(["", "[REDACTED]"]);

export function exportCredentialPolicy(): CredentialPolicy {
	const stores = credentialStoresState();
	if (stores === "pending") return { ok: false, error: "CREDENTIALS_LOADING" };
	if (stores === "failed") return { ok: false, error: "READ_FAILED" };
	try {
		const secrets = collectHeldSecrets();
		const snapshot = JSON.stringify(secrets);
		const exact = buildRedactor(secrets);
		const canonical = buildRedactor(
			secrets
				.filter(({ value }) => value.length >= MIN_REDACTED_LENGTH)
				.map(({ kind, value }) => ({ kind, value: unwrapped(value) })),
		);
		const blocking = [
			...new Set([
				...exact.unredacted.filter(
					(kind) => !SHORT_VALUE_EXPORT_KINDS.has(kind),
				),
				...canonical.unredacted,
			]),
		].sort();
		if (blocking.length) {
			const error = "CREDENTIAL_TOO_SHORT";
			const named = `${error} (${blocking.join(", ")})`;
			return {
				ok: false,
				error,
				footer:
					exact.known(`# incomplete: ${named}\n`).redactions === 0
						? named
						: error,
			};
		}
		const matches = (text: string) =>
			exact.known(text).redactions > 0 ||
			canonical.known(unwrapped(text)).redactions > 0 ||
			canonical.known(unwrapped(decoded(text, false))).redactions > 0 ||
			(text.includes("+") &&
				canonical.known(unwrapped(decoded(text, true))).redactions > 0);
		// A held value that reads like the marker leaves nothing to show.
		const marker = matches("[REDACTED]") ? "" : "[REDACTED]";
		let unmarked = false;
		const cut = (text: string, entry: boolean) => {
			const result = exact.known(text);
			if (!matches(result.text)) return result;
			if (entry && marker === "") unmarked = true;
			return { text: marker, redactions: result.redactions + 1 };
		};
		// Header values have a placeholder of their own; only a text taken out
		// of an entry counts as unmarked.
		const headerValue: KnownMatch = (text) => cut(text, false);
		const known: KnownMatch = (text) => cut(text, true);
		return {
			ok: true,
			known: headerValue,
			unredacted: exact.unredacted,
			unmarked: () => unmarked,
			changed() {
				try {
					return (
						credentialStoresState() !== "ready" ||
						JSON.stringify(collectHeldSecrets()) !== snapshot
					);
				} catch {
					return true;
				}
			},
			project(record) {
				const entry = toLogEntry(record);
				const raw = journalTextBeforeCut(record);
				// Secret keys are found on the original text, before held values
				// are replaced, so a replaced value can't hide the key beside it.
				// When the held-value rules alone already withhold the whole
				// message (a held value in an encoded form), that stays: masking a
				// key first could cut the encoded value and hide it from them.
				const original = raw?.message ?? entry.message;
				const message = WHOLE_MESSAGE.has(known(original).text)
					? original
					: exact.keys(original).text;
				const cleanUnit = known(entry.unit);
				const cleanMessage = known(message);
				const joined = known(entry.unit + message);
				// A credential reconstructed across the field boundary has no safe component.
				if (
					entry.marker !== "suppressed" &&
					joined.text !== cleanUnit.text + cleanMessage.text
				) {
					if (marker === "") unmarked = true;
					return { ...entry, unit: "", message: marker };
				}
				const unit = raw?.unit === undefined ? null : known(raw.unit);
				return {
					...entry,
					unit: unit?.redactions
						? unit.text.replace(/\.service$/, "")
						: cleanUnit.text,
					message: clipJournalMessage(cleanMessage.text),
				};
			},
			format(entry) {
				const rendered = known(exportEntry(entry)).text;
				// A whole-entry fallback still needs a record delimiter.
				return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
			},
		};
	} catch {
		return { ok: false, error: "READ_FAILED" };
	}
}
