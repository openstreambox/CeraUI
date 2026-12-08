import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as carrier from "../modules/modems/automatic-carrier-profile.ts";
import * as preparation from "../modules/modems/cellular-preparation.ts";
import * as bearer from "../modules/modems/dead-bearer-recovery.ts";
import * as activation from "../modules/modems/modem-ready-activation.ts";
import * as health from "../modules/modems/modem-status.ts";
import {
	runModemStatusPoll,
	setModemPresenceDepsForTest,
} from "../modules/modems/modem-update-loop.ts";
import * as returns from "../modules/modems/mutation-blocks.ts";
import * as radio from "../modules/modems/radio-health-runtime.ts";
import * as usbSpeed from "../modules/modems/usb-speed-preparation.ts";
import { isStreamSessionUnconfirmed } from "../modules/streaming/stream-liveness.ts";
import {
	isStreamReconcileHoldReleased,
	releaseStreamReconcileHold,
	setStreamReconcileHoldReleasedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";

// What acts on stream state and therefore waits on the stream reconcile hold.
const HELD = [
	"held:update-bootstrap",
	"held:wifi-mode-restore",
	"held:ethernet-roles",
	"held:modem-journal-replay",
	"held:modem-follow-ups",
] as const;

// What only reads and publishes which links exist, and so runs alongside.
const OBSERVED = [
	"observe:routes",
	"observe:netif",
	"observe:monitor",
	"observe:wifi",
	"observe:cellular-stack",
	"observe:modem-loop",
	"observe:modem-poll",
] as const;

const GUARD_RECORDS: Record<string, string> = {
	"host-route-preference": "observe:routes",
	"cellular-stack": "observe:cellular-stack",
	"update-bootstrap": "held:update-bootstrap",
	"ethernet-roles": "held:ethernet-roles",
	"modem-mutation-recovery": "held:modem-journal-replay",
};

type Step = () => void | Promise<void>;
interface BootScript {
	engine?: Step;
	reconcile?: Step;
	cellularStack?: Step;
	netif?: Step;
}

let calls: string[];
let restore: Array<() => void>;

beforeEach(() => {
	calls = [];
	setStreamReconcileHoldReleasedForTest(false);
	setModemPresenceDepsForTest({ listModems: async () => [] });
	const followUp = () => {
		calls.push("held:modem-follow-ups");
	};
	const spies = [
		spyOn(usbSpeed, "runUsbSpeedPreparation").mockImplementation(async () => {
			followUp();
			return [];
		}),
		spyOn(carrier, "runAutomaticCarrierProfiles").mockImplementation(
			async () => {
				followUp();
				return [];
			},
		),
		spyOn(preparation, "runCellularPreparation").mockImplementation(async () =>
			followUp(),
		),
		spyOn(activation, "runModemReadyActivations").mockImplementation(
			async () => {
				followUp();
				return [];
			},
		),
		spyOn(bearer, "runDeadBearerRecovery").mockImplementation(async () => {
			followUp();
			return [];
		}),
		spyOn(radio, "refreshRadioHealth").mockImplementation(async () =>
			followUp(),
		),
		spyOn(health, "broadcastRadioHealth").mockImplementation(followUp),
		spyOn(returns, "reconcileReturnedMutationBlocks").mockImplementation(
			async () => followUp(),
		),
	];
	restore = spies.map((spy) => () => spy.mockRestore());
});

afterEach(() => {
	for (const undo of restore) undo();
	setModemPresenceDepsForTest(null);
	setStreamReconcileHoldReleasedForTest(true);
});

const held = () => calls.filter((call) => call.startsWith("held:"));
const heldKinds = () => [...new Set(held())].sort();
const position = (call: string) => calls.indexOf(call);

describe("the stream reconcile hold at boot", () => {
	test("none of the five runs before the reconcile has returned, with network observation already done", async () => {
		const engine = Promise.withResolvers<void>();
		const reconcile = Promise.withResolvers<void>();
		const boot = executeMainBoot({
			engine: () => engine.promise,
			reconcile: () => reconcile.promise,
		});
		let failure: unknown;
		boot.finished.catch((error: unknown) => {
			failure = error;
		});
		try {
			// The engine has been asked and does not answer; a modem poll fell
			// inside that wait.
			await boot.reached("engine:asked");
			await boot.reached("observe:modem-poll");
			expect(calls).toEqual(expect.arrayContaining([...OBSERVED]));
			expect(held()).toEqual([]);
			expect(isStreamReconcileHoldReleased()).toBe(false);
			expect(isStreamSessionUnconfirmed()).toBe(true);
			expect(position("observe:routes")).toBeLessThan(position("engine:asked"));

			// The engine answered; the session is still being reconciled.
			engine.resolve();
			await boot.reached("reconcile:asked");
			await runModemStatusPoll();
			expect(held()).toEqual([]);
			expect(isStreamReconcileHoldReleased()).toBe(false);
			expect(isStreamSessionUnconfirmed()).toBe(true);

			reconcile.resolve();
			await boot.finished;
			await runModemStatusPoll();
			expect(failure).toBeUndefined();
			expect(isStreamReconcileHoldReleased()).toBe(true);
			expect(isStreamSessionUnconfirmed()).toBe(false);
			expect(heldKinds()).toEqual([...HELD].sort());
			expect(position("reconcile:noted")).toBeLessThan(
				position("hold:released"),
			);
			for (const step of HELD)
				expect(position(step)).toBeGreaterThan(position("hold:released"));
		} finally {
			engine.resolve();
			reconcile.resolve();
			await boot.finished.catch(() => {});
		}
	});

	test("a thrown reconcile releases the hold without calling the session reconciled", async () => {
		const reconcile = Promise.withResolvers<void>();
		const boot = executeMainBoot({ reconcile: () => reconcile.promise });
		try {
			await boot.reached("reconcile:asked");
			await boot.reached("observe:modem-poll");
			expect(held()).toEqual([]);

			reconcile.reject(new Error("engine closed the connection"));
			await boot.finished;
			await runModemStatusPoll();
			expect(calls).not.toContain("reconcile:noted");
			expect(isStreamReconcileHoldReleased()).toBe(true);
			expect(heldKinds()).toEqual([...HELD].sort());
			for (const step of HELD)
				expect(position(step)).toBeGreaterThan(position("hold:released"));
		} finally {
			reconcile.resolve();
			await boot.finished.catch(() => {});
		}
	});

	test("with no engine to wait for, observation still starts first and the five follow the release", async () => {
		const boot = executeMainBoot({
			engine: () => {
				throw new Error("connect ENOENT");
			},
		});
		await boot.finished;
		await runModemStatusPoll();
		expect(position("observe:routes")).toBeLessThan(position("engine:asked"));
		expect(calls).toEqual(expect.arrayContaining([...OBSERVED]));
		expect(heldKinds()).toEqual([...HELD].sort());
		for (const step of HELD)
			expect(position(step)).toBeGreaterThan(position("hold:released"));
	});

	test("a network step slower than the engine keeps the restore, the role reconcile and the journal replay behind the modem roster", async () => {
		const stack = Promise.withResolvers<void>();
		const boot = executeMainBoot({ cellularStack: () => stack.promise });
		try {
			// The reconcile has returned; observation is still at the cellular stack.
			await boot.reached("held:update-bootstrap");
			expect(isStreamReconcileHoldReleased()).toBe(true);
			expect(calls).toContain("observe:cellular-stack");
			expect(calls).not.toContain("observe:modem-loop");
			expect(heldKinds()).toEqual(["held:update-bootstrap"]);

			stack.resolve();
			await boot.finished;
			for (const step of [
				"held:wifi-mode-restore",
				"held:ethernet-roles",
				"held:modem-journal-replay",
			])
				expect(position(step)).toBeGreaterThan(position("observe:modem-loop"));
		} finally {
			stack.resolve();
			await boot.finished.catch(() => {});
		}
	});

	test("an unguarded failure in network observation still ends boot, after the engine has been asked", async () => {
		const boot = executeMainBoot({
			netif: () => {
				throw new Error("netif monitoring failed");
			},
		});
		await expect(boot.finished).rejects.toThrow("netif monitoring failed");
		expect(calls).toContain("reconcile:noted");
		expect(calls).toContain("held:update-bootstrap");
		expect(calls).not.toContain("held:wifi-mode-restore");
		expect(calls).not.toContain("held:modem-journal-replay");
	});
});

function executeMainBoot(script: BootScript): {
	finished: Promise<void>;
	reached: (call: string) => Promise<void>;
} {
	const waiting = new Map<string, PromiseWithResolvers<void>>();
	const record = (call: string) => {
		calls.push(call);
		waiting.get(call)?.resolve();
	};
	const reached = (call: string): Promise<void> => {
		if (calls.includes(call)) return Promise.resolve();
		const pending = waiting.get(call) ?? Promise.withResolvers<void>();
		waiting.set(call, pending);
		return pending.promise;
	};

	const source = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
	const parsed = ts.createSourceFile(
		"main.ts",
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	// Unrelated imports are inert; every executable statement is retained.
	const inert: unknown = new Proxy(() => inert, {
		get: (_target, key) => {
			if (key === "then") return undefined;
			if (key === Symbol.toPrimitive) return () => 0;
			return inert;
		},
	});
	// The real guard's contract: a failure is swallowed and boot continues. The
	// two callbacks that import a module at run time are recorded, not run.
	const guardNonCritical = async (
		subsystem: string,
		run: () => void | Promise<void>,
	): Promise<boolean> => {
		const name = GUARD_RECORDS[subsystem];
		if (name) record(name);
		if (
			subsystem === "portal-reconcile" ||
			subsystem === "modem-mutation-recovery"
		)
			return true;
		try {
			await run();
			return true;
		} catch {
			return false;
		}
	};
	const collaborators: Record<string, unknown> = {
		guardNonCritical,
		runCritical: async (_name: string, run: () => unknown) => run(),
		isDevelopment: () => false,
		shouldUseMocks: () => false,
		isRealDevice: () => false,
		backendSingletonApplies: () => false,
		initEngineConnection: async () => {
			record("engine:asked");
			await script.engine?.();
		},
		reconcileStreamSession: async () => {
			record("reconcile:asked");
			await script.reconcile?.();
		},
		noteStreamReconciliationCompleted: () => record("reconcile:noted"),
		releaseStreamReconcileHold: () => {
			releaseStreamReconcileHold();
			record("hold:released");
		},
		initNetworkInterfaceMonitoring: () => {
			record("observe:netif");
			return script.netif?.();
		},
		createMonitorManager: () => {
			record("observe:monitor");
			return inert;
		},
		wifiStateInit: () => record("observe:wifi"),
		initCellularStack: () => script.cellularStack?.(),
		// The loop's poll, as it falls wherever boot has got to.
		initModemUpdateLoop: async () => {
			record("observe:modem-loop");
			await runModemStatusPoll();
			record("observe:modem-poll");
		},
		startWifiAdapterModeRestore: () => {
			record("held:wifi-mode-restore");
			return () => {};
		},
	};
	const bindings: Record<string, unknown> = {
		process: { env: { NODE_ENV: "production" }, cwd: () => "/", on: () => {} },
		setInterval: () => ({ unref: () => {} }),
	};
	const body: ts.Statement[] = [];
	for (const statement of parsed.statements) {
		if (!ts.isImportDeclaration(statement)) {
			body.push(statement);
			continue;
		}
		const clause = statement.importClause;
		if (clause?.name) bindings[clause.name.text] = inert;
		const named = clause?.namedBindings;
		if (named && ts.isNamedImports(named)) {
			for (const specifier of named.elements) {
				const name = (specifier.propertyName ?? specifier.name).text;
				bindings[specifier.name.text] = collaborators[name] ?? inert;
			}
		}
	}
	const executable = ts
		.createPrinter()
		.printFile(ts.factory.updateSourceFile(parsed, body));
	const { outputText } = ts.transpileModule(executable, {
		compilerOptions: { target: ts.ScriptTarget.ESNext },
	});
	const execute = new Function(
		...Object.keys(bindings),
		`return (async () => { ${outputText} })();`,
	);
	return { finished: execute(...Object.values(bindings)), reached };
}
