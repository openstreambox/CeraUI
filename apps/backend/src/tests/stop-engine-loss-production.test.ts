/**
 * A Stop that finds the engine gone, on the device's own wiring: the real
 * backend, sender ownership and capability cache. Only the engine's wire and
 * the sender process are stubbed.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CerastreamConnectionError } from "@ceraui/cerastream";
import {
	clearCapabilitiesCache,
	getCapabilities,
	invalidateCapabilities,
	MINIMAL_SAFE_CAPABILITIES,
} from "../modules/streaming/capabilities.ts";
import { idleProductionHarness } from "./helpers/stream-idle-production.ts";

const gone = () => new CerastreamConnectionError("gone", undefined, "closed");
const dropped = () => new CerastreamConnectionError("lost", undefined, "lost");

let directory = "";
let h: ReturnType<typeof idleProductionHarness>;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "stop-engine-loss-"));
	clearCapabilitiesCache();
	h = idleProductionHarness(directory);
});
afterEach(async () => {
	await h.dispose();
	clearCapabilitiesCache();
	await rm(directory, { recursive: true, force: true });
});

/** A running stream whose engine can go away and come back. */
async function running() {
	const deps = h.engine.backend["deps"];
	const connect = deps.connect;
	let retirement: Promise<void> | undefined;
	Object.assign(deps, {
		onSessionConnectionLost: () => {
			retirement = h.session.retireLostSession();
		},
		onEngineUnreachable: invalidateCapabilities,
	});
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: MINIMAL_SAFE_CAPABILITIES,
			schemaVersion: "0.30.0",
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
		logger: { info: () => {}, warn: () => {} },
	});
	expect((await h.start()).result).toBe("started");
	return {
		goDown: () => {
			Object.assign(deps, {
				connect: async () => {
					throw gone();
				},
			});
		},
		/** The control connection held for the stream drops, and is retired. */
		dropConnection: async () => {
			h.engine.backend["noteConnectionLoss"](
				h.engine.backend["client"],
				gone(),
				"test",
			);
			await retirement;
		},
		/** Back up; every status subscription is told what the engine runs. */
		comeBack: (
			state: "idle" | "streaming",
			{ thenDrop = false }: { thenDrop?: boolean } = {},
		) => {
			Object.assign(deps, {
				connect: async (...args: Parameters<typeof connect>) => {
					const client = await connect(...args);
					const subscribe = client.subscribeEvents.bind(client);
					client.subscribeEvents = async (params, callback, options) => {
						const subscription = await subscribe(params, callback, options);
						callback({
							type: "status",
							seq: 1,
							state,
							streaming: state === "streaming",
						});
						if (thenDrop) h.engine.clients.at(-1)?.disconnect(dropped());
						return subscription;
					};
					return client;
				},
			});
		},
	};
}

const monitorCheck = () => h.session.reconcileLostSession(() => true);

test("a Stop pressed after the connection was lost settles once the engine is back", async () => {
	const engine = await running();
	engine.goDown();
	await engine.dropConnection();
	expect((await h.session.stop("operator")).result).toBe("stop_failed");

	// Still down: nothing is confirmed, and the check can be repeated.
	await monitorCheck();
	expect(h.view()).toMatchObject({ live: false, liveness: "unknown" });

	engine.comeBack("idle");
	await monitorCheck();
	expect(h.view()).toMatchObject({
		live: false,
		liveness: "idle",
		state: "idle",
	});
});

test("that Stop does not release a device whose engine came back with a stream", async () => {
	const engine = await running();
	engine.goDown();
	await engine.dropConnection();
	expect((await h.session.stop("operator")).result).toBe("stop_failed");

	engine.comeBack("streaming");
	await monitorCheck();
	expect(h.view().liveness).not.toBe("idle");
	expect((await h.start()).result).not.toBe("started");
	expect(h.view().launches).toBe(1);
});

test("a Start whose own read reached the engine does not call it unreachable", async () => {
	const engine = await running();
	engine.goDown();
	expect((await h.session.stop("operator")).result).toBe("stop_failed");
	expect(await h.start()).toMatchObject({
		result: "failed",
		failure: { code: "engine_unreachable" },
	});

	// The engine is back with a stream, before the capabilities were read again.
	engine.comeBack("streaming");
	expect((await h.start()).result).toBe("busy");
	expect(h.view().liveness).not.toBe("idle");
	// Neither does the next press: each one asks the engine again.
	expect((await h.start()).result).toBe("busy");

	// It goes away again, and with it the connection that the read kept open:
	// the earlier answers do not hide that, though only the subscription says so.
	engine.goDown();
	h.engine.clients.at(-1)?.disconnect(dropped());
	expect(await h.start()).toMatchObject({
		result: "failed",
		failure: { code: "engine_unreachable" },
	});

	// Back without the stream, the box is free again.
	engine.comeBack("idle");
	await monitorCheck();
	expect(h.view()).toMatchObject({ live: false, liveness: "idle" });
	expect((await h.start()).result).toBe("started");
});

test("a stream reported on an empty boot is protected when its connection drops", async () => {
	expect(h.view().liveness).toBe("idle");
	h.engine.startExternal(4000);
	const reading = h.session.reconcile();
	await h.engine.probeDeadline;
	h.engine.status(0, true);
	h.engine.clients[0]?.disconnect(dropped());
	await reading;

	expect(existsSync(join(directory, "streaming"))).toBe(true);
	expect(h.view()).toMatchObject({ live: false, liveness: "unknown" });
});

test("a stream whose connection drops as it answers is not adopted", async () => {
	const engine = await running();
	engine.goDown();
	expect((await h.session.stop("operator")).result).toBe("stop_failed");

	// The answer and the loss arrive together, before the read goes on.
	engine.comeBack("streaming", { thenDrop: true });
	await h.start();
	engine.goDown();
	expect(await h.start()).toMatchObject({
		result: "failed",
		failure: { code: "engine_unreachable" },
	});

	engine.comeBack("streaming");
	expect((await h.start()).result).toBe("busy");
	expect(h.view().launches).toBe(1);
});
