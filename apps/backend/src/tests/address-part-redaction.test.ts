import { afterEach, describe, expect, test } from "bun:test";
import {
	ADDRESS_PART_MIN,
	addressPartMatcher,
	cutAddressParts,
	heldAddress,
	redactRetainedAddressParts,
	retainedAddressPartSpans,
	setAddressPartRedactionSource,
} from "../helpers/address-part-redaction.ts";

// Made-up values: no real address is needed to test the cut.
const HOST = "updates.example.test";
const PART = "Zq3_made-up_part_0042x";
const OTHER = "old_made-up_part_9917yy";
const M = "[CUT]";

const held = [{ host: HOST, part: PART }];
const cut = (text: string, addresses = held) =>
	cutAddressParts(text, addressPartMatcher(addresses), () => M);
const escaped = (underscore: string) => PART.replaceAll("_", underscore);

describe("the address a URL holds", () => {
	test("retains the host and first token-shaped path part", () => {
		expect(heldAddress(`https://${HOST}/${PART}/stable/`)).toEqual({
			host: HOST,
			part: PART,
			wholePath: true,
		});
	});

	test("keeps the canonical host and the configured spelling for redaction", () => {
		const configured = `https://user@UPDATES.Example.Test:8443/${PART}`;
		expect(heldAddress(configured)).toEqual({
			host: HOST,
			part: PART,
			wholePath: true,
			verbatim: configured,
		});
	});

	test("has the part as it reads once decoded", () => {
		expect(heldAddress(`https://${HOST}/${escaped("%5F")}/x`)).toEqual({
			host: HOST,
			part: PART,
			wholePath: true,
		});
	});

	test.each([
		["no path", `https://${HOST}`],
		["only a slash", `https://${HOST}/`],
		["no address at all", "not an address"],
	])("is nothing with %s", (_label, url) => {
		expect(heldAddress(url)).toBeUndefined();
	});

	test.each([
		["an ordinary path word", "stable"],
		["a part one character too short", "a".repeat(ADDRESS_PART_MIN - 1)],
		["a part with other characters", `${"a".repeat(ADDRESS_PART_MIN)}!`],
	])("has %s as a place only, not as a value", (_label, part) => {
		expect(heldAddress(`https://${HOST}/${part}/x`)).toEqual({
			host: HOST,
			part: "",
			wholePath: true,
		});
	});

	test("takes a part of exactly the shortest length as a value", () => {
		const part = "a".repeat(ADDRESS_PART_MIN);
		expect(heldAddress(`https://${HOST}/${part}`)?.part).toBe(part);
	});
});

describe("an image channel path", () => {
	const address = heldAddress(`https://${HOST}//images/${escaped("%5F")}`);
	const addresses = address === undefined ? [] : [address];
	const redactPath = (text: string) =>
		cutAddressParts(text, addressPartMatcher(addresses), () => "[REDACTED]");

	test("retains nested token-shaped parts for logs that omit the host", () => {
		expect(address).toEqual({
			host: HOST,
			part: "",
			wholePath: true,
			additionalParts: [PART],
		});
		expect(
			cut(`prefix images, access segment ${escaped("%255F")}`, addresses),
		).toEqual({
			text: `prefix images, access segment ${M}`,
			redactions: 1,
		});
	});

	test.each([
		["/", ":"],
		["%2f", "%3A"],
		[String.raw`\/`, ":"],
	])(
		"cuts the whole path and keeps the host and port with %s separators",
		(slash, colon) => {
			const authority = `${HOST}${colon}8443${slash}`;
			const path = ["", "images", escaped("%5F"), "channels", "stable"].join(
				slash,
			);
			const expected = `fetch '${authority}[REDACTED]' timed out`;
			const output = redactPath(`fetch '${authority}${path}' timed out`);
			expect(output).toEqual({ text: expected, redactions: 1 });
			expect(redactPath(expected)).toEqual({
				text: expected,
				redactions: 0,
			});
		},
	);

	test("cuts through apostrophes inside the path", () => {
		expect(
			redactPath(
				`fetch 'https://${HOST}/project's/images/short-key' timed out`,
			),
		).toEqual({
			text: `fetch 'https://${HOST}/[REDACTED]' timed out`,
			redactions: 1,
		});
	});
});

describe("the part by its value", () => {
	test.each([
		["as it is", PART],
		["with a percent escape", escaped("%5f")],
		["with an upper-case percent escape", escaped("%5F")],
		["escaped twice", escaped("%255F")],
		["escaped three times", escaped("%25255f")],
		["with a JSON escape", escaped("\\u005f")],
		["with a JSON escape escaped again", escaped("\\\\u005F")],
		[
			"with every character escaped",
			[...PART].map((char) => `%${char.charCodeAt(0).toString(16)}`).join(""),
		],
	])("is cut %s, without a host near it", (_label, spelling) => {
		expect(cut(`GET /${spelling}/stable 404`)).toEqual({
			text: `GET /${M}/stable 404`,
			redactions: 1,
		});
	});

	test("is cut every time it stands in a text", () => {
		expect(cut(`${PART} ${PART}`)).toEqual({
			text: `${M} ${M}`,
			redactions: 2,
		});
	});

	test("is not looked for when it does not read as a token", () => {
		const text = "the stable channel at /stable/manifest";
		expect(cut(text, [{ host: HOST, part: "stable" }]).text).toBe(text);
	});

	test("is cut whole when it is longer than the spelled-out head", () => {
		const long = "k".repeat(300);
		expect(cut(`a ${long} b`, [{ host: HOST, part: long }]).text).toBe(
			`a ${M} b`,
		);
	});
});

describe("the part by its place behind the host", () => {
	test.each([
		[
			"in an address",
			`https://${HOST}/${OTHER}/stable`,
			`https://${HOST}/${M}/stable`,
		],
		[
			"behind a port",
			`https://${HOST}:8443/${OTHER}/x`,
			`https://${HOST}:8443/${M}/x`,
		],
		["without a scheme", `host ${HOST}/${OTHER}`, `host ${HOST}/${M}`],
		[
			"behind a doubled slash",
			`https://${HOST}//${OTHER}/x`,
			`https://${HOST}//${M}/x`,
		],
		[
			"inside JSON",
			`{"url":"https:\\/\\/${HOST}\\/${OTHER}\\/stable"}`,
			`{"url":"https:\\/\\/${HOST}\\/${M}\\/stable"}`,
		],
		[
			"in a percent-encoded address",
			`next=https%3A%2F%2F${HOST}%2F${OTHER}%2Fstable`,
			`next=https%3A%2F%2F${HOST}%2F${M}%2Fstable`,
		],
		[
			"in an address encoded twice",
			`next=https%253A%252F%252F${HOST}%253A8443%252F${OTHER}%252Fstable`,
			`next=https%253A%252F%252F${HOST}%253A8443%252F${M}%252Fstable`,
		],
		[
			"in the name of an apt list file",
			`/var/lib/apt/lists/${HOST}_${OTHER.replaceAll("_", "%5f")}_dists_stable_InRelease`,
			`/var/lib/apt/lists/${HOST}_${M}_dists_stable_InRelease`,
		],
		[
			"in upper case host",
			`https://UPDATES.EXAMPLE.TEST/${OTHER}`,
			`https://UPDATES.EXAMPLE.TEST/${M}`,
		],
		[
			"up to a query",
			`https://${HOST}/${OTHER}?a=1`,
			`https://${HOST}/${M}?a=1`,
		],
		[
			"up to a quote",
			`"https://${HOST}/${OTHER}" failed`,
			`"https://${HOST}/${M}" failed`,
		],
	])("is cut whatever its value, %s", (_label, text, expected) => {
		expect(cut(text).text).toBe(expected);
	});

	test("is cut for an address held by place only", () => {
		expect(
			cut(`https://${HOST}/stable/x`, [{ host: HOST, part: "" }]).text,
		).toBe(`https://${HOST}/${M}/x`);
	});

	// A cache folder or a mirror named after the host holds the same part.
	test.each([
		[
			"inside a file path",
			`/var/cache/made-up/${HOST}/${OTHER}/update.manifest`,
			`/var/cache/made-up/${HOST}/${M}/update.manifest`,
		],
		[
			"inside the path of another address",
			`https://mirror.example.test/${HOST}/${OTHER}/x`,
			`https://mirror.example.test/${HOST}/${M}/x`,
		],
	])("is cut behind the host's name %s", (_label, text, expected) => {
		expect(cut(text).text).toBe(expected);
	});

	test.each([
		["a longer host name", `https://my${HOST}/${OTHER}`],
		["a host name that goes on", `https://${HOST}.invalid/${OTHER}`],
		["a sub-domain of it", `https://cdn.${HOST}.org/${OTHER}`],
		["another host", `https://other.example.test/${OTHER}`],
		["the host with nothing behind it", `https://${HOST}/ is down`],
		["the host alone", `resolving ${HOST} failed`],
	])("leaves %s alone", (_label, text) => {
		expect(cut(text).text).toBe(text);
	});
});

describe("an address with a shortest length for the cut by position", () => {
	const source = [{ host: HOST, part: PART, placeMin: 20 }];

	test.each([
		[
			"a short first part in an address",
			`Get:2 https://${HOST}/dists/main/InRelease`,
		],
		["a short first part in a list file name", `${HOST}_dists_main_InRelease`],
		[
			"a first part one character too short",
			`https://${HOST}/${"a".repeat(19)}/x`,
		],
		[
			"a short first part with every character escaped twice",
			`https://${HOST}/${[..."dists"].map((char) => `%25${char.charCodeAt(0).toString(16)}`).join("")}/x`,
		],
		[
			"a short first part with JSON escapes",
			`https://${HOST}/${[..."pool"].map((char) => `\\u00${char.charCodeAt(0).toString(16)}`).join("")}/x`,
		],
	])("leaves %s alone", (_label, text) => {
		expect(cut(text, source).text).toBe(text);
	});

	test.each([
		[
			"a first part of that length",
			`https://${HOST}/${"a".repeat(20)}/x`,
			`https://${HOST}/${M}/x`,
		],
		["a longer one", `https://${HOST}/${OTHER}/x`, `https://${HOST}/${M}/x`],
		[
			"a longer one in a list file name",
			`${HOST}_${OTHER.replaceAll("_", "%5f")}_dists`,
			`${HOST}_${M}_dists`,
		],
	])("cuts %s", (_label, text, expected) => {
		expect(cut(text, source).text).toBe(expected);
	});

	test("still cuts the held part by its value wherever it stands", () => {
		expect(cut(`a ${PART} b`, source).text).toBe(`a ${M} b`);
	});

	test("cuts a part of that length with every character escaped", () => {
		const escapedPart = [..."a".repeat(20)].map(() => "%61").join("");
		expect(cut(`https://${HOST}/${escapedPart}/x`, source).text).toBe(
			`https://${HOST}/${M}/x`,
		);
	});

	test("cuts what an earlier cut by value left behind its marker, however short", () => {
		expect(cut(`https://${HOST}/[redacted]tail/x`, source).text).toBe(
			`https://${HOST}/${M}/x`,
		);
	});

	// A part that ends with the held one, or holds it in its middle: a cut by
	// value alone leaves the rest standing before its marker.
	test.each([
		[
			"before its marker",
			`https://${HOST}/x[redacted]/x`,
			`https://${HOST}/${M}/x`,
		],
		[
			"around its marker",
			`https://${HOST}/x[REDACTED]y/x`,
			`https://${HOST}/${M}/x`,
		],
		[
			"before its marker in a list file name",
			`${HOST}_x[redacted]_dists`,
			`${HOST}_${M}_dists`,
		],
		[
			"before a typed marker in a list file name",
			`${HOST}_x[REDACTED:package_source]_dists`,
			`${HOST}_${M}_dists`,
		],
		[
			"before another rule's marker in a list file name",
			`${HOST}_key=[REDACTED:some_kind]_dists`,
			`${HOST}_${M}_dists`,
		],
	])(
		"cuts what an earlier cut left %s, however short",
		(_label, text, expected) => {
			expect(cut(text, source).text).toBe(expected);
			expect(cut(expected, source)).toEqual({ text: expected, redactions: 0 });
		},
	);
});

describe("a text that was cut before", () => {
	test.each([
		["the untyped marker", "[REDACTED]"],
		["a typed marker", "[REDACTED:update_address]"],
	])("keeps %s as it is", (_label, marker) => {
		for (const text of [
			`https://${HOST}/${marker}/stable`,
			`https:\\/\\/${HOST}\\/${marker}\\/stable`,
			`${HOST}_${marker}_dists`,
		])
			expect(cut(text)).toEqual({ text, redactions: 0 });
	});

	// A part that begins with the held one: a cut by value alone leaves the
	// rest standing behind its marker.
	test.each([
		["the untyped marker", "[REDACTED]"],
		["a typed marker", "[REDACTED:update_address]"],
		["a marker in lower case", "[redacted]"],
	])("loses what stands behind %s in the same part", (_label, marker) => {
		for (const [text, expected] of [
			[`https://${HOST}/${marker}tail/stable`, `https://${HOST}/${M}/stable`],
			[
				`https:\\/\\/${HOST}\\/${marker}tail\\/stable`,
				`https:\\/\\/${HOST}\\/${M}\\/stable`,
			],
			[`${HOST}_${marker}tail_dists`, `${HOST}_${M}_dists`],
			[`https://${HOST}/${marker}%74ail`, `https://${HOST}/${M}`],
		] as const)
			expect(cut(text).text).toBe(expected);
	});

	test("is cut whole when a longer part begins with the held one", () => {
		const longer = `https://${HOST}/${PART}tail/stable`;
		expect(cut(longer).text).toBe(`https://${HOST}/${M}/stable`);
		// Also when the held part was cut out of it before, by value alone.
		expect(cut(longer.replace(PART, "[REDACTED]")).text).toBe(
			`https://${HOST}/${M}/stable`,
		);
	});

	// The support bundle checks each finished JSON line for anything left to
	// cut and refuses the download when it finds something.
	test("has nothing left to cut once it is written as JSON, whatever follows the host", () => {
		const matcher = addressPartMatcher(held);
		const left: number[] = [];
		for (let code = 0; code <= 0xffff; code++) {
			const char = String.fromCharCode(code);
			for (const text of [
				`https://${HOST}/${char}${OTHER}/x`,
				`https://${HOST}/${OTHER}${char}x`,
				`${HOST}_${char}${OTHER}_x`,
			]) {
				const once = cutAddressParts(text, matcher, () => "[REDACTED]").text;
				if (matcher(JSON.stringify(once)).length !== 0) left.push(code);
			}
		}
		expect(left).toEqual([]);
	});

	// The same with a shortest length: a first part left alone because it is
	// short stays short when its control characters are written as escapes.
	test("has nothing left to cut once it is written as JSON, with a shortest length too", () => {
		const matcher = addressPartMatcher([
			{ host: HOST, part: PART, placeMin: 20 },
		]);
		const short = "a".repeat(15);
		const left: number[] = [];
		for (let code = 0; code <= 0xffff; code++) {
			const char = String.fromCharCode(code);
			for (const text of [
				`https://${HOST}/${char}${short}/x`,
				`https://${HOST}/${short}${char}${char}${char}${char}/x`,
				`${HOST}_${char}${short}${char}_x`,
			]) {
				const once = cutAddressParts(text, matcher, () => "[REDACTED]").text;
				if (matcher(JSON.stringify(once)).length !== 0) left.push(code);
			}
		}
		expect(left).toEqual([]);
	});

	test("is not cut a second time", () => {
		const matcher = addressPartMatcher(held);
		const marker = () => "[REDACTED:update_address]";
		const once = cutAddressParts(
			`a https://${HOST}/${PART}/x b ${escaped("%5f")} c ${HOST}_${OTHER}_d`,
			matcher,
			marker,
		);
		expect(once.redactions).toBe(3);
		expect(cutAddressParts(once.text, matcher, marker)).toEqual({
			text: once.text,
			redactions: 0,
		});
	});
});

describe("more than one address", () => {
	const two = [
		{ host: HOST, part: PART },
		{ host: "packages.example.test", part: "pkg_made-up_token_000731" },
	];
	const typed = (text: string) =>
		cutAddressParts(text, addressPartMatcher(two), (address) => `[${address}]`);

	test("each part is marked as its own address", () => {
		expect(
			typed(`${PART} and https://packages.example.test/whatever/x`).text,
		).toBe("[0] and https://packages.example.test/[1]/x");
	});

	test("a part matched by value and by place is one cut", () => {
		expect(typed(`https://${HOST}/${PART}/x`)).toEqual({
			text: `https://${HOST}/[0]/x`,
			redactions: 1,
		});
	});

	test("behind a host two addresses share, the first one's rule decides", () => {
		const shared = [
			{ host: HOST, part: PART },
			{ host: HOST, part: "pkg_made-up_token_000731", placeMin: 20 },
		];
		expect(
			cutAddressParts(
				`https://${HOST}/dists/x`,
				addressPartMatcher(shared),
				() => M,
			).text,
		).toBe(`https://${HOST}/${M}/x`);
	});

	test("a held part behind the other host is one cut, marked as the first", () => {
		expect(typed(`https://packages.example.test/${PART}/x`)).toEqual({
			text: "https://packages.example.test/[0]/x",
			redactions: 1,
		});
	});
});

describe("the addresses the logger cuts with", () => {
	let previous: ReturnType<typeof setAddressPartRedactionSource> | undefined;
	const use = (source: Parameters<typeof setAddressPartRedactionSource>[0]) => {
		const before = setAddressPartRedactionSource(source);
		previous ??= before;
	};
	afterEach(() => {
		if (previous) setAddressPartRedactionSource(previous);
		previous = undefined;
	});

	test("come from the source set last", () => {
		use(() => held);
		expect(redactRetainedAddressParts(`x ${PART} y`)).toBe("x [REDACTED] y");
		expect(redactRetainedAddressParts(`x ${PART} y`, "***")).toBe("x *** y");
		expect(retainedAddressPartSpans(`x ${PART} y`)).toMatchObject([
			{ start: 2, end: 2 + PART.length },
		]);
		use(() => []);
		expect(redactRetainedAddressParts(`x ${PART} y`)).toBe(`x ${PART} y`);
	});

	test("stay the last known ones when the source fails", () => {
		use(() => held);
		expect(redactRetainedAddressParts(PART)).toBe("[REDACTED]");
		use(() => {
			throw new Error("unreadable");
		});
		expect(redactRetainedAddressParts(PART)).toBe("[REDACTED]");
	});
});

// The cut runs inside the logger and on every line of the viewer, and a
// journal record can be a megabyte of anything.
describe("a long hostile line", () => {
	const SIZE = 1 << 18;
	const matcher = addressPartMatcher([
		{ host: HOST, part: PART },
		{ host: "packages.example.test", part: OTHER, placeMin: 20 },
	]);

	test.each([
		["backslashes", "\\"],
		["backslashes behind the host", "\\", `https://${HOST}/`],
		["percent signs", "%"],
		["escaped percent signs", "%25"],
		["the digits of a nested escape", "25"],
		["the digits of a nested escape behind a percent sign", "25", "%"],
		["the first character of the part", PART.slice(0, 1)],
		["the host's name", `${HOST}/`],
		["the host's name as in a list file", `${HOST}_`],
		["slashes behind the host", "/", `https://${HOST}`],
		["markers behind the host", "[REDACTED]", `https://${HOST}/`],
		["unfinished markers behind the host", "[REDACTED:a", `https://${HOST}/`],
		["unfinished markers in a list file name", "[REDACTED:a", `${HOST}_`],
		[
			"an unfinished marker behind the other host",
			"a",
			"https://packages.example.test/[REDACTED:",
		],
	])("of %s is read in linear time", (_label, unit, head = "") => {
		const text = head + unit.repeat(Math.ceil(SIZE / unit.length));
		const started = performance.now();
		matcher(text);
		// Quadratic reading of this length takes tens of seconds.
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

// What neither cut reaches; each is named where the cut is described.
describe("what is left as it is", () => {
	test.each([
		["the part in another letter case", PART.toUpperCase()],
		["the part broken over two lines", `${PART.slice(0, 9)}\n${PART.slice(9)}`],
		["the part in base64", Buffer.from(PART).toString("base64")],
	])("%s", (_label, text) => {
		expect(cut(text).text).toBe(text);
	});
});
