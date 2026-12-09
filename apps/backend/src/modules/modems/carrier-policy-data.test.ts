import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import builtInData from "./carrier-policies.fallback.json";
import { loadCarrierPolicies } from "./carrier-policy-data.ts";

const sample = {
	key: "sample",
	plmns: ["00101"],
	apn: "data",
	qualified: false,
};
const data = { schema: 1, version: 2, rows: [sample] };

function loadWithWarnings(read?: () => unknown) {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		const rows = loadCarrierPolicies(read);
		return { rows, warnings: warn.mock.calls.map(([message]) => message) };
	} finally {
		warn.mockRestore();
	}
}

test("the packaged table loads without falling back", () => {
	const packagedData: { rows: unknown } = JSON.parse(
		readFileSync(new URL("./carrier-policies.json", import.meta.url), "utf8"),
	);
	const { rows, warnings } = loadWithWarnings();
	expect(rows).toEqual(packagedData.rows);
	expect(warnings).toEqual([]);
});

test("a valid data revision supplies the whole table in file order", () => {
	const specific = { ...sample, key: "specific", gid1: "00FF", apn: "other" };
	const rows = [specific, sample];
	expect(loadWithWarnings(() => ({ ...data, rows }))).toEqual({
		rows,
		warnings: [],
	});
});

test("a missing or malformed JSON file uses all built-in rows and warns once", () => {
	const directory = mkdtempSync(join(tmpdir(), "carrier-policies-"));
	const malformed = join(directory, "malformed.json");
	writeFileSync(malformed, '{"schema":');
	const files = [
		[join(directory, "missing.json"), "is missing"],
		[malformed, "is invalid"],
	] as const;
	for (const [file, reason] of files) {
		const { rows, warnings } = loadWithWarnings((): unknown => require(file));
		expect(rows).toEqual(builtInData.rows);
		expect(warnings).toEqual([
			`Carrier policy data ${reason}. Using built-in policies.`,
		]);
	}
});

test("a bad row rejects the whole table, even after a valid row", () => {
	const invalidRows = [
		{ key: "other", plmns: ["00101", "00101"] },
		{ key: "other", plmns: ["1234"] },
		{ key: "other", gid1: "0xff" },
		{ key: "other", spn: "Unnormalized SPN" },
		{ key: "other", apn: "" },
		{ key: "other", qualified: "false" },
		{ key: "other", anyTransport: false },
		{ key: "other", apnOnly: 1 },
		{ key: "other", extra: true },
		{ apn: "duplicate-key" },
	];
	for (const invalidRow of invalidRows) {
		const input = { ...data, rows: [sample, { ...sample, ...invalidRow }] };
		const { rows, warnings } = loadWithWarnings(() => input);
		expect(rows).toEqual(builtInData.rows);
		expect(warnings).toHaveLength(1);
	}
});

test("invalid version and empty table use the built-in rows", () => {
	for (const invalid of [
		{ ...data, version: 0 },
		{ ...data, rows: [] },
	]) {
		const { rows, warnings } = loadWithWarnings(() => invalid);
		expect(rows).toEqual(builtInData.rows);
		expect(warnings).toHaveLength(1);
	}
});

test("a newer schema uses the built-in rows and warns once", () => {
	const { rows, warnings } = loadWithWarnings(() => ({ ...data, schema: 2 }));
	expect(rows).toEqual(builtInData.rows);
	expect(warnings).toEqual([
		"Carrier policy data uses a newer schema. Using built-in policies.",
	]);
});
