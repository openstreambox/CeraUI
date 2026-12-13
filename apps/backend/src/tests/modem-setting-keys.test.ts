/**
 * The key forms a modem's setting is stored under, one rule at a time. The
 * long random histories are in `modem-settings-follow-modem-sequence.test.ts`.
 */

import { describe, expect, test } from "bun:test";

import {
	isModemPointerKey,
	isPortEntryKey,
	modemPointerKey,
	modemsWithOwnSetting,
	pointerDeviceKeyId,
	pointerOwner,
	pointersAtNothing,
	type SettingKeyStep,
	type StoredSettingKeys,
	settingHome,
	settingsHeld,
	stepsToCarry,
	stepsToClear,
	stepsToFile,
} from "../modules/modems/modem-setting-keys.ts";

/** The id of the device key the modems below are named under. */
const KEY = "0123abcd";
const MODEM_A = "lnk_aaaaaaaaaaaaaaaa";
const A = `${MODEM_A}.${KEY}`;
const B = `lnk_bbbbbbbbbbbbbbbb.${KEY}`;
const C = `lnk_cccccccccccccccc.${KEY}`;
const P1 = "lnk_1111111111111111";
const P2 = "lnk_2222222222222222";

function keys(...stored: string[]): StoredSettingKeys {
	return {
		ports: new Set(stored.filter((key) => !isModemPointerKey(key))),
		pointers: stored.filter(isModemPointerKey),
	};
}

/** Carry the steps out on a plain set of keys. */
function after(stored: string[], steps: SettingKeyStep[]): string[] {
	const next = new Set(stored);
	for (const step of steps) {
		if (step.do === "keep" || step.do === "point") next.add(step.as);
		else if (step.do === "file-port") next.add(step.port);
		else if (step.do === "file-pointer") next.add(step.key);
		else if (step.do === "drop-port") next.delete(step.port);
		else next.delete(step.key);
	}
	return [...next].sort();
}

describe("the keys a modem's setting is stored under", () => {
	test("only a key that starts with a modem's key and a device key's id is a pointer; anything else with a separator in it is neither a pointer nor a port entry", () => {
		expect(pointerOwner(MODEM_A, KEY)).toBe(A);
		expect(isModemPointerKey(`${A}@${P1}`)).toBe(true);
		expect(isModemPointerKey(`${A}@`)).toBe(true);
		expect(isPortEntryKey(P1)).toBe(true);
		expect(isModemPointerKey(P1)).toBe(false);
		for (const key of [
			`not-a-key@${P1}`,
			`@${P1}`,
			"@",
			`${A.toUpperCase()}@${P1}`,
			`${A}0@`,
			`${A.slice(0, -1)}@${P1}`,
			// A modem's key without the id of its device key, or with one that
			// is not in the id's form.
			`${MODEM_A}@${P1}`,
			`${MODEM_A}.@${P1}`,
			`${MODEM_A}.${KEY.toUpperCase()}@`,
			`${MODEM_A}0.${KEY}@${P1}`,
			`.${KEY}@${P1}`,
		]) {
			expect(isModemPointerKey(key)).toBe(false);
			expect(pointerDeviceKeyId(key)).toBeUndefined();
			expect(isPortEntryKey(key)).toBe(false);
		}
	});

	test("a pointer says which device key it was made under; a modem is named only with both its key and that id", () => {
		expect(pointerDeviceKeyId(`${A}@${P1}`)).toBe(KEY);
		expect(pointerDeviceKeyId(`${MODEM_A}.ffff0000@`)).toBe("ffff0000");
		expect(pointerDeviceKeyId(P1)).toBeUndefined();
		expect(pointerOwner(MODEM_A, undefined)).toBeUndefined();
		expect(pointerOwner(undefined, KEY)).toBeUndefined();
	});

	test("pointers that go are counted by what they held: one at a stored port entry, one by itself, and nothing for one that points at nothing", () => {
		expect(
			settingsHeld(new Set([P1]), [`${A}@${P1}`, `${B}@`, `${C}@${P2}`]),
		).toEqual({ settings: 2, withoutPortEntry: 1 });
		expect(settingsHeld(new Set(), [])).toEqual({
			settings: 0,
			withoutPortEntry: 0,
		});
	});

	test("a known modem's setting is the port entry and a pointer at it", () => {
		const stored = after([], stepsToFile(keys(), { port: P1, device: A }));
		expect(stored).toEqual([P1, `${A}@${P1}`].sort());
		expect(settingHome(keys(...stored), { port: P2, device: A })).toEqual({
			port: P1,
		});
	});

	test("a modem that is not known by itself files and clears the port entry and nothing else", () => {
		const stored = [P1, `${A}@${P1}`, `${B}@`];
		expect(stepsToFile(keys(...stored), { port: P2 })).toEqual([
			{ do: "file-port", port: P2 },
		]);
		expect(stepsToClear(keys(...stored), { port: P1 })).toEqual([
			{ do: "drop-port", port: P1 },
		]);
		expect(stepsToClear(keys(...stored), { port: P2 })).toEqual([]);
		expect(stepsToCarry(keys(...stored), { port: P1 })).toEqual([]);
	});

	test("a pointer counts only while the port entry it names exists", () => {
		const stored = keys(`${A}@${P1}`);
		expect(settingHome(stored, { port: P1, device: A })).toBeUndefined();
		expect(settingHome(stored, { port: P2, device: A })).toBeUndefined();
		expect(pointersAtNothing(stored)).toEqual([`${A}@${P1}`]);
	});

	test("the modems with a setting of their own: a pointer by itself, or one at a port entry that is stored", () => {
		expect(
			modemsWithOwnSetting(
				keys(P1, `${A}@${P1}`, modemPointerKey(B), `${C}@${P2}`),
			),
		).toEqual([A, B]);
		expect(modemsWithOwnSetting(keys(P1, P2))).toEqual([]);
	});

	test("a pointer by itself counts, on every port", () => {
		const stored = keys(modemPointerKey(A));
		expect(settingHome(stored, { port: P2, device: A })).toEqual({
			own: `${A}@`,
		});
		expect(pointersAtNothing(stored)).toEqual([]);
	});

	test("a port entry with a pointer belongs to that modem; without one, to whoever sits there", () => {
		const claimed = keys(P1, `${A}@${P1}`);
		expect(settingHome(claimed, { port: P1, device: B })).toBeUndefined();
		expect(settingHome(claimed, { port: P1 })).toEqual({ port: P1 });
		expect(settingHome(keys(P1), { port: P1, device: B })).toEqual({
			port: P1,
		});
	});

	test("clearing takes the modem's entry on whatever port it was filed", () => {
		const stored = [P1, `${A}@${P1}`];
		expect(
			after(stored, stepsToClear(keys(...stored), { port: P2, device: A })),
		).toEqual([]);
	});

	test("clearing does not take a port entry that belongs to another modem", () => {
		const stored = [P1, `${A}@${P1}`];
		expect(stepsToClear(keys(...stored), { port: P1, device: B })).toEqual([]);
	});

	test("filing or clearing on an entry another modem points at leaves that modem a pointer by itself", () => {
		const shared = [P1, `${A}@${P1}`, `${B}@${P1}`];
		expect(
			after(shared, stepsToClear(keys(...shared), { port: P2, device: A })),
		).toEqual([`${B}@`]);
		const claimed = [P1, `${A}@${P1}`];
		expect(
			after(claimed, stepsToFile(keys(...claimed), { port: P1, device: B })),
		).toEqual([P1, `${A}@`, `${B}@${P1}`].sort());
	});

	test("filing on a new port moves the setting: the old port entry goes", () => {
		const stored = [P1, `${A}@${P1}`];
		expect(
			after(stored, stepsToFile(keys(...stored), { port: P2, device: A })),
		).toEqual([P2, `${A}@${P2}`].sort());
	});

	test("an entry that is nobody's is carried to a known modem without a setting, and to no other", () => {
		expect(stepsToCarry(keys(P1), { port: P1, device: A })).toEqual([
			{ do: "point", port: P1, as: `${A}@${P1}` },
		]);
		// Already someone's.
		expect(
			stepsToCarry(keys(P1, `${A}@${P1}`), { port: P1, device: B }),
		).toEqual([]);
		// The modem has a setting of its own.
		expect(
			stepsToCarry(keys(P1, P2, `${A}@${P2}`), { port: P1, device: A }),
		).toEqual([]);
	});

	test("every key that can be written is a non-empty string with the modem's key first", () => {
		const written = [
			...stepsToFile(keys(P1, `${A}@${P1}`), { port: P1, device: B }),
			...stepsToCarry(keys(P2), { port: P2, device: A }),
		].flatMap((step) =>
			step.do === "keep" || step.do === "point"
				? [step.as]
				: step.do === "file-pointer"
					? [step.key]
					: step.do === "file-port"
						? [step.port]
						: [],
		);
		expect(written.length).toBeGreaterThan(3);
		for (const key of written)
			expect(key).toMatch(/^lnk_[0-9a-f]{16}(\.[0-9a-f]{8}@.*)?$/);
	});
});
