import { describe, expect, it } from "vitest";

import {
	modemConfigEditState,
	modemConfigFormEdited,
	rebaseModemConfigSeed,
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

describe("rebaseModemConfigSeed", () => {
	const SENT = {
		network_type: "4g",
		roaming: false,
		network: "",
		autoconfig: false,
		apn: "internet",
		username: "",
		password: "",
	};

	it("takes the form as sent as the new baseline", () => {
		const form = { ...SEED, roaming: false };
		const seed = rebaseModemConfigSeed(SEED, form, SENT);
		expect(modemConfigFormEdited(seed, form)).toBe(false);
	});

	it("keeps a carrier the form holds while roaming is off, which was sent as none", () => {
		const form = { ...SEED, roaming: false, network: "26201" };
		const seed = rebaseModemConfigSeed(SEED, form, SENT);
		expect(seed.network).toBe("26201");
		expect(modemConfigFormEdited(seed, form)).toBe(false);
	});

	it("measures a later edit against what was sent", () => {
		const form = { ...SEED, roaming: true, network: "26201", apn: "other" };
		const seed = rebaseModemConfigSeed(SEED, form, SENT);
		expect(seed).toMatchObject({
			roaming: false,
			network: "-1",
			apn: "internet",
		});
		expect(modemConfigFormEdited(seed, form)).toBe(true);
	});

	it("leaves the usage policy baseline alone", () => {
		const seed = rebaseModemConfigSeed(
			{ ...SEED, cycleDay: "3" },
			{ ...SEED, cycleDay: "9" },
			SENT,
		);
		expect(seed.cycleDay).toBe("3");
	});
});
