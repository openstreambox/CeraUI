/**
 * Addresses whose first path part works as an access token: whoever has the
 * part can read what is behind it. An update channel address and a package
 * source can be such addresses. Programs this backend does not write (the
 * system updater, apt) put them into the journal in full, so every way a log
 * leaves the device cuts the part, in two ways:
 *
 *  - by value: the held part, wherever it stands and however it is spelled
 *    (each character as itself, as a percent escape at any depth and in either
 *    case, or as a JSON `\u00xx` escape);
 *  - by position: whatever stands as the first path part behind the held host,
 *    so a line written before the part was replaced is cut too. The host stays.
 *    An address can set a shortest length for this ({@link HeldAddress.placeMin})
 *    where shorter first parts are ordinary path words. The host's name counts
 *    wherever it stands, also inside the path of another address or of a file:
 *    a cache folder named after the host holds the same part.
 *
 * A part is matched by value only when it reads as a token
 * ({@link ADDRESS_PART_MIN} or more unreserved characters), so an ordinary
 * path word is never cut out of unrelated text.
 */
export interface HeldAddress {
	/** Host name as configured, without a port. */
	readonly host: string;
	/** The first path part when it reads as a token; "" cuts by position only. */
	readonly part: string;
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
	const raw = parsed.pathname.split("/")[1] ?? "";
	if (raw === "" || parsed.hostname === "") return undefined;
	let part = raw;
	try {
		part = decodeURIComponent(raw);
	} catch {
		// Not valid percent encoding: the part is matched by position only.
	}
	return {
		host: parsed.hostname.toLowerCase(),
		part: TOKEN_RE.test(part) ? part : "",
	};
}

/** A matcher for `addresses`; an earlier address wins a span two of them match. */
export function addressPartMatcher(
	addresses: readonly HeldAddress[],
): AddressPartMatcher {
	const rules: Array<{ pattern: RegExp; address: number; min: number }> = [];
	const parts = new Set<string>();
	const hosts = new Set<string>();
	addresses.forEach(({ host, part, placeMin: min = 0 }, address) => {
		if (TOKEN_RE.test(part) && !parts.has(part)) {
			parts.add(part);
			const head = [...part.slice(0, SPELLED_MAX)].map(spelled).join("");
			rules.push({
				pattern: new RegExp(
					`(${head}${part.length > SPELLED_MAX ? TAIL : ""})`,
					"g",
				),
				address,
				min: 0,
			});
		}
		const name = host.toLowerCase();
		if (name === "" || hosts.has(name)) return;
		hosts.add(name);
		const behind = `${HOST_START}${escapeRe(name)}(?:${COLON}\\d{1,5})?`;
		rules.push(
			{
				pattern: new RegExp(
					`${behind}(?:${SLASH})+(${placed(URL_UNIT)})`,
					"gi",
				),
				address,
				min,
			},
			{
				pattern: new RegExp(`${behind}_(${placed(LIST_UNIT)})`, "gi"),
				address,
				min,
			},
		);
	});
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
		const key = JSON.stringify(
			addresses.map(({ host, part, placeMin }) => [host, part, placeMin]),
		);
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
