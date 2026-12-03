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

function modemDatabase(ifname: string, usbInterfaces: string, port = "1") {
	const key = `platform-test-usb-0:${port}`;
	return [
		`P: /devices/test-usb/1-${port}`,
		"E: DEVTYPE=usb_device",
		"E: ID_VENDOR_ID=2c7c",
		"E: ID_MODEL_ID=0800",
		`E: ID_PATH=${key}`,
		`E: ID_USB_INTERFACES=:${usbInterfaces}:`,
		"",
		`P: /devices/test-usb/1-${port}/1-${port}:1.0/net/${ifname}`,
		"E: SUBSYSTEM=net",
		`E: INTERFACE=${ifname}`,
		`E: ID_PATH=${key}:1.0`,
	].join("\n");
}

function useUdevFixtureForDefaultEnumerator(
	readUdevDatabase: () => Promise<string>,
) {
	spyOn(modemControl, "createUsbEnumerator").mockRestore();
	const createEnumerator = modemControl.createUsbEnumerator;
	spyOn(modemControl, "createUsbEnumerator").mockImplementation((deps) =>
		createEnumerator({
			readUdevDatabase: deps?.readUdevDatabase ?? readUdevDatabase,
		}),
	);
}

test("one census per refresh feeds both the net and USB parsers", async () => {
	const key = "platform-test-usb-0:1";
	const database = modemDatabase;
	let stdout = database("wwan0", "ff0000");
	let exitCode = 0;
	const census = mock(async () => ({ exitCode, stdout, stderr: "" }));

	// Route both the bounded reader and the library's default reader to the
	// same counted fixture. An explicit reader still goes to the real parser.
	spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(census);
	useUdevFixtureForDefaultEnumerator(async () => {
		const result = await census();
		if (result.exitCode !== 0) throw new Error("udev unavailable");
		return result.stdout;
	});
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

const hubQmi = modemDatabase("wwan0", "ff0000", "1.1");
const hubMbim = modemDatabase("wwan1", "020e00", "1.2");
const hubBoth = `${hubQmi}\n\n${hubMbim}`;
const mbimKey = "platform-test-usb-0:1.2";

test("a zero-exit census with an interrupted stdout pipe retains both maps", async () => {
	const encoder = new TextEncoder();
	let complete = true;
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		const data = encoder.encode(complete ? hubBoth : hubQmi);
		let sent = false;
		const stdout = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (!sent) {
					sent = true;
					controller.enqueue(data);
				} else if (complete) {
					controller.close();
				} else {
					controller.error(new Error("stdout interrupted"));
				}
			},
		});
		return {
			stdout,
			stderr: new Response("").body,
			exited: Promise.resolve(0),
			exitCode: 0,
			signalCode: null,
		} as ReturnType<typeof Bun.spawn>;
	});
	resetModemWireProducer();

	try {
		await refreshModemIdPaths();
		expect(getModemIdPath("wwan1")).toBe(`${mbimKey}:1.0`);
		expect(modemUsbModeForStableKey(mbimKey)).toBe("mbim");

		complete = false;
		await refreshModemIdPaths();
		expect(spawn).toHaveBeenCalledTimes(2);
		expect(getModemIdPath("wwan0")).toBe("platform-test-usb-0:1.1:1.0");
		expect(modemUsbModeForStableKey("platform-test-usb-0:1.1")).toBe("qmi");
		expect(getModemIdPath("wwan1")).toBe(`${mbimKey}:1.0`);
		expect(modemUsbModeForStableKey(mbimKey)).toBe("mbim");
	} finally {
		resetModemWireProducer();
	}
});

test("both modem maps agree when a device arrives or leaves after the shared capture", async () => {
	let database = hubQmi;
	let afterCapture = hubBoth;
	spyOn(spawnPolicy, "spawnWithTimeout").mockImplementation(async () => {
		const stdout = database;
		database = afterCapture;
		return { stdout, exitCode: 0, stderr: "" };
	});
	useUdevFixtureForDefaultEnumerator(async () => database);
	resetModemWireProducer();

	try {
		await refreshModemIdPaths(); // The second modem arrives after capture.
		expect(getModemIdPath("wwan1")).toBeUndefined();
		expect(modemUsbModeForStableKey(mbimKey)).toBeUndefined();

		afterCapture = hubQmi;
		await refreshModemIdPaths(); // It leaves after the next capture.
		const qmi = deriveModemStableKey(getModemIdPath("wwan0"));
		const mbim = deriveModemStableKey(getModemIdPath("wwan1"));
		expect(qmi).toBe("platform-test-usb-0:1.1");
		expect(mbim).toBe(mbimKey);
		expect(modemUsbModeForStableKey(qmi)).toBe("qmi");
		expect(modemUsbModeForStableKey(mbim)).toBe("mbim");

		await refreshModemIdPaths();
		expect(getModemIdPath("wwan1")).toBeUndefined();
		expect(modemUsbModeForStableKey(mbimKey)).toBeUndefined();
		expect(modemUsbModeForStableKey(qmi)).toBe("qmi");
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
