/**
 * Update tools can write access-bearing addresses to the journal. An image
 * channel's whole path is private. A package source has one private path part,
 * with the same part in apt's list filenames. Position matching behind the
 * held host also protects old paths after a setting changes. The host stays.
 *
 * Token-shaped parts are also matched on their own, including percent and
 * JSON escapes, without removing ordinary path words from unrelated text.
 */
export interface HeldAddress {
	/** Host name as configured, without a port. */
	readonly host: string;
	/** The first path part when it reads as a token; "" cuts by position only. */
	readonly part: string;
	/** Further token-shaped parts that can appear on their own. */
	readonly additionalParts?: readonly string[];
	/** Cut the whole URL path behind this host. */
	readonly wholePath?: boolean;
	/** A configured URL whose literal spelling differs from its parsed form. */
	readonly verbatim?: string;
	/**
	 * The shortest first path part cut by its position; any length when unset.
	 * An escape counts as the one character it stands for.
	 */
	readonly placeMin?: number;
}

interface AddressPartSpan {
	readonly start: number;
	readonly end: number;
	/** Index of the address in the list the matcher was built from. */
	readonly address: number;
}

type AddressPartMatcher = (text: string) => AddressPartSpan[];

/** The shortest first path part that is matched by value. */
export const ADDRESS_PART_MIN = 16;
const TOKEN_RE = new RegExp(`^[A-Za-z0-9._~-]{${ADDRESS_PART_MIN},}$`);
/** Characters of a part spelled out one by one; a longer part ends in {@link TAIL}. */
const SPELLED_MAX = 256;

const escapeRe = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
const hexPair = (code: number) =>
	code
		.toString(16)
		.padStart(2, "0")
		.replace(/[a-f]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

/**
 * The backslashes of a JSON escape, entered only at the start of their run: a
 * long run of them in a hostile line is then read once, not once from each of
 * its backslashes.
 */
const BACKSLASHES = String.raw`(?<!\\)\\+`;

/** One character as itself, percent-escaped at any depth, or as a JSON escape. */
function spelled(char: string): string {
	const pair = hexPair(char.charCodeAt(0));
	return `(?:${escapeRe(char)}|%(?:25)*${pair}|${BACKSLASHES}u00${pair})`;
}

const TAIL = `(?:[A-Za-z0-9._~-]|%(?:25)*[0-9A-Fa-f]{2}|${BACKSLASHES}u00[0-9A-Fa-f]{2})*`;
const SLASH = String.raw`(?:\\*\/|%(?:25)*2[Ff])`;
const COLON = "(?::|%(?:25)*3[Aa])";
/** Not inside a longer host name; a percent escape may stand right before. */
const HOST_START = "(?:(?<![A-Za-z0-9.-])|(?<=%(?:25)*[0-9A-Fa-f]{2}))";
const MARKER = String.raw`\[REDACTED(?::[A-Za-z0-9_]+)?\]`;
/**
 * One character of a part. A JSON `\u` escape counts as one, but not the one
 * of a vertical tab: that is white space, which ends a part, and a cut text
 * must have nothing left to cut once it is written as JSON.
 */
const URL_UNIT = `(?:${BACKSLASHES}u(?!000[Bb])[0-9A-Fa-f]{4}|${String.raw`%(?!(?:25)*2[Ff])|[^\s/\\?#"'\x60<>%]`})`;
/** apt names its list files `host_part_…`: `/` is written `_`, `_` is escaped. */
const LIST_UNIT = String.raw`[^\s_/\\"'\x60]`;
/**
 * A part that is a marker and nothing more is left alone, so a cut text stays
 * as it is. A part with a marker in it and more around it is cut whole: the
 * rest can be what an earlier cut by value left of a longer part. A marker
 * counts as one piece of a part, whatever characters it is written with.
 */
const placed = (unit: string) =>
	`(?!${MARKER}(?!${MARKER}|${unit}))(?:${MARKER}|${unit})+`;
const MARKER_INSIDE = new RegExp(MARKER, "i");
const ESCAPE = new RegExp(
	`%(?:25)*[0-9A-Fa-f]{2}|${BACKSLASHES}u[0-9A-Fa-f]{4}`,
	"g",
);
/** Whether a part found by its position is too short to be cut there. */
function shorterThan(found: string, min: number): boolean {
	// Around a marker stands the rest of a part that was cut by value.
	if (min === 0 || MARKER_INSIDE.test(found)) return false;
	return found.replace(ESCAPE, "x").length < min;
}

/**
 * The address a URL holds, or undefined when it has no path: then nothing in
 * it is private.
 */
export function heldAddress(url: string): HeldAddress | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	const parts = parsed.pathname.split("/").filter(Boolean);
	if (parts.length === 0 || parsed.hostname === "") return undefined;
	const [part = "", ...rest] = parts.map((raw) => {
		try {
			const decoded = decodeURIComponent(raw);
			return TOKEN_RE.test(decoded) ? decoded : "";
		} catch {
			return "";
		}
	});
	const additionalParts = rest.filter(Boolean);
	const verbatim = url.trim();
	return {
		host: parsed.hostname.toLowerCase(),
		part,
		wholePath: true,
		...(verbatim === parsed.href ? {} : { verbatim }),
		...(additionalParts.length > 0 ? { additionalParts } : {}),
	};
}

/** A matcher for `addresses`; an earlier address wins a span two of them match. */
export function addressPartMatcher(
	addresses: readonly HeldAddress[],
): AddressPartMatcher {
	const rules: Array<{ pattern: RegExp; address: number; min: number }> = [];
	const parts = new Set<string>();
	const hosts = new Set<string>();
	const wholePathHosts = new Set<string>();
	const verbatimForms = new Set<string>();
	for (const [
		address,
		{
			host,
			part,
			additionalParts = [],
			wholePath,
			verbatim,
			placeMin: min = 0,
		},
	] of addresses.entries()) {
		if (verbatim) {
			// A raw address can contain punctuation that terminates the usual
			// URL-in-text rule. Match the configured spelling before interpreting it.
			for (const form of [verbatim, JSON.stringify(verbatim).slice(1, -1)]) {
				if (verbatimForms.has(form)) continue;
				verbatimForms.add(form);
				rules.push({
					pattern: new RegExp(`(${escapeRe(form)})`, "g"),
					address,
					min: 0,
				});
			}
		}
		for (const token of [part, ...additionalParts]) {
			if (!TOKEN_RE.test(token) || parts.has(token)) continue;
			parts.add(token);
			const head = [...token.slice(0, SPELLED_MAX)].map(spelled).join("");
			rules.push({
				pattern: new RegExp(
					`(${head}${token.length > SPELLED_MAX ? TAIL : ""})`,
					"g",
				),
				address,
				min: 0,
			});
		}
		const name = host.toLowerCase();
		if (name === "") continue;
		const behind = `${HOST_START}${escapeRe(name)}(?:${COLON}\\d{1,5})?`;
		if (wholePath && !wholePathHosts.has(name)) {
			wholePathHosts.add(name);
			// A literal apostrophe is valid within a URL path. Keep a
			// closing quote when it has no path character after it.
			const pathUnit = `(?:${SLASH}|${URL_UNIT}|'(?=${SLASH}|${URL_UNIT}|'))`;
			rules.push({
				pattern: new RegExp(`${behind}${SLASH}(${placed(pathUnit)})`, "gi"),
				address,
				min: 0,
			});
		}
		if (hosts.has(name)) continue;
		hosts.add(name);
		if (!wholePath)
			rules.push({
				pattern: new RegExp(
					`${behind}(?:${SLASH})+(${placed(URL_UNIT)})`,
					"gi",
				),
				address,
				min,
			});
		rules.push({
			pattern: new RegExp(`${behind}_(${placed(LIST_UNIT)})`, "gi"),
			address,
			min,
		});
	}
	return (text) => {
		const spans: AddressPartSpan[] = [];
		for (const { pattern, address, min } of rules)
			for (const match of text.matchAll(pattern)) {
				// The part is always the last thing a rule matches.
				const found = match[1] ?? "";
				if (shorterThan(found, min)) continue;
				const end = match.index + match[0].length;
				spans.push({ start: end - found.length, end, address });
			}
		return spans;
	};
}

/** `text` with every span of `matcher` replaced; overlapping spans become one. */
export function cutAddressParts(
	text: string,
	matcher: AddressPartMatcher,
	marker: (address: number) => string,
): { readonly text: string; readonly redactions: number } {
	const spans = matcher(text).sort(
		(a, b) => a.start - b.start || b.end - a.end,
	);
	let out = "";
	let position = 0;
	let redactions = 0;
	let open: { start: number; end: number; address: number } | undefined;
	const flush = () => {
		if (!open) return;
		out += text.slice(position, open.start) + marker(open.address);
		position = open.end;
		redactions++;
		open = undefined;
	};
	for (const span of spans) {
		if (open && span.start < open.end) {
			open.end = Math.max(open.end, span.end);
			open.address = Math.min(open.address, span.address);
			continue;
		}
		flush();
		open = { ...span };
	}
	flush();
	return { text: out + text.slice(position), redactions };
}

let retainedAddresses: () => readonly HeldAddress[] = () => [];
let retained: { readonly key: string; readonly match: AddressPartMatcher } = {
	key: "",
	match: () => [],
};

/** Where the addresses held now come from; returns the previous source. */
export function setAddressPartRedactionSource(
	source: typeof retainedAddresses,
): typeof retainedAddresses {
	const previous = retainedAddresses;
	retainedAddresses = source;
	return previous;
}

/** The matcher for the addresses held now; the last one when the source fails. */
function retainedMatcher(): AddressPartMatcher {
	try {
		const addresses = retainedAddresses();
		const key = JSON.stringify(addresses);
		if (key !== retained.key)
			retained = { key, match: addressPartMatcher(addresses) };
	} catch {
		// The logger calls this: it must not throw and has nowhere to report to.
	}
	return retained.match;
}

/** Where the held addresses' parts stand in `text`. */
export function retainedAddressPartSpans(
	text: string,
): Array<{ readonly start: number; readonly end: number }> {
	return retainedMatcher()(text);
}

/** `text` without the held addresses' parts. */
export function redactRetainedAddressParts(
	text: string,
	marker = "[REDACTED]",
): string {
	return cutAddressParts(text, retainedMatcher(), () => marker).text;
}
