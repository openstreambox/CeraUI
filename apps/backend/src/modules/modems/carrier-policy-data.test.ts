import { expect, mock, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import builtInData from "./carrier-policies.fallback.json";
import packagedData from "./carrier-policies.json";
import { loadCarrierPolicies } from "./carrier-policy-data.ts";

const sample = {
	key: "sample",
	plmns: ["00101"],
	apn: "data",
	qualified: false,
};
const data = { schema: 1, version: 2, rows: [sample] };

test("the packaged table loads without falling back", () => {
	const warn = mock(() => {});
	expect(loadCarrierPolicies(undefined, warn)).toEqual(packagedData.rows);
	expect(warn).not.toHaveBeenCalled();
});

test("a valid data revision supplies the whole table in file order", () => {
	const specific = { ...sample, key: "specific", gid1: "00FF", apn: "other" };
	const rows = [specific, sample];
	const warn = mock(() => {});
	expect(loadCarrierPolicies(() => ({ ...data, rows }), warn)).toEqual(rows);
	expect(warn).not.toHaveBeenCalled();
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
		const warn = mock(() => {});
		expect(loadCarrierPolicies((): unknown => require(file), warn)).toEqual(
			builtInData.rows,
		);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			`Carrier policy data ${reason}. Using built-in policies.`,
		);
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
		const warn = mock(() => {});
		const rows = [sample, { ...sample, ...invalidRow }];
		expect(loadCarrierPolicies(() => ({ ...data, rows }), warn)).toEqual(
			builtInData.rows,
		);
		expect(warn).toHaveBeenCalledTimes(1);
	}
});

test("invalid version and empty table use the built-in rows", () => {
	for (const invalid of [
		{ ...data, version: 0 },
		{ ...data, rows: [] },
	]) {
		const warn = mock(() => {});
		expect(loadCarrierPolicies(() => invalid, warn)).toEqual(builtInData.rows);
		expect(warn).toHaveBeenCalledTimes(1);
	}
});

test("a newer schema uses the built-in rows and warns once", () => {
	const warn = mock(() => {});
	expect(loadCarrierPolicies(() => ({ ...data, schema: 2 }), warn)).toEqual(
		builtInData.rows,
	);
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledWith(
		"Carrier policy data uses a newer schema. Using built-in policies.",
	);
});
