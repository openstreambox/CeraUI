import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as modemControl from "@ceralive/modem-control";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import * as spawnPolicy from "../helpers/spawn-policy.ts";
import {
	modemUsbModeForStableKey,
	refreshModemUsbModes,
	resetModemUsbModes,
} from "../modules/modems/modem-usb-mode-source.ts";
import {
	getModemIdPath,
	refreshModemIdPaths,
	resetModemWireProducer,
} from "../modules/modems/modem-wire-producer.ts";
import {
	defaultMutationBlockDeps,
	PRESENCE_UNKNOWN,
} from "../modules/modems/mutation-blocks.ts";
import { captureModemState } from "../modules/modems/mutation-rollback.ts";

afterEach(() => {
	resetModemUsbModes();
	mock.restore();
});

test("default modem enumeration never reads host devices, including after reader reset", async () => {
	// Given: no test owns a host command or a USB fixture.
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		throw new Error("unexpected host enumeration");
	});
	resetModemUsbModes();

	// When: both implicit CeraUI readers and the package factory enumerate.
	await refreshModemUsbModes();
	const present = await defaultMutationBlockDeps.presentStableKeys();
	const devices = await modemControl.createUsbEnumerator().enumerate();
	const explicitDefaults = await modemControl
		.createUsbEnumerator({})
		.enumerate();

	// Then: an empty fixture, not host identity or an unreadable-bus sentinel.
	expect(present).toEqual(new Set());
	expect(present).not.toBe(PRESENCE_UNKNOWN);
	expect(devices).toEqual([]);
	expect(explicitDefaults).toEqual([]);
	expect(spawn).not.toHaveBeenCalled();
});

test("an explicit USB database reader retains the real enumerator parser", async () => {
	// Given: an identity deliberately different from an empty host fixture.
	const database = [
		"P: /devices/test-usb/1-1",
		"E: DEVTYPE=usb_device",
		"E: ID_VENDOR_ID=2c7c",
		"E: ID_MODEL_ID=0800",
		"E: ID_PATH=platform-test-usb-0:1",
		"E: ID_USB_INTERFACES=:ff0000:",
	].join("\n");
	const reader = mock(async () => database);
	const spawn = spyOn(Bun, "spawn");

	// When: the caller opts into fixture-owned input through the published seam.
	const devices = await modemControl
		.createUsbEnumerator({
			readUdevDatabase: reader,
		})
		.enumerate();

	// Then: the parser keeps the supplied identity, rather than substituting [].
	expect(devices).toHaveLength(1);
	expect(devices[0]?.physicalUid).toBe("platform-test-usb-0:1");
	expect(devices[0]?.vendorId).toBe("2c7c");
	expect(reader).toHaveBeenCalledTimes(1);
	expect(spawn).not.toHaveBeenCalled();
});

test("one census per refresh feeds both the net and USB parsers", async () => {
	const key = "platform-test-usb-0:1";
	const database = (ifname: string, usbInterfaces: string) =>
		[
			"P: /devices/test-usb/1-1",
			"E: DEVTYPE=usb_device",
			"E: ID_VENDOR_ID=2c7c",
			"E: ID_MODEL_ID=0800",
			`E: ID_PATH=${key}`,
			`E: ID_USB_INTERFACES=:${usbInterfaces}:`,
			"",
			`P: /devices/test-usb/1-1/1-1:1.0/net/${ifname}`,
			"E: SUBSYSTEM=net",
			`E: INTERFACE=${ifname}`,
			`E: ID_PATH=${key}:1.0`,
		].join("\n");
	let stdout = database("wwan0", "ff0000");
	let exitCode = 0;
	const census = mock(async () => ({ exitCode, stdout, stderr: "" }));

	// Route both the bounded reader and the library's default reader to the
	// same counted fixture. An explicit reader still goes to the real parser.
	spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(census);
	spyOn(modemControl, "createUsbEnumerator").mockRestore();
	const createEnumerator = modemControl.createUsbEnumerator;
	spyOn(modemControl, "createUsbEnumerator").mockImplementation((deps) =>
		createEnumerator({
			readUdevDatabase:
				deps?.readUdevDatabase ??
				(async () => {
					const result = await census();
					if (result.exitCode !== 0) throw new Error("udev unavailable");
					return result.stdout;
				}),
		}),
	);
	resetModemWireProducer();

	try {
		await refreshModemIdPaths();
		expect(census).toHaveBeenCalledTimes(1);
		expect(getModemIdPath("wwan0")).toBe(`${key}:1.0`);
		expect(
			modemUsbModeForStableKey(deriveModemStableKey(getModemIdPath("wwan0"))),
		).toBe("qmi");

		stdout = database("wwan1", "020e00");
		await refreshModemIdPaths();
		expect(census).toHaveBeenCalledTimes(2);
		expect(getModemIdPath("wwan0")).toBeUndefined();
		expect(getModemIdPath("wwan1")).toBe(`${key}:1.0`);
		expect(
			modemUsbModeForStableKey(deriveModemStableKey(getModemIdPath("wwan1"))),
		).toBe("mbim");

		exitCode = 1;
		await refreshModemIdPaths();
		expect(census).toHaveBeenCalledTimes(3);
		expect(getModemIdPath("wwan1")).toBe(`${key}:1.0`);
		expect(modemUsbModeForStableKey(key)).toBe("mbim");

		exitCode = 0;
		const replacementKey = "platform-test-usb-0:2";
		stdout = database("wwan2", "ff0000").replaceAll(key, replacementKey);
		expect(await defaultMutationBlockDeps.presentStableKeys()).toEqual(
			new Set([replacementKey]),
		);
		expect(census).toHaveBeenCalledTimes(4);
		expect(modemUsbModeForStableKey(key)).toBe("mbim");
	} finally {
		resetModemWireProducer();
	}
});

test("journal capture and block publication distinguish a missing USB inventory from an absent modem", async () => {
	spyOn(modemControl, "createUsbEnumerator").mockRestore();
	spyOn(Bun, "spawn").mockImplementation(() => {
		throw new Error("unexpected unbounded host enumeration");
	});
	const reader = spyOn(spawnPolicy, "spawnWithTimeout").mockResolvedValue({
		exitCode: 0,
		stdout: "",
		stderr: "",
	});
	await expect(captureModemState("usb:missing")).rejects.toThrow(
		"udev export has no USB device records",
	);
	expect(await defaultMutationBlockDeps.presentStableKeys()).toBe(
		PRESENCE_UNKNOWN,
	);

	reader.mockResolvedValue({
		exitCode: 0,
		stdout: "P: /devices/usb1\nE: DEVTYPE=usb_device\n",
		stderr: "",
	});
	expect(await captureModemState("usb:missing")).toBeUndefined();
	expect(await defaultMutationBlockDeps.presentStableKeys()).not.toBe(
		PRESENCE_UNKNOWN,
	);
});
