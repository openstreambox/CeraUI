/**
 * A small lexer that finds the values of secret-bearing keys in log text.
 *
 * A double-quoted string is decoded with JSON escapes, keeping a source range
 * for each decoded character, and read again with the string as its container,
 * recursively, so a JSON object, URI or prose serialized into a string is read
 * at its own level with its own delimiters. At each level a key is:
 *
 * - a JSON field: a key string, any JSON whitespace, a colon, then a string or
 *   number value;
 * - a URI query assignment (`?key=` or `&key=`);
 * - a prose assignment (`key=`).
 *
 * The caller decides which keys are secret and what replaces their values. A
 * value is kept only when its decoded content is exactly a redaction marker,
 * and only its own source span is replaced, so delimiters and neighbouring
 * fields stay as they were. A value is one unit: nothing inside it is read as
 * another key.
 *
 * The logger (`redactKeyValueText`), the log viewer and the support export and
 * bundle all read text through this one lexer, with the logger's
 * `isSensitiveKey` as the key rule.
 */

export interface SecretTextRules {
	/** Whether a JSON key or a `key=` assignment names a secret value. */
	readonly isSecretKey: (key: string) => boolean;
	/** The masked form for a value of this key, without quotes. */
	readonly marker: (key: string) => string;
	/** Also read URI and prose `key=` assignments (default true); false reads JSON fields only. */
	readonly assignments?: boolean;
}

export interface SecretSpan {
	readonly start: number;
	readonly end: number;
	readonly marker: string;
}

const MASKED_VALUE = /^\[REDACTED(?::[a-z0-9_]+)?\]$/;
const JSON_ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

/** Decoded text with, for each decoded character, its source range. */
interface View {
	/** The whole source line the offsets point into. */
	readonly source: string;
	readonly text: string;
	/** Source offset where decoded character `index` starts, or undefined past the end. */
	readonly from: (index: number) => number | undefined;
	/** Source offset where decoded character `index` ends. */
	readonly to: (index: number) => number | undefined;
	/** Source offset of the end of the view, for an empty tail. */
	readonly end: number;
}

function sourceView(input: string): View {
	const inside = (index: number) => index >= 0 && index < input.length;
	return {
		source: input,
		text: input,
		from: (index) => (inside(index) ? index : undefined),
		to: (index) => (inside(index) ? index + 1 : undefined),
		end: input.length,
	};
}

/** The string opening at `open`, decoded, and the index of its closing quote. */
function decodeString(
	view: View,
	open: number,
): { readonly content: View; readonly close: number } {
	const { text } = view;
	let decoded = "";
	const from: number[] = [];
	const to: number[] = [];
	let index = open + 1;
	while (index < text.length && text[index] !== '"') {
		let length = 1;
		let char = text.charAt(index);
		if (char === "\\" && index + 1 < text.length) {
			const escaped = text.charAt(index + 1);
			const unicode = /^u[0-9a-f]{4}/i.exec(text.slice(index + 1, index + 6));
			if (unicode) {
				char = String.fromCharCode(Number.parseInt(unicode[0].slice(1), 16));
				length = 6;
			} else {
				char = JSON_ESCAPES[escaped] ?? escaped;
				length = 2;
			}
		}
		decoded += char;
		from.push(view.from(index) ?? view.end);
		to.push(view.to(index + length - 1) ?? view.end);
		index += length;
	}
	const close = index < text.length ? index : -1;
	return {
		content: {
			source: view.source,
			text: decoded,
			from: (position) => from[position],
			to: (position) => to[position],
			end: close === -1 ? view.end : (view.from(close) ?? view.end),
		},
		close,
	};
}

/** Source range of decoded `[start, end)`. */
function sourceOf(view: View, start: number, end: number) {
	return {
		start: view.from(start) ?? view.end,
		end:
			end > start
				? (view.to(end - 1) ?? view.end)
				: (view.from(start) ?? view.end),
	};
}

/** The source text of decoded character `index`, such as `\"` for a quote. */
function sourceText(view: View, index: number): string {
	const range = sourceOf(view, index, index + 1);
	return view.source.slice(range.start, range.end);
}

/**
 * The quote that opened the whitespace-delimited token ending at `index`, if
 * any: a URI given as a single-quoted shell argument closes with that quote,
 * which belongs to the argument, not to the value.
 */
function tokenQuote(text: string, index: number): string | undefined {
	let start = index;
	while (start > 0 && !/\s/.test(text.charAt(start - 1))) start--;
	const first = text.charAt(start);
	return first === "'" ? first : undefined;
}

/**
 * Where a value opened by an escaped quote (`\\"`) ends, read at that escaping
 * level: a run of k backslashes before a quote decodes to (k - 1) / 2
 * backslashes and a quote when k is odd, and that quote closes the value only
 * when it isn't itself escaped, so `\\\\\\"` (an escaped quote inside the
 * value) doesn't end it. An even run means the outer string ended there, and so
 * does the value, cut off. `end` is past the closing `\\"` when `closed`.
 */
function escapedQuoteClose(
	text: string,
	from: number,
	lenient = false,
): { readonly end: number; readonly closed: boolean } {
	let index = from;
	while (index < text.length) {
		const char = text[index];
		if (char === '"') {
			if (!lenient) return { end: index, closed: false };
			index++;
			continue;
		}
		if (char !== "\\") {
			index++;
			continue;
		}
		let run = 0;
		while (text[index + run] === "\\") run++;
		const after = index + run;
		if (text[after] === '"') {
			if (run % 2 === 0) {
				if (!lenient) return { end: after, closed: false };
				index = after + 1;
				continue;
			}
			if (((run - 1) / 2) % 2 === 0) return { end: after + 1, closed: true };
			index = after + 1;
			continue;
		}
		index = after + (after < text.length ? 1 : 0);
	}
	return { end: text.length, closed: false };
}

/**
 * Whether the character at `at` ends an unquoted `key=` value: whitespace,
 * `#` in a URI, or an `&` that starts the next `name=` assignment. An `&` that
 * doesn't (an HTML entity such as `&#45;`, a literal ampersand) stays in the
 * value, so an encoded credential isn't cut in two.
 */
function endsValue(text: string, at: number, uri: boolean): boolean {
	const char = text.charAt(at);
	if (/\s/.test(char) || (uri && char === "#")) return true;
	// A parameter name may be percent-encoded (`display%20mode`); an entity
	// (`&#45;`, `&amp;`) has no `=` before its `;`.
	// `&amp;` is an `&` that went through HTML escaping on its way into the log.
	return (
		char === "&" &&
		/^&(?:amp;)?[^\s&=#;]{1,128}=/.test(text.slice(at, at + 136))
	);
}

/** A `key=` value at `start`; returns where reading resumes. */
function readAssignment(
	view: View,
	start: number,
	key: string,
	uri: boolean,
	closer: string | undefined,
	rules: SecretTextRules,
	spans: SecretSpan[],
): number {
	const { text } = view;
	const marker = rules.marker(key);
	const delimiter = { test: (at: number) => endsValue(text, at, uri) };
	// A value quoted with escaped quotes (`key=\"one two\"`, prose inside a
	// string the record was not split from) runs to its escaped closing quote,
	// read with the escapes of that level; in a URI it then runs on to the
	// next delimiter, as an ordinary quoted URI value does.
	if (text.startsWith('\\"', start)) {
		const close = escapedQuoteClose(text, start + 2);
		let end = close.end;
		// A value that didn't close at its own level (a bare or evenly escaped
		// quote came first) can't be told apart from one with a stray quote in
		// it: it is masked on to whichever comes later, the next delimiter or a
		// closing escaped quote further on (`\"head" tail\"`).
		if (!close.closed) {
			const later = escapedQuoteClose(text, start + 2, true);
			if (later.closed) end = later.end;
			else {
				// No close anywhere: whitespace may be inside the value too, so it
				// runs to the next URI parameter or fragment, or in prose to the
				// end of the line.
				const stops = (at: number) =>
					text[at] === "\n" ||
					(uri &&
						(text[at] === "#" ||
							(text[at] === "&" && endsValue(text, at, true))));
				while (end < text.length && !stops(end)) end++;
			}
		}
		if (uri || !close.closed)
			while (end < text.length && !delimiter.test(end)) end++;
		const content = text.slice(start + 2, close.closed ? close.end - 2 : end);
		if (close.closed && end === close.end && MASKED_VALUE.test(content))
			return end;
		spans.push({
			...sourceOf(view, start, end),
			marker: close.closed && end === close.end ? `\\"${marker}\\"` : marker,
		});
		return end;
	}
	if (text[start] === '"' || text[start] === "'") {
		let close = -1;
		let content = "";
		if (text[start] === '"') {
			const string = decodeString(view, start);
			close = string.close;
			content = string.content.text;
		} else {
			close = text.indexOf("'", start + 1);
			content = text.slice(start + 1, close);
		}
		if (close !== -1) {
			let end = close + 1;
			// A URI value runs to its delimiter even past a quote; prose ends there.
			if (uri) while (end < text.length && !delimiter.test(end)) end++;
			if (end === close + 1 && MASKED_VALUE.test(content)) return end;
			spans.push({
				...sourceOf(view, start, end),
				marker:
					text[start] === '"' && end === close + 1
						? `${sourceText(view, start)}${marker}${sourceText(view, close)}`
						: marker,
			});
			return end;
		}
	}
	let end = start;
	while (end < text.length && !delimiter.test(end)) end++;
	// The argument's own closing quote stays outside the value.
	if (closer !== undefined && end > start && text.charAt(end - 1) === closer)
		end--;
	const value = text.slice(start, end);
	if (value === "") return end;
	// Only exactly a marker counts as masked: a marker with anything after it,
	// punctuation included, may be the start of a credential.
	if (!MASKED_VALUE.test(value))
		spans.push({ ...sourceOf(view, start, end), marker });
	return end;
}

/** `name` with its percent escapes decoded, or as it is when they don't decode. */
function percentDecoded(name: string): string {
	if (!name.includes("%")) return name;
	try {
		return decodeURIComponent(name);
	} catch (error) {
		if (!(error instanceof URIError)) throw error;
		return name;
	}
}

/**
 * The secret key `name` names, if any: the name itself, or its last dotted
 * segment (`cfg.streamid`, `wifi.psk`), which is the field the value belongs to.
 */
function secretKey(rules: SecretTextRules, name: string): string | undefined {
	if (name === "") return undefined;
	if (rules.isSecretKey(name)) return name;
	const last = name.slice(name.lastIndexOf(".") + 1);
	return last !== name && last !== "" && rules.isSecretKey(last)
		? last
		: undefined;
}

/**
 * `assignments` applies to this level only: strings decoded inside it are read
 * with the rules' own setting again.
 */
function readView(
	view: View,
	rules: SecretTextRules,
	spans: SecretSpan[],
	assignments = rules.assignments !== false,
): void {
	const { text } = view;
	let index = 0;
	while (index < text.length) {
		if (text[index] === "=" && assignments) {
			let keyStart = index;
			while (keyStart > 0 && /[\w.%-]/.test(text.charAt(keyStart - 1)))
				keyStart--;
			// A percent-encoded name (`%70sk`) is read decoded, a name after a
			// literal percent (`100%username`) by what follows it, and a key right
			// after an escape such as `\n` (a split message's serialized line
			// break) without the escape's letter.
			const name = text.slice(keyStart, index);
			const afterPercent = name.includes("%")
				? name.slice(name.lastIndexOf("%") + 1)
				: "";
			const key =
				secretKey(rules, percentDecoded(name)) ??
				secretKey(rules, afterPercent) ??
				(text.charAt(keyStart - 1) === "\\" && /^[nrtbf]./.test(name)
					? secretKey(rules, name.slice(1))
					: undefined);
			if (key !== undefined) {
				const uri = keyStart > 0 && "?&".includes(text.charAt(keyStart - 1));
				index = readAssignment(
					view,
					index + 1,
					key,
					uri,
					uri ? tokenQuote(text, keyStart) : undefined,
					rules,
					spans,
				);
				continue;
			}
		}
		if (text[index] !== '"') {
			index++;
			continue;
		}
		const string = decodeString(view, index);
		if (string.close === -1) {
			readView(string.content, rules, spans);
			return;
		}
		const next = string.close + 1;
		const key = secretKey(rules, string.content.text);
		if (key !== undefined) {
			// A JSON field: any JSON whitespace around the colon, then a value.
			let cursor = next;
			while (/[ \t\n\r]/.test(text.charAt(cursor))) cursor++;
			if (text[cursor] === ":") {
				cursor++;
				while (/[ \t\n\r]/.test(text.charAt(cursor))) cursor++;
				if (text[cursor] === '"') {
					const value = decodeString(view, cursor);
					const close = value.close === -1 ? text.length : value.close;
					const content = value.content.text;
					if (content !== "" && !MASKED_VALUE.test(content)) {
						const range = sourceOf(view, cursor, close + 1);
						spans.push({
							...range,
							marker:
								value.close === -1
									? `${sourceText(view, cursor)}${rules.marker(key)}`
									: `${sourceText(view, cursor)}${rules.marker(key)}${sourceText(view, close)}`,
						});
					}
					index = Math.min(close + 1, text.length);
					continue;
				}
				const number = /^-?\d[\d.eE+-]*/.exec(text.slice(cursor));
				if (number) {
					const end = cursor + number[0].length;
					spans.push({
						...sourceOf(view, cursor, end),
						marker: rules.marker(key),
					});
					index = end;
					continue;
				}
			}
		}
		readView(string.content, rules, spans);
		index = next;
	}
}

/**
 * Every value of a secret-bearing key in `input` that needs masking, in source
 * order and not overlapping: the source range to replace and its masked form.
 */
export function secretValueSpans(
	input: string,
	rules: SecretTextRules,
): SecretSpan[] {
	if (
		!input.includes('"') &&
		(rules.assignments === false || !input.includes("="))
	)
		return [];
	const spans: SecretSpan[] = [];
	const view = sourceView(input);
	readView(view, rules, spans);
	readFragment(view, rules, spans);
	return mergeSpans(spans);
}

/**
 * Escaping levels a fragment is read through. Each level doubles every
 * backslash, so 32 levels is far past any record that fits journald's line
 * limit; the bound only keeps a pathological line from looping.
 */
const FRAGMENT_MAX_DEPTH = 32;

/** Index of the first quote in `text` that no backslash escapes, or -1. */
function firstUnescapedQuote(text: string): number {
	for (let index = 0; index < text.length; index++) {
		if (text[index] === "\\") index++;
		else if (text[index] === '"') return index;
	}
	return -1;
}

/**
 * A record that journald split can start inside a string whose opening quote
 * went to the previous piece: `\"ssh_pass\":\"…` with nothing before it. When
 * the text up to its first unescaped quote holds an escaped quote, that text is
 * read once more as the string's content, and so on for each escaping level it
 * still shows. At a fragment's own level only JSON fields count, not `key=`
 * assignments: decoding text that was never a string (a Windows path's `\n`)
 * would otherwise make prose out of it. Strings decoded inside the fragment are
 * read with the full rules.
 */
function readFragment(
	view: View,
	rules: SecretTextRules,
	spans: SecretSpan[],
): void {
	let current = view;
	for (let depth = 0; depth < FRAGMENT_MAX_DEPTH; depth++) {
		const close = firstUnescapedQuote(current.text);
		const head = close === -1 ? current.text : current.text.slice(0, close);
		if (!head.includes('\\"')) return;
		// Past the string the fragment started in, the line is read again from
		// its first unescaped quote on, aligned: reading the whole line from its
		// start took that quote for an opener and misread every field after it.
		if (depth === 0 && close !== -1)
			readView(subView(current, close + 1), rules, spans);
		current = decodeString(current, -1).content;
		readView(current, rules, spans, false);
	}
}

/** `view` from decoded character `start` on, with the same source offsets. */
function subView(view: View, start: number): View {
	return {
		source: view.source,
		text: view.text.slice(start),
		from: (index) => view.from(index + start),
		to: (index) => view.to(index + start),
		end: view.end,
	};
}

/** Spans in source order; overlapping ones become one span over both. */
function mergeSpans(spans: SecretSpan[]): SecretSpan[] {
	if (spans.length < 2) return spans;
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: SecretSpan[] = [];
	for (const span of sorted) {
		const previous = merged.at(-1);
		if (previous && span.start < previous.end) {
			if (span.end > previous.end)
				merged[merged.length - 1] = { ...previous, end: span.end };
		} else merged.push(span);
	}
	return merged;
}

/** `input` with every span from {@link secretValueSpans} replaced. */
export function maskSecretValues(
	input: string,
	rules: SecretTextRules,
): string {
	const spans = secretValueSpans(input, rules);
	if (spans.length === 0) return input;
	let out = "";
	let position = 0;
	for (const span of spans) {
		out += input.slice(position, span.start) + span.marker;
		position = span.end;
	}
	return out + input.slice(position);
}
