import { describe, expect, it } from "vitest";

import {
	modemConfigEditState,
	modemConfigFormEdited,
} from "./modem-config-edit";

const SEED = {
	selectedNetwork: "4g",
	autoconfig: false,
	apn: "internet",
	username: "",
	password: "",
	roaming: true,
	network: "-1",
	cycleDay: "",
	thresholdGb: "",
};

describe("modemConfigFormEdited", () => {
	it("is false for a form equal to its seed, field by field", () => {
		expect(modemConfigFormEdited(SEED, { ...SEED })).toBe(false);
	});

	it.each([
		["roaming", false],
		["apn", "m2m.oper"],
		["selectedNetwork", "5g"],
		["autoconfig", true],
		["network", "26201"],
		["thresholdGb", "20"],
	] as const)("is true when %s changed", (field, value) => {
		expect(modemConfigFormEdited(SEED, { ...SEED, [field]: value })).toBe(true);
	});

	it("is true when the form gained or lost a field", () => {
		const { thresholdGb: _dropped, ...short } = SEED;
		expect(modemConfigFormEdited(SEED, short)).toBe(true);
		expect(modemConfigFormEdited(short, SEED)).toBe(true);
	});
});

describe("modemConfigEditState", () => {
	it.each([
		[{ saveInFlight: false, edited: false }, "none"],
		[{ saveInFlight: false, edited: true }, "unsaved"],
		[{ saveInFlight: true, edited: true }, "saving"],
		[{ saveInFlight: true, edited: false }, "saving"],
	] as const)("folds %o into %s", (input, expected) => {
		expect(modemConfigEditState(input)).toBe(expected);
	});
});
