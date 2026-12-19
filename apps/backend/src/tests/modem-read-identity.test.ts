/**
 * What a fresh mmcli read says about the modem a registry row was made for.
 *
 * The status poll re-registers an index when a read names another modem
 * (modemReadNamesAnotherModem). A save is stricter: it writes only when the
 * read confirms the modem (modemReadConfirmsModem), so a read that names
 * neither the device identifier nor the network interface stops it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	type ModemId,
	type ModemInfo,
	mmcliParseSep,
} from "../modules/modems/mmcli.ts";
import {
	modemReadConfirmsModem,
	modemReadNamesAnotherModem,
} from "../modules/modems/modem-registration.ts";
import { rememberModemDeviceId } from "../modules/modems/modems-state.ts";

const ID: ModemId = 7;
const ROW = { ifname: "wwan0" };

function read(
	deviceId: string | undefined,
	ifname: string | undefined,
): ModemInfo {
	const ports = ifname
		? ["cdc-wdm0 (mbim)", `${ifname} (net)`]
		: ["cdc-wdm0 (mbim)"];
	return mmcliParseSep(
		[
			...(deviceId ? [`modem.generic.device-identifier : ${deviceId}`] : []),
			`modem.generic.ports.length : ${ports.length}`,
			...ports.map((p, n) => `modem.generic.ports.value[${n + 1}] : ${p}`),
		].join("\n"),
	) as unknown as ModemInfo;
}

afterEach(() => rememberModemDeviceId(ID, undefined));

describe("which read names another modem", () => {
	test("the same identifier and interface name the same modem", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", "wwan0"))).toBe(
			false,
		);
	});

	test("another identifier names another modem, on the same interface name", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan0"))).toBe(
			true,
		);
	});

	test("another interface names another modem of the same build", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", "wwan1"))).toBe(
			true,
		);
	});

	test("a row without a noted identifier goes by the interface", () => {
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan0"))).toBe(
			false,
		);
		expect(modemReadNamesAnotherModem(ID, ROW, read("bbbb", "wwan1"))).toBe(
			true,
		);
	});

	test("a read without a network port says nothing about the interface", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadNamesAnotherModem(ID, ROW, read("aaaa", undefined))).toBe(
			false,
		);
	});
});

describe("which read confirms the modem for a save", () => {
	test("the noted identifier with the row's interface confirms it", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadConfirmsModem(ID, ROW, read("aaaa", "wwan0"))).toBe(true);
	});

	test("the noted identifier alone does not, while the row knows its interface", () => {
		// Two modems of one build can share an identifier.
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadConfirmsModem(ID, ROW, read("aaaa", undefined))).toBe(
			false,
		);
	});

	test("the noted identifier confirms a row registered without an interface", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(
			modemReadConfirmsModem(ID, { ifname: "" }, read("aaaa", undefined)),
		).toBe(true);
	});

	test("another identifier or interface does not", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadConfirmsModem(ID, ROW, read("bbbb", "wwan0"))).toBe(false);
		expect(modemReadConfirmsModem(ID, ROW, read("aaaa", "wwan1"))).toBe(false);
	});

	test("a read without an identifier does not, when one is noted", () => {
		rememberModemDeviceId(ID, "aaaa");
		expect(modemReadConfirmsModem(ID, ROW, read(undefined, "wwan0"))).toBe(
			false,
		);
	});

	test("without a noted identifier the interface decides", () => {
		expect(modemReadConfirmsModem(ID, ROW, read("bbbb", "wwan0"))).toBe(true);
		expect(modemReadConfirmsModem(ID, ROW, read("bbbb", "wwan1"))).toBe(false);
	});

	test("a read that names neither does not", () => {
		expect(modemReadConfirmsModem(ID, ROW, read(undefined, undefined))).toBe(
			false,
		);
		expect(
			modemReadConfirmsModem(ID, { ifname: "" }, read("bbbb", undefined)),
		).toBe(false);
	});
});
