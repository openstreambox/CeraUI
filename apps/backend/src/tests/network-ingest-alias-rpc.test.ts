/*
 * Saved ingest URLs through the COMPOSED router: the handler's branch order
 * (mocks, then emulated, then real device) and its refusal of a list that can
 * never be served. The reconcile itself is covered beside the module.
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
import { withDeviceType } from "../modules/system/device-detection.ts";
import { appRouter } from "../rpc/router.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const URL_A = "rtmp://172.20.10.1:1935/live/example-key";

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

afterEach(() => {
	delete getConfig().ingest_saved_urls;
});

describe("network.setSavedIngest handler: emulated (no mocks)", () => {
	beforeAll(() => {
		stopMockService();
	});

	test("nothing is stored", async () => {
		await withDeviceType("emulated", async () => {
			const res = await call(
				appRouter.network.setSavedIngest,
				{ urls: [URL_A] },
				{ context: makeContext() },
			);
			expect(res).toEqual({
				saved: false,
				status: { state: "off", entries: [], zones: [] },
			});
			expect(getConfig().ingest_saved_urls).toBeUndefined();
		});
	});
});

describe("network saved ingest handlers: mocks (zero spawns)", () => {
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

	test("a usable list is stored and read back, nothing is applied", async () => {
		const set = await call(
			appRouter.network.setSavedIngest,
			{ urls: [` ${URL_A} `, ""] },
			{ context: makeContext() },
		);
		expect(set).toEqual({
			saved: true,
			status: {
				state: "unsupported",
				entries: [{ url: URL_A, served: false }],
				zones: [],
			},
		});
		expect(getConfig().ingest_saved_urls).toEqual([URL_A]);
		expect(
			await call(appRouter.network.getSavedIngest, undefined, {
				context: makeContext(),
			}),
		).toEqual(set.status);
	});

	test("an entry that can never be served refuses the whole list", async () => {
		const res = await call(
			appRouter.network.setSavedIngest,
			{ urls: [URL_A, "rtmps://172.20.10.1/live/k"] },
			{ context: makeContext() },
		);
		expect(res.saved).toBe(false);
		expect(res.status.entries).toEqual([
			{ url: "rtmps://172.20.10.1/live/k", served: false, reason: "protocol" },
		]);
		expect(getConfig().ingest_saved_urls).toBeUndefined();
	});

	test("the schema bounds the list before the handler runs", async () => {
		await expect(
			call(
				appRouter.network.setSavedIngest,
				{ urls: Array.from({ length: 5 }, (_, n) => `${URL_A}${n}`) },
				{ context: makeContext() },
			),
		).rejects.toThrow();
	});

	test("an empty list clears the key", async () => {
		getConfig().ingest_saved_urls = [URL_A];
		const res = await call(
			appRouter.network.setSavedIngest,
			{ urls: [] },
			{ context: makeContext() },
		);
		expect(res).toEqual({
			saved: true,
			status: { state: "off", entries: [], zones: [] },
		});
		expect("ingest_saved_urls" in getConfig()).toBe(false);
	});
});
