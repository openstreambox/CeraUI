import { isIPv6 } from "node:net";
import type { LogBundleFailureReason } from "@ceraui/rpc/schemas";
import {
	addressPartMatcher,
	cutAddressParts,
	type HeldAddress,
} from "../../helpers/address-part-redaction.ts";
import {
	BEARER_RE,
	modemBearerDiagnosticSpan,
} from "../../helpers/bearer-redaction.ts";
import { isSensitiveKey, REDACTED } from "../../helpers/logger.ts";
import { credentialWordMarker } from "../../helpers/secret-key-words.ts";
import {
	type SecretTextRules,
	secretValueSpans,
} from "../../helpers/secret-text-lexer.ts";
import { credentialSpans } from "./credential-members.ts";

export class BundleReadError extends Error {
	readonly code: "READ_FAILED" | "BUSY";
	/** The closed stage that refused; never a cause, an input or a secret's position. */
	constructor(readonly reason: LogBundleFailureReason | "busy" = "internal") {
		const code = reason === "busy" ? "BUSY" : "READ_FAILED";
		super(code);
		this.code = code;
	}
}

const percentCase = (value: string) =>
	value.replace(/%[0-9a-f]{2}/gi, (part) => part.toLowerCase());
const BEARER_GLOBAL_RE = new RegExp(BEARER_RE, "gi");

function isLocalIPv4(a: number, b: number): boolean {
	return (
		a === 10 ||
		a === 127 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}

// SRT passphrase fields by name, as srt-secret-redaction.ts masks them, so a value
// that is no longer held (changed, cleared or never loaded) stays out too.
const NAMED_PASSPHRASES: readonly RegExp[] = [
	/(?<=passphrase=)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s&"']+)/gi,
	/(?<=passphrase"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
	/(?<=passphrase\\"\s*:\s*\\")(?:\\\\\\\\|\\\\\\"|\\\\[^"\\]|[^"\\])+(?=\\")/gi,
];

function namedPassphrase(match: string): string {
	// Already masked upstream of the journal, possibly with trailing punctuation.
	if (match === '""' || /^"?\[REDACTED(?::[a-z0-9_]+)?\]/.test(match))
		return match;
	return match.startsWith('"')
		? '"[REDACTED:srt_passphrase]"'
		: "[REDACTED:srt_passphrase]";
}

/** Held values shorter than this are not matched: too many false hits. */
export const MIN_REDACTED_LENGTH = 4;

type TextSpan = readonly [start: number, end: number];

interface Redactor {
	/**
	 * Kinds (sorted, unique) of held values that are NOT matched because they
	 * are shorter than {@link MIN_REDACTED_LENGTH}. Callers must not treat
	 * output as redacted while this is non-empty.
	 */
	readonly unredacted: readonly string[];
	structured(value: string | number | boolean | null): void;
	/** Held secrets and SRT passphrase fields, without identifier and address patterns. */
	known(value: string): { readonly text: string; readonly redactions: number };
	/**
	 * Values of secret keys in a journal message (JSON fields, URI and prose
	 * `key=` assignments, at any depth), found on the original text, so a value
	 * an older build logged stays out even when it is no longer held. A value
	 * that is exactly one held secret, or a key's value widened over a held
	 * secret that crosses it, gets that secret's typed marker; SRT passphrase
	 * fields get theirs. Credential members are masked too, by their parent
	 * keys as well (`{"ssh":{"hash":…}}`). The export applies this before `known`; the bundle
	 * passes `{ keys: true }` to `text` instead, which merges these spans with
	 * its other matches on the same original text.
	 */
	keys(value: string): { readonly text: string; readonly redactions: number };
	text(
		value: string,
		exempt?: { readonly boot: TextSpan; readonly numeric?: TextSpan },
		options?: { readonly keys?: boolean },
	): { readonly text: string; readonly redactions: number };
}

const PASSPHRASE_MARKER = "[REDACTED:srt_passphrase]";

/**
 * Secret keys in journal message text; SRT passphrase fields keep their typed
 * marker and credential word keys their labelled one (`[REDACTED:ssh]`).
 */
const MESSAGE_KEY_RULES: SecretTextRules = {
	isSecretKey: isSensitiveKey,
	marker: (key) =>
		/passphrase/i.test(key)
			? PASSPHRASE_MARKER
			: (credentialWordMarker(key) ?? REDACTED),
};

/**
 * A held value. With `host` it is the access part of an address: matched in
 * every spelling, and whatever stands in its place behind that host is cut too
 * (`address-part-redaction.ts`). An empty value with a host cuts by place only,
 * and `placeMin` is the shortest part cut by its place.
 */
export interface HeldSecret {
	readonly kind: string;
	readonly value: string;
	readonly host?: string;
	readonly placeMin?: number;
	readonly additionalParts?: readonly string[];
	readonly wholePath?: boolean;
	readonly verbatim?: string;
}

export function buildRedactor(
	secrets: readonly HeldSecret[],
	bootIds?: ReadonlySet<string>,
): Redactor {
	const literals = new Map<string, string>();
	const unredacted = new Set<string>();
	const addresses: Array<HeldAddress & { readonly marker: string }> = [];
	let secretBytes = 0;
	for (const { kind, value, host, ...pathPolicy } of secrets) {
		if (!/^[a-z][a-z0-9_]{0,31}$/.test(kind)) throw new BundleReadError();
		if (host !== undefined)
			addresses.push({
				host,
				part: value,
				marker: `[REDACTED:${kind}]`,
				...pathPolicy,
			});
		if (value.length < MIN_REDACTED_LENGTH) {
			if (value.length > 0) unredacted.add(kind);
			continue;
		}
		secretBytes += Buffer.byteLength(value);
		if (secretBytes > 64 * 1024) throw new BundleReadError("budget");
		const bytes = Buffer.from(value);
		const base64 = bytes.toString("base64");
		let uri: string;
		try {
			uri = encodeURIComponent(value);
		} catch {
			throw new BundleReadError();
		}
		for (const form of [
			value,
			JSON.stringify(value).slice(1, -1),
			uri,
			base64,
			base64.replace(/\+/g, "-").replace(/\//g, "_"),
			bytes.toString("base64url"),
		]) {
			const key = percentCase(form);
			if (!literals.has(key)) literals.set(key, `[REDACTED:${kind}]`);
		}
	}
	const alternatives = [...literals.keys()]
		.sort((a, b) => b.length - a.length)
		.map((value) =>
			value
				.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				.replace(/%[0-9a-f]{2}/g, (part) =>
					part.replace(
						/[a-f]/g,
						(letter) => `[${letter}${letter.toUpperCase()}]`,
					),
				),
		);
	const exact = alternatives.length
		? new RegExp(alternatives.join("|"), "g")
		: null;
	/**
	 * A labelled marker whose label holds a held value (a password that reads
	 * `remote_key`) would make the finished line fail the held-value check;
	 * that span gets the generic marker.
	 */
	const markerFor = (marker: string) => {
		if (exact === null || marker === REDACTED) return marker;
		exact.lastIndex = 0;
		const holds = exact.test(marker);
		exact.lastIndex = 0;
		return holds ? REDACTED : marker;
	};
	const bootForms = [...(bootIds ?? [])]
		.filter((id) => /^[0-9a-f]{32}$/i.test(id))
		.flatMap((id) => [
			id,
			id.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"),
		]);
	const addressParts = addressPartMatcher(addresses);
	const addressMarker = (address: number) =>
		addresses[address]?.marker ?? REDACTED;
	/** Access parts of held addresses on `value`, by value and by place. */
	const addressSpans = (value: string) =>
		addresses.length === 0
			? []
			: addressParts(value).map(({ start, end, address }) => ({
					start,
					end,
					marker: addressMarker(address),
				}));
	// A lookahead visits each start so overlapping IDs reach the span merger.
	/** Held matches on `value`, with their typed markers. */
	const heldSpans = (value: string) => [
		...(exact === null
			? []
			: [...value.matchAll(exact)].map((match) => ({
					start: match.index,
					end: match.index + match[0].length,
					marker: literals.get(percentCase(match[0])) ?? REDACTED,
				}))),
		...addressSpans(value),
	];
	/**
	 * Secret-key value spans on the original `value`, each widened over any held
	 * value that crosses its edge; the marker is the held secret's typed one when
	 * the value (or the widened range) is exactly one held value.
	 */
	const keySpans = (value: string) => {
		const held = heldSpans(value);
		const spans = secretValueSpans(value, MESSAGE_KEY_RULES).map((span) => {
			let { start, end } = span;
			const source = value.slice(start, end);
			const quote = /^(?:\\*"|')/.exec(source)?.[0] ?? "";
			const inner = {
				start: start + quote.length,
				end: quote && source.endsWith(quote) ? end - quote.length : end,
			};
			const same = (range: { start: number; end: number }) =>
				held.find(
					(match) => match.start === range.start && match.end === range.end,
				);
			const whole = same(inner);
			let marker = whole
				? span.marker.replace(/\[REDACTED(?::[a-z0-9_]+)?\]/, whole.marker)
				: span.marker;
			let widened = false;
			for (const match of held)
				if (match.start < end && match.end > start) {
					if (match.start < start || match.end > end) widened = true;
					start = Math.min(start, match.start);
					end = Math.max(end, match.end);
				}
			if (widened) marker = same({ start, end })?.marker ?? REDACTED;
			return { start, end, marker };
		});
		// Widened spans can now overlap: one span each, the marker kept only
		// when both agree.
		const merged: Array<{ start: number; end: number; marker: string }> = [];
		for (const span of spans.sort((a, b) => a.start - b.start)) {
			const previous = merged.at(-1);
			if (previous && span.start < previous.end) {
				if (span.end > previous.end) {
					previous.end = span.end;
					if (span.marker !== previous.marker) previous.marker = REDACTED;
				}
			} else merged.push({ ...span });
		}
		return merged;
	};
	const exactBoot = bootForms.length
		? new RegExp(`(?=(${bootForms.join("|")}))`, "gi")
		: null;
	return {
		unredacted: [...unredacted].sort(),
		structured(value: string | number | boolean | null) {
			if (value === null) return;
			const text = String(value);
			if (addressSpans(text).length !== 0)
				throw new BundleReadError("collision");
			if (exact === null) return;
			exact.lastIndex = 0;
			if (exact.test(text)) throw new BundleReadError("collision");
		},
		keys(value: string) {
			let text = "";
			let position = 0;
			let redactions = 0;
			// Credential members too, parent keys included; where they overlap
			// a key's value the earlier span's marker is kept.
			const spans = [...keySpans(value), ...credentialSpans(value)].sort(
				(a, b) => a.start - b.start || b.end - a.end,
			);
			for (const span of spans) {
				if (span.end <= position) continue;
				const start = Math.max(span.start, position);
				text += value.slice(position, start) + markerFor(span.marker);
				position = span.end;
				redactions++;
			}
			return { text: text + value.slice(position), redactions };
		},
		known(value: string) {
			// Access parts first, on the original text: a part cut by its plain
			// form alone could leave an escaped rest of itself behind.
			const cut =
				addresses.length === 0
					? { text: value, redactions: 0 }
					: cutAddressParts(value, addressParts, addressMarker);
			let redactions = cut.redactions;
			let text =
				exact === null
					? cut.text
					: cut.text.replace(exact, (match) => {
							redactions++;
							return literals.get(percentCase(match)) ?? "[REDACTED]";
						});
			for (const pattern of NAMED_PASSPHRASES)
				text = text.replace(pattern, (match) => {
					const next = namedPassphrase(match);
					if (next !== match) redactions++;
					return next;
				});
			return { text, redactions };
		},
		text(value: string, exempt, options) {
			const spans: Array<{
				start: number;
				end: number;
				marker: string;
				known: boolean;
				named?: boolean;
			}> = [];
			if (exact !== null) {
				for (const match of value.matchAll(exact))
					spans.push({
						start: match.index,
						end: match.index + match[0].length,
						marker: literals.get(percentCase(match[0])) ?? "",
						known: true,
					});
			}
			for (const span of addressSpans(value))
				spans.push({ ...span, known: true });
			const addresses: Array<{
				readonly start: number;
				readonly end: number;
				readonly masked: boolean;
				readonly local: boolean;
			}> = [];
			for (const match of value.matchAll(
				/(?<![\w.])(?<![\da-f:]:)[\da-f]{0,4}:[\da-f:.]+(?:%[\w.~-]+)?(?![\w:%]|\.[\w:.])/gi,
			)) {
				const address = match[0].replace(/\.+$/, "");
				const host = address.split("%", 1)[0] ?? "";
				if (!isIPv6(host)) continue;
				const start = match.index;
				const end = start + address.length;
				let masked = /^[23][\da-f]{3}:/i.test(host);
				if (!masked && /(?:ffff|ff9b):/i.test(host)) {
					const canonical = new URL(`http://[${host}]`).hostname;
					const mapped = /^\[::ffff:([\da-f]+):[\da-f]+\]$/.exec(canonical);
					const translated = /^\[64:ff9b::(?:([\da-f]+):)?[\da-f]*\]$/.exec(
						canonical,
					);
					if (mapped || translated) {
						// A single translated hextet is the low 16 bits.
						const high = Number.parseInt(
							mapped?.[1] ?? translated?.[1] ?? "0",
							16,
						);
						masked = !isLocalIPv4(high >>> 8, high & 255);
					}
				}
				const local = /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/i.test(host);
				addresses.push({ start, end, masked, local });
				if (masked) {
					const bracketed = value[start - 1] === "[" && value[end] === "]";
					spans.push({
						start: bracketed ? start - 1 : start,
						end: bracketed ? end + 1 : end,
						marker: "[IP]",
						known: false,
					});
				}
			}
			const mask = (
				pattern: RegExp,
				replacement: (
					match: string,
					address?: (typeof addresses)[number],
				) => string,
				addressContext = false,
				ignore?: TextSpan,
				spanGroup = 0,
			) => {
				let addressIndex = 0;
				for (const match of value.matchAll(pattern)) {
					const text = match[spanGroup];
					if (!text) continue;
					const end = match.index + text.length;
					if (ignore && ignore[0] <= match.index && end <= ignore[1]) continue;
					let containing: (typeof addresses)[number] | undefined;
					if (addressContext) {
						let address = addresses[addressIndex];
						while (address && address.end <= match.index)
							address = addresses[++addressIndex];
						if (address && address.start <= match.index && end <= address.end)
							containing = address;
					}
					const next = replacement(text, containing);
					if (next !== text)
						spans.push({
							start: match.index,
							end,
							marker: next,
							known: false,
						});
				}
			};
			if (exactBoot) mask(exactBoot, () => "[BOOT_ID]", false, exempt?.boot, 1);
			const numericSpan = exempt?.numeric ?? exempt?.boot;
			mask(/(?<!\d)89\d{17,18}(?!\d)/g, () => "[ICCID]", false, numericSpan);
			mask(/(?<!\d)\d{15}(?!\d)/g, () => "[ID]", false, numericSpan);
			mask(
				/\b[0-9a-f]{2}([:-])[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\1[0-9a-f]{2}\b/gi,
				(match, address) => {
					if (address) return match;
					const separator = match.charAt(2);
					return `${match.slice(0, 8)}${separator}**${separator}**${separator}**`;
				},
				true,
			);
			mask(
				/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g,
				(match, address) => {
					if (address?.masked || address?.local) return match;
					const a = Number.parseInt(match, 10);
					const b = Number.parseInt(match.slice(match.indexOf(".") + 1), 10);
					if (
						match
							.split(".")
							.map(Number)
							.some((octet) => octet > 255) ||
						isLocalIPv4(a, b)
					)
						return match;
					return "[IP]";
				},
				true,
			);
			mask(
				/(?<![\d.])[+-]?\d{1,3}\.\d{4,}\s*,\s*[+-]?\d{1,3}\.\d{4,}(?![\d.])/g,
				(match) => {
					const latitude = Number.parseFloat(match);
					const longitude = Number.parseFloat(
						match.slice(match.indexOf(",") + 1),
					);
					return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
						? "[GPS]"
						: match;
				},
			);
			// Same value shapes as the logger, global here to count every occurrence.
			mask(
				BEARER_GLOBAL_RE,
				() => "[REDACTED:token]",
				false,
				options?.keys ? modemBearerDiagnosticSpan(value, true) : undefined,
			);
			mask(
				/v[0-9]+\.(?:public|local)\.[A-Za-z0-9\-_]+/g,
				() => "[REDACTED:token]",
			);
			mask(
				/eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g,
				() => "[REDACTED:token]",
			);
			for (const pattern of NAMED_PASSPHRASES) mask(pattern, namedPassphrase);
			// Secret keys, found on the same original text as every match above.
			if (options?.keys)
				for (const span of keySpans(value))
					spans.push({ ...span, known: false, named: true });
			// Credential members too, with or without key spans: the stricter mask wins.
			for (const member of credentialSpans(value))
				spans.push({ ...member, known: false });
			spans.sort((a, b) => a.start - b.start || b.end - a.end);
			const merged: typeof spans = [];
			for (const span of spans) {
				const previous = merged.at(-1);
				if (previous && span.start < previous.end) {
					// A key's value span already chose its marker for what it holds.
					if (previous.named && span.end <= previous.end) continue;
					if (
						span.named &&
						span.start <= previous.start &&
						span.end >= previous.end
					) {
						merged[merged.length - 1] = { ...span };
						continue;
					}
					previous.end = Math.max(previous.end, span.end);
					if (previous.named || span.named) {
						// A key's value and another match that only partly overlap:
						// one span, with their marker if they agree on one.
						if (span.marker !== previous.marker) previous.marker = REDACTED;
						previous.named = false;
					} else if (span.known && !previous.known) {
						previous.marker = span.marker;
						previous.known = true;
					}
				} else merged.push({ ...span });
			}
			let position = 0;
			const parts = merged.map((span) => {
				const part = value.slice(position, span.start) + markerFor(span.marker);
				position = span.end;
				return part;
			});
			const masked = parts.join("") + value.slice(position);
			// A marker can make what stands behind a held host long enough to be
			// cut there. It is cut now, so the finished text has nothing left to
			// cut and the check on it does not refuse a line with no secret in it.
			const again =
				merged.length === 0 || addressSpans(masked).length === 0
					? { text: masked, redactions: 0 }
					: cutAddressParts(masked, addressParts, addressMarker);
			return {
				text: again.text,
				redactions: merged.length + again.redactions,
			};
		},
	};
}
