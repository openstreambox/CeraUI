import { describe, expect, test } from "bun:test";
import { MODEM_IFACE, type UsbDeviceSnapshot } from "@ceralive/modem-control";
import {
	type DbusTransport,
	type MethodCall,
	variant,
} from "@ceralive/modem-control/transport";

import { modemRestartDevice } from "../modules/modems/modem-restart-device.ts";

const KEY = "platform-usb3-usb-0:1";
const PORT = "/sys/devices/mock/usb3/3-1";
const OBJECT = "/org/freedesktop/ModemManager1/Modem/4";
const INITIAL = "boot:3:8";
const TARGET = { id: 4, stableKey: KEY, family: "dw5821e" } as const;
const ANCHOR = {
	stableKey: KEY,
	unitLinkId: "unit-1",
	generation: INITIAL,
	endpoint: `:1.8${OBJECT}`,
};

const MODEM: UsbDeviceSnapshot = {
	physicalUid: KEY,
	sysfsPath: PORT,
	vendorId: "413c",
	productId: "81d7",
	bDeviceClass: 0,
	interfaces: [
		{
			interfaceClass: 2,
			interfaceSubClass: 14,
			interfaceProtocol: 0,
			driver: "cdc_mbim",
		},
	],
};

function harness(
	options: {
		device?: UsbDeviceSnapshot;
		owner?: () => string;
		generation?: () => string;
		object?: string;
		path?: string;
		revision?: string;
		unit?: () => string | undefined;
		busError?: Error;
	} = {},
) {
	const calls: MethodCall[] = [];
	const transport: DbusTransport = {
		connect: async () => {},
		disconnect: async () => {},
		isConnected: () => true,
		on: () => {},
		off: () => {},
		subscribeSignal: async () => ({ unsubscribe: async () => {} }),
		subscriptionCount: () => 0,
		callMethod: async (method) => {
			calls.push(method);
			switch (method.member) {
				case "GetNameOwner":
					return { signature: "s", body: [options.owner?.() ?? ":1.8"] };
				case "GetManagedObjects":
					if (options.busError) throw options.busError;
					return {
						signature: "a{oa{sa{sv}}}",
						body: [
							[
								[
									options.object ?? OBJECT,
									[
										[
											MODEM_IFACE,
											[
												["Device", variant("s", options.path ?? PORT)],
												["Model", variant("s", "DW5821e Snapdragon X20 LTE")],
												[
													"Revision",
													variant(
														"s",
														options.revision ?? "T77W968.F1.0.0.5.2.GC.013",
													),
												],
												["State", variant("i", 8)],
												["Ports", variant("a(su)", [["wwan0", 2]])],
											],
										],
									],
								],
							],
						],
					};
				case "Reset":
					return { signature: "", body: [] };
				default:
					throw new Error(`Unexpected method ${method.member}`);
			}
		},
	};
	const device = modemRestartDevice({
		transport: () => transport,
		enumerate: async () => [options.device ?? MODEM],
		generation: async () => options.generation?.() ?? INITIAL,
		unit: async () => (options.unit ? options.unit() : "unit-1"),
	});
	const signal = new AbortController().signal;
	return {
		dispatch: () => device.dispatch(TARGET, () => undefined, signal),
		observe: () => device.observe(ANCHOR, signal),
		resets: () => calls.filter(({ member }) => member === "Reset"),
	};
}

describe("verified ModemManager Restart modem transport", () => {
	test("dispatch is addressed to the verified unique owner and object", async () => {
		const h = harness();
		expect(await h.dispatch()).toEqual({ kind: "sent", result: "accepted" });
		expect(h.resets()).toEqual([
			expect.objectContaining({
				destination: ":1.8",
				path: OBJECT,
				interface: MODEM_IFACE,
			}),
		]);
	});

	test("a reused index pointing to another port is refused before Reset", async () => {
		const h = harness({ path: "/sys/devices/mock/usb3/3-2" });
		expect(await h.dispatch()).toEqual({
			kind: "refused",
			refusal: "stale_target",
		});
		expect(h.resets()).toEqual([]);
	});

	test("a daemon replacement or USB generation change cannot redirect Reset", async () => {
		let ownerReads = 0;
		const ownerChange = harness({
			owner: () => (ownerReads++ === 0 ? ":1.8" : ":1.9"),
		});
		let generationReads = 0;
		const generationChange = harness({
			generation: () => (generationReads++ === 0 ? INITIAL : "boot:3:9"),
		});
		for (const h of [ownerChange, generationChange]) {
			expect(await h.dispatch()).toEqual({
				kind: "refused",
				refusal: "stale_target",
			});
			expect(h.resets()).toEqual([]);
		}
	});

	test("a missing or shared unit identity cannot authorize Reset", async () => {
		const h = harness({ unit: () => undefined });
		expect(await h.dispatch()).toEqual({
			kind: "refused",
			refusal: "unit_identity_unproven",
		});
		expect(h.resets()).toEqual([]);
	});

	test("a named model with another USB ID, composition or firmware is refused", async () => {
		for (const h of [
			harness({ device: { ...MODEM, productId: "81d6" } }),
			harness({ device: { ...MODEM, interfaces: [] } }),
			harness({ revision: "T77W968.F1.0.0.4.7.GC.011" }),
		]) {
			expect(await h.dispatch()).toEqual({
				kind: "refused",
				refusal: "not_qualified",
			});
			expect(h.resets()).toEqual([]);
		}
	});

	test("a new USB generation can register even if a different daemon reused the index", async () => {
		const h = harness({ owner: () => ":1.9", generation: () => "boot:4:2" });
		expect(await h.observe()).toEqual({
			kind: "present",
			id: 4,
			connection: "registered",
			generation: "boot:4:2",
		});
	});

	test("a replacement unit or a stale MM object cannot confirm registration", async () => {
		const replacement = harness({ unit: () => "unit-2" });
		expect(await replacement.observe()).toEqual({ kind: "absent" });
		const stale = harness({ generation: () => "boot:3:9" });
		expect(await stale.observe()).toEqual({ kind: "unknown" });
	});
});
