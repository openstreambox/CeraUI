/*
 * Saved ingest URLs through the COMPOSED router: the handler's branch order
 * (mocks, then emulated, then real device) and its refusal of a list that can
 * never be served. Also the wiring around the module: the ingest toggle and
 * the boot ladder ask for a reconcile, and the log export masks the saved
 * paths. The reconcile itself is covered beside the module.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	spyOn,
	test,
} from "bun:test";

import { call } from "@orpc/server";

import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import { collectHeldSecrets } from "../modules/device-logs/bundle-data.ts";
import { buildRedactor } from "../modules/device-logs/redaction.ts";
import * as alias from "../modules/network/network-ingest-alias.ts";
import * as control from "../modules/network/network-ingest-control.ts";
import * as capabilities from "../modules/system/board-capabilities.ts";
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
	delete getConfig().saved_ingest_key_urls;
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
			expect(getConfig().saved_ingest_key_urls).toBeUndefined();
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
		expect(getConfig().saved_ingest_key_urls).toEqual([URL_A]);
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
		expect(getConfig().saved_ingest_key_urls).toBeUndefined();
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
		getConfig().saved_ingest_key_urls = [URL_A];
		const res = await call(
			appRouter.network.setSavedIngest,
			{ urls: [] },
			{ context: makeContext() },
		);
		expect(res).toEqual({
			saved: true,
			status: { state: "off", entries: [], zones: [] },
		});
		expect("saved_ingest_key_urls" in getConfig()).toBe(false);
	});
});

describe("the ingest toggle on a device", () => {
	beforeAll(() => {
		stopMockService();
	});

	test("a saved URL is reconciled after its protocol is switched", async () => {
		const order: string[] = [];
		const capability = spyOn(capabilities, "hasCapability").mockResolvedValue(
			true,
		);
		const toggle = spyOn(control, "setIngestEnabled").mockImplementation(
			async (protocol, enabled) => {
				order.push("toggle");
				return { success: true, applied: { protocol, enabled } };
			},
		);
		const reconcile = spyOn(
			alias,
			"requestIngestAliasReconcile",
		).mockImplementation(async () => {
			order.push("reconcile");
		});
		try {
			const res = await call(
				appRouter.network.setIngestEnabled,
				{ protocol: "rtmp", enabled: false },
				{ context: makeContext() },
			);
			expect(res).toEqual({
				success: true,
				applied: { protocol: "rtmp", enabled: false },
			});
			expect(order).toEqual(["toggle", "reconcile"]);
			expect(reconcile).toHaveBeenCalledTimes(1);
		} finally {
			reconcile.mockRestore();
			toggle.mockRestore();
			capability.mockRestore();
		}
	});
});

test("the boot ladder starts the saved ingest reconcile, never on the critical path", async () => {
	// `main.ts` binds servers at import, so its wiring is pinned from source.
	const source = await Bun.file(new URL("../main.ts", import.meta.url)).text();
	expect(source).toContain(
		'void guardNonCritical("ingest-alias", initIngestAlias);',
	);
	expect(source).not.toContain("await initIngestAlias");
});

describe("log export", () => {
	test("the saved paths are held, so a gateway line naming one is masked", () => {
		getConfig().saved_ingest_key_urls = [
			URL_A,
			"srt://172.20.10.1:4001?streamid=publish:app/second-key",
		];
		const held = collectHeldSecrets();
		expect(held).toEqual(
			expect.arrayContaining([
				{ kind: "saved_ingest", value: "live/example-key" },
				{ kind: "saved_ingest", value: "app/second-key" },
			]),
		);
		const redactor = buildRedactor(held);
		const line =
			"[RTMP] [conn 10.42.0.7:50112] is publishing to path 'live/example-key', 2 tracks";
		const masked = redactor.known(line);
		expect(masked.text).not.toContain("example-key");
		expect(masked.text).toContain("[REDACTED:saved_ingest]");
		expect(
			redactor.known("srt://127.0.0.1:4001?streamid=publish:app/second-key")
				.text,
		).not.toContain("second-key");

		delete getConfig().saved_ingest_key_urls;
		expect(
			collectHeldSecrets().filter((secret) => secret.kind === "saved_ingest"),
		).toEqual([]);
	});

	test("a one-word saved path is not held, so it cannot match a bundle's own names", () => {
		getConfig().saved_ingest_key_urls = [
			"rtmp://172.20.10.1/live",
			"srt://172.20.10.1:4001?streamid=publish:support",
			"rtmp://172.20.10.1/publish/live",
			URL_A,
		];
		const held = collectHeldSecrets().filter(
			(secret) => secret.kind === "saved_ingest",
		);
		expect(held).toEqual([{ kind: "saved_ingest", value: "live/example-key" }]);
		const redactor = buildRedactor(collectHeldSecrets());
		// The export checks its own file names against the held values and
		// stops on a match.
		expect(() =>
			redactor.structured("ceralive-support-20260101T000000Z.tar.gz"),
		).not.toThrow();
		expect(
			redactor.known("ceralive-rtmp-gateway.service: publish/live is ready")
				.text,
		).toBe("ceralive-rtmp-gateway.service: publish/live is ready");
	});
});
