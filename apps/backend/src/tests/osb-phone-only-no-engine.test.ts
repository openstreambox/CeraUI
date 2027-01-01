/*
 * A phone-only box (`engine: none`) has no engine, so one that never answers is
 * its normal state. It settles like any idle box and reports no fault, while a
 * box with an encoder keeps waiting and keeps saying what is wrong.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CerastreamConnectionError } from "@ceralive/cerastream";

import { logger } from "../helpers/logger.ts";
import * as events from "../modules/events/emit.ts";
import { setup } from "../modules/setup.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import {
	initEngineConnection,
	settleEngineReconnect,
	stopEngineReconnect,
} from "../modules/streaming/engine-reconnect.ts";
import {
	engineUnitStopped,
	parseEngineUnitStopped,
} from "../modules/streaming/engine-unit-state.ts";
import { createOtaMarkerOwner } from "../modules/streaming/ota-streaming-marker.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import {
	ENGINE_UNREACHABLE_REVISION,
	getRevisions,
	refreshEngineRevision,
	setEngineVersionProbe,
} from "../modules/system/revisions.ts";

const savedEngine = setup.engine;
beforeEach(() => {
	setup.engine = "none";
});
afterEach(() => {
	setup.engine = savedEngine;
});

/** What `systemctl show` prints for a unit that is not installed, or masked. */
const noProcess = (LoadState: string) =>
	`LoadState=${LoadState}\nActiveState=inactive\nSubState=dead\nMainPID=0\n`;

describe("the engine's unit", () => {
	test.each(["not-found", "masked"])(
		"a %s unit without a process is a stopped engine on a phone-only box alone",
		async (load) => {
			expect(await engineUnitStopped(async () => noProcess(load))).toBe(true);
			setup.engine = "cerastream";
			expect(await engineUnitStopped(async () => noProcess(load))).toBe(false);
		},
	);

	test("a process, an unreadable unit and no answer still prove nothing", async () => {
		for (const show of [
			// Masking a unit does not stop it.
			"LoadState=masked\nActiveState=active\nSubState=running\nMainPID=812\n",
			"LoadState=masked\nActiveState=deactivating\nSubState=stop-sigterm\nMainPID=812\n",
			"LoadState=not-found\nActiveState=active\nSubState=running\nMainPID=812\n",
			noProcess("bad-setting"),
			noProcess("error"),
			"",
		])
			expect(parseEngineUnitStopped(show, true)).toBe(false);
		expect(
			await engineUnitStopped(async () => {
				throw new Error("systemctl unavailable");
			}),
		).toBe(false);
	});
});

describe("a backend restart while a phone sends", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(join(tmpdir(), "phone-only-marker-"));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	/** A restarted backend that finds the line its predecessor left in /run. */
	function restarted() {
		const marker = join(dir, "streaming");
		fs.writeFileSync(marker, "carrying\n");
		const held: Record<string, boolean> = {};
		const owner = createOtaMarkerOwner({
			path: () => marker,
			fs,
			setShutdownProtection: (name, active) => {
				held[name] = active;
				return true;
			},
			quiet: true,
		});
		const session = createStreamSessionOrchestrator({
			initialLiveness: owner.liveness,
			markStreamingForOta: owner.takeEncoder,
			unmarkStreamingForOta: owner.releaseEncoder,
			confirmStreamingForOta: owner.adoptStream,
			awaitsIdleWitness: owner.awaitsIdleWitness,
			engineStopped: () => engineUnitStopped(async () => noProcess("masked")),
			createAttemptId: () => "restart",
			setStreamingStatus: () => undefined,
			getStreamingStatus: () => false,
			stopRuntime: async () => undefined,
			// Nobody listens on the control socket.
			queryRuntime: async () => "unknown",
		});
		return { held, marker, session };
	}

	test("settles at once without an engine, and releases the marker", async () => {
		const box = restarted();
		expect(await box.session.reconcile()).toBe("idle");
		expect(box.session.streamLiveness()).toBe("idle");
		expect(fs.existsSync(box.marker)).toBe(false);
		expect(box.held.encoder).toBe(false);
	});

	test("keeps waiting on a box that should have one", async () => {
		setup.engine = "cerastream";
		const box = restarted();
		expect(await box.session.reconcile()).toBe("reconciling");
		expect(box.session.streamLiveness()).toBe("unknown");
		expect(fs.readFileSync(box.marker, "utf8")).toBe("carrying\n");
	});
});

describe("what a start without an engine reports", () => {
	afterEach(() => {
		stopEngineReconnect();
		clearCapabilitiesCache();
	});

	/** Boot, then one background recheck. */
	async function start() {
		const emit = spyOn(events, "emitEvent").mockImplementation(() => {});
		const warn = spyOn(logger, "warn");
		const rechecks: (() => void)[] = [];
		try {
			await initEngineConnection({
				capabilities: {
					fetchEngineCapabilities: async () => {
						throw new CerastreamConnectionError("no such socket");
					},
				},
				awaitsIdleWitness: () => false,
				setTimer: (fn) => {
					rechecks.push(fn);
					return setTimeout(() => {}, 0);
				},
			});
			rechecks.shift()?.();
			await settleEngineReconnect();
			return {
				events: emit.mock.calls.map(([code]) => code),
				warnings: warn.mock.calls.map(([message]) => String(message)),
				stillChecking: rechecks.length,
			};
		} finally {
			emit.mockRestore();
			warn.mockRestore();
		}
	}

	test("is nothing on a phone-only box, which keeps checking quietly", async () => {
		expect(await start()).toEqual({
			events: [],
			warnings: [],
			stillChecking: 1,
		});
	});

	test("stays a loss and a warning on a box with an encoder", async () => {
		setup.engine = "cerastream";
		const report = await start();
		expect(report.events).toEqual(["engine_lost"]);
		expect(report.warnings).toContain(
			"engine reconnect: engine unreachable at boot; scheduling background reconnect",
		);
		expect(report.stillChecking).toBe(1);
	});
});

describe("the version list", () => {
	afterEach(() => setEngineVersionProbe(null));

	test("names no engine on a phone-only box unless one answers", async () => {
		setEngineVersionProbe(async () => undefined);
		expect(await refreshEngineRevision()).toBeUndefined();
		expect(JSON.stringify(getRevisions())).not.toContain("cerastream");

		setEngineVersionProbe(async () => "2026.7.2");
		expect(await refreshEngineRevision()).toBe("2026.7.2");

		setup.engine = "cerastream";
		setEngineVersionProbe(async () => undefined);
		expect(await refreshEngineRevision()).toBe(ENGINE_UNREACHABLE_REVISION);
	});
});
