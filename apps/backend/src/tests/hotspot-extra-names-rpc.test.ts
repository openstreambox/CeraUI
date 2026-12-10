/*
 * Extra hotspot names through the COMPOSED router: an image without the
 * capability stores nothing and says so, the mock capability seam stores and
 * reads back names, no response carries a password, and the log export masks
 * the saved passwords. The apply itself is covered beside the module.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";

import { call } from "@orpc/server";

import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import { collectHeldSecrets } from "../modules/device-logs/bundle-data.ts";
import { withDeviceType } from "../modules/system/device-detection.ts";
import { stopHotspotExtraNamesForTest } from "../modules/wifi/hotspot-extra-names.ts";
import { appRouter } from "../rpc/router.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const PASS = "camera-side-secret";

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

const savedEnv = process.env.MOCK_HOTSPOT_EXTRA_NAMES;

afterEach(() => {
	delete getConfig().hotspot_extra_name_passwords;
	stopHotspotExtraNamesForTest();
	if (savedEnv === undefined) delete process.env.MOCK_HOTSPOT_EXTRA_NAMES;
	else process.env.MOCK_HOTSPOT_EXTRA_NAMES = savedEnv;
});

describe("network hotspot extra names: emulated (no mocks)", () => {
	beforeAll(() => {
		stopMockService();
	});

	test("not supported, and nothing is stored", async () => {
		await withDeviceType("emulated", async () => {
			const get = await call(
				appRouter.network.getHotspotExtraNames,
				undefined,
				{
					context: makeContext(),
				},
			);
			expect(get.supported).toBe(false);
			const set = await call(
				appRouter.network.setHotspotExtraNames,
				{ entries: [{ name: "Cam", password: PASS }] },
				{ context: makeContext() },
			);
			expect(set).toEqual({
				saved: false,
				problems: [],
				status: {
					supported: false,
					wpa3: false,
					state: "off",
					names: [],
					wpa3Skipped: false,
				},
			});
			expect(getConfig().hotspot_extra_name_passwords).toBeUndefined();
		});
	});
});

describe("network hotspot extra names: mocks (zero spawns)", () => {
	const savedMockMode = process.env.MOCK_MODE;

	beforeAll(() => {
		process.env.MOCK_MODE = "true";
		initMockService("caps-full");
	});
	afterAll(() => {
		stopMockService();
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
	});

	test("a mock image without the capability reports it absent", async () => {
		delete process.env.MOCK_HOTSPOT_EXTRA_NAMES;
		const get = await call(appRouter.network.getHotspotExtraNames, undefined, {
			context: makeContext(),
		});
		expect(get.supported).toBe(false);
		const set = await call(
			appRouter.network.setHotspotExtraNames,
			{ entries: [{ name: "Cam", password: PASS }] },
			{ context: makeContext() },
		);
		expect(set.saved).toBe(false);
		expect(getConfig().hotspot_extra_name_passwords).toBeUndefined();
	});

	test("with the capability, names are stored and read back without passwords", async () => {
		process.env.MOCK_HOTSPOT_EXTRA_NAMES = "wpa2";
		const set = await call(
			appRouter.network.setHotspotExtraNames,
			{ entries: [{ name: "Cam", password: PASS }] },
			{ context: makeContext() },
		);
		expect(set).toEqual({
			saved: true,
			problems: [],
			status: {
				supported: true,
				wpa3: false,
				state: "waiting",
				names: ["Cam"],
				wpa3Skipped: false,
			},
		});
		expect(getConfig().hotspot_extra_name_passwords).toEqual([
			{ name: "Cam", password: PASS },
		]);
		const get = await call(appRouter.network.getHotspotExtraNames, undefined, {
			context: makeContext(),
		});
		expect(get).toEqual(set.status);
		expect(JSON.stringify([set, get])).not.toContain(PASS);
	});

	test("a left-out password keeps the saved one", async () => {
		process.env.MOCK_HOTSPOT_EXTRA_NAMES = "sae";
		await call(
			appRouter.network.setHotspotExtraNames,
			{ entries: [{ name: "Cam", password: PASS }] },
			{ context: makeContext() },
		);
		const set = await call(
			appRouter.network.setHotspotExtraNames,
			{
				entries: [{ name: "Cam" }, { name: "Other", password: "another-pass" }],
			},
			{ context: makeContext() },
		);
		expect(set.saved).toBe(true);
		expect(set.status.wpa3).toBe(true);
		expect(getConfig().hotspot_extra_name_passwords).toEqual([
			{ name: "Cam", password: PASS },
			{ name: "Other", password: "another-pass" },
		]);
	});

	test("a list with a problem is refused with the field and reason", async () => {
		process.env.MOCK_HOTSPOT_EXTRA_NAMES = "wpa2";
		const set = await call(
			appRouter.network.setHotspotExtraNames,
			{ entries: [{ name: "Cam", password: "short" }] },
			{ context: makeContext() },
		);
		expect(set.saved).toBe(false);
		expect(set.problems).toEqual([
			{ index: 0, field: "password", reason: "password_length" },
		]);
	});
});

describe("log export", () => {
	test("masks every saved extra-name password", () => {
		getConfig().hotspot_extra_name_passwords = [
			{ name: "Cam", password: PASS },
		];
		const held = collectHeldSecrets();
		expect(held.some((secret) => secret.value === PASS)).toBe(true);
	});
});
