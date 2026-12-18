/*
 * The answer to a modem save waits for that save, not for the saves queued
 * behind it.
 *
 * Modem saves run one at a time under the modem lock, and a save that arrives
 * while one runs waits behind it. The answer of the first save used to wait
 * for the queued one as well. A save on an FM350 that cannot register can take
 * minutes, so a dialog whose own save was done could run out of call time
 * while another modem's save ran, and close on the profile echo with its
 * outcome unread.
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
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";

import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
} from "../modules/modems/modem-wire-producer.ts";
import * as modems from "../modules/modems/modems.ts";
import { getModemIds, removeModem } from "../modules/modems/modems-state.ts";
import { refreshMutationBlocks } from "../modules/modems/mutation-blocks.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import { modemUpdateFollowUpQueued } from "../modules/network/state/device-lock.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import { configureModemProcedure } from "../rpc/procedures/modems.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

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

function save(device: string) {
	return call(
		configureModemProcedure,
		{
			device,
			network_type: "4g",
			roaming: false,
			network: "",
			autoconfig: false,
			apn: "internet",
			username: "",
			password: "",
		},
		{ context: makeContext() },
	);
}

function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
	let open: () => void = () => undefined;
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { wait, open };
}

/** Whether the promise settles within a short while. */
async function settles(p: Promise<unknown>): Promise<boolean> {
	return Promise.race([
		p.then(
			() => true,
			() => true,
		),
		Bun.sleep(100).then(() => false),
	]);
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
	expect(check()).toBe(true);
}

describe("modems.configure answers when its own save is done", () => {
	let priorMockMode: string | undefined;
	let priorJournal: string | undefined;
	let scratch: string;

	beforeAll(async () => {
		priorMockMode = process.env.MOCK_MODE;
		priorJournal = process.env.CERALIVE_MODEM_MUTATION_DIR;
		scratch = await mkdtemp(join(tmpdir(), "configure-own-run-"));
		process.env.CERALIVE_MODEM_MUTATION_DIR = scratch;
		process.env.MOCK_MODE = "true";
		// Another test file may leave a journal replay pending in this process.
		resetRecoveryBarrier();
		initMockService("multi-modem-wifi");
		await refreshModemIdPaths();
	});

	afterEach(async () => {
		(
			modems.applyModemConfig as unknown as { mockRestore?: () => void }
		).mockRestore?.();
		// A save that threw leaves its journal entry, and the barrier then
		// refuses every save until a replay: each test starts without one.
		await rm(scratch, { recursive: true, force: true });
		await mkdir(scratch, { recursive: true });
		resetRecoveryBarrier();
		await refreshMutationBlocks();
	});

	afterAll(async () => {
		stopMockService();
		for (const id of getModemIds()) removeModem(id);
		setModemsState({});
		resetModemWireProducer();
		if (priorMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = priorMockMode;
		if (priorJournal === undefined)
			delete process.env.CERALIVE_MODEM_MUTATION_DIR;
		else process.env.CERALIVE_MODEM_MUTATION_DIR = priorJournal;
		await rm(scratch, { recursive: true, force: true });
	});

	test("not when the save on another modem queued behind it is", async () => {
		const first = gate();
		const second = gate();
		const spy = spyOn(modems, "applyModemConfig").mockImplementation(
			async (msg) => {
				await (msg.device === 0 ? first.wait : second.wait);
				return { ok: true, reconnected: false };
			},
		);
		const a = save("0");
		await until(() => spy.mock.calls.length === 1);
		const b = save("1");
		await until(modemUpdateFollowUpQueued);

		first.open();
		expect(await settles(a)).toBe(true);
		expect((await a).success).toBe(true);
		// The queued save runs on, and its own answer waits for it.
		await until(() => spy.mock.calls.length === 2);
		expect(await settles(b)).toBe(false);

		second.open();
		expect((await b).success).toBe(true);
	});

	test("a save that fails is its own caller's failure, not the one before it", async () => {
		const first = gate();
		const spy = spyOn(modems, "applyModemConfig").mockImplementation(
			async (msg) => {
				if (msg.device === 0) {
					await first.wait;
					return { ok: true, reconnected: false };
				}
				throw new Error("the second save broke");
			},
		);
		const a = save("0");
		await until(() => spy.mock.calls.length === 1);
		// Its failure is taken as it comes, whether a refusal or a throw.
		const b = save("1").then(
			(r) => r.success,
			() => false,
		);
		await until(modemUpdateFollowUpQueued);

		first.open();
		expect((await a).success).toBe(true);
		expect(await b).toBe(false);
	});

	test("a save replaced in the queue is answered busy at once, not with the failure of the save that replaced it", async () => {
		const first = gate();
		const spy = spyOn(modems, "applyModemConfig").mockImplementation(
			async (msg) => {
				if (msg.device === 0) {
					await first.wait;
					return { ok: true, reconnected: false };
				}
				throw new Error("the replacing save broke");
			},
		);
		const a = save("0");
		await until(() => spy.mock.calls.length === 1);
		const b = save("1");
		await until(modemUpdateFollowUpQueued);
		const c = save("2").then(
			(r) => r.success,
			() => false,
		);
		// Answered while the first save still holds the lock.
		expect(await settles(b)).toBe(true);
		expect(await b).toEqual({ success: false, error: "device_busy" });

		first.open();
		expect((await a).success).toBe(true);
		expect(await c).toBe(false);
		// The replaced save never ran.
		expect(spy.mock.calls.map(([msg]) => msg.device)).toEqual([0, 2]);
	});
});
