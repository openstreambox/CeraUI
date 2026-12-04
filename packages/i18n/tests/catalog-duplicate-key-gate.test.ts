import { describe, expect, it } from "bun:test";

import {
	duplicateKeysIn,
	readMergedCatalog,
} from "../scripts/catalog-overlay.js";
import { ALL_LOCALES } from "./helpers/catalog.js";

describe("catalog duplicate-key gate", () => {
	it("the reader detects a duplicate the JSON.parse path would collapse", () => {
		// Sanity for the scanner itself: JSON.parse of this text is one key, but
		// the byte scan must report the repeat (otherwise the gate is a no-op).
		const doubled = '{"a":{"b":"x","b":"y"}}';
		expect(Object.keys(JSON.parse(doubled))).toEqual(["a"]);
		expect(duplicateKeysIn(doubled, "probe")).toEqual(["a.b"]);
	});

	it("decodes escaped member names before comparing them", () => {
		// `\u0061` IS `a`: JSON.parse keeps one key, so the scan must see two.
		const escaped = '{"a":1,"\\u0061":2}';
		expect(Object.keys(JSON.parse(escaped))).toEqual(["a"]);
		expect(duplicateKeysIn(escaped, "probe")).toEqual(["a"]);
		expect(duplicateKeysIn('{"x":{"é":1,"\\u00e9":2}}', "probe")).toEqual([
			"x.é",
		]);
		expect(duplicateKeysIn('{"a\\"b":1,"a\\u0022b":2}', "probe")).toEqual([
			'a"b',
		]);
		// Different decoded names are not duplicates.
		expect(duplicateKeysIn('{"a":1,"\\u0062":2}', "probe")).toEqual([]);
	});

	it("rejects a malformed document instead of reporting no duplicate", () => {
		for (const malformed of [
			'{"a":nonsense}',
			'{"a":tru}',
			'{"a":nullx}',
			'{"a":01}',
			'{"a":1.}',
			'{"a":-}',
			'{"a":"\\x"}',
			'{"a":"\\u00g0"}',
			'{"a":1,}',
			'{"a":1}}',
			"",
		]) {
			expect(() => duplicateKeysIn(malformed, "probe")).toThrow();
		}
		// Valid primitives still read.
		expect(
			duplicateKeysIn(
				'{"t":true,"f":false,"n":null,"x":-1.5e+3,"z":0,"l":[1, 2]}',
				"probe",
			),
		).toEqual([]);
	});

	for (const locale of ALL_LOCALES) {
		it(`${locale}: no duplicate key in any object of the catalog`, () => {
			expect(() => readMergedCatalog(locale)).not.toThrow();
		});
	}
});
