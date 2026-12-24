/**
 * One modem under the whole status poll: preparation, the first dial, the
 * redial and the watchdog of a dead connection.
 *
 * Each step has its own tests with its neighbours faked. They share the record
 * of the last dial, the modem's lease and the admission of a Start, so here the
 * real poll runs them in its real order with those three real. Only the
 * hardware, NetworkManager and ModemManager are a model.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runner from "../helpers/run.ts";
import * as carrierProfiles from "../modules/modems/automatic-carrier-profile.ts";
import {
	automaticActivationReady,
	defaultCellularPreparationDeps,
	type PreparationRecord,
} from "../modules/modems/cellular-preparation.ts";
import {
	DEAD_BEARER_MIN_FAILURES,
	setDeadBearerDepsForTest,
} from "../modules/modems/dead-bearer-recovery.ts";
import { setModemReadyActivationDepsForTest } from "../modules/modems/modem-ready-activation.ts";
import {
	runModemStatusPoll,
	setModemPresenceDepsForTest,
} from "../modules/modems/modem-update-loop.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import type { CellularControlTarget } from "../modules/modems/modems.ts";
import * as modemReads from "../modules/modems/modems.ts";
import {
	getModem,
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	defaultMutationJournalFs,
	type MutationJournalFs,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import {
	resetMutationCaptureDeps,
	setMutationCaptureDeps,
} from "../modules/modems/mutation-rollback.ts";
import * as radioHealth from "../modules/modems/radio-health-runtime.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import * as usbSpeed from "../modules/modems/usb-speed-preparation.ts";
import { resetLinkTeardownPendingForTest } from "../modules/network/link-teardown-pending.ts";
import type { UplinkHealthRecord } from "../modules/network/uplink-health/model.ts";
import {
	globalStreamHold,
	type LifecycleLease,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";

const KEY = "platform-xhci-hcd.0.auto-usb-0:1.4";
const SIM_ID = "89000000000000000000";
const DEVICE_ID = "synthetic-device";
const POLL_MS = 30_000;
/** Health records carry wall-clock stamps, the dials monotonic ones. */
const WALL = 1_800_000_000_000;
const MODELS = {
	// Needs raw-IP set on the host's interface again after every USB return.
	"RM520N-GL": {
		model: "RM520N-GL",
		firmware: "RM520NGLAAR01A08M4G",
		mode: "qmi",
	},
	DW5821e: {
		model: "DW5821e Snapdragon X20 LTE",
		firmware: "T77W968.F1.0.0.4.2.GC.010\n026",
		mode: "mbim",
	},
} as const;
type Model = keyof typeof MODELS;

const journalFs: MutationJournalFs = {
	...defaultMutationJournalFs,
	fsyncFile: async () => {},
	fsyncDir: async () => {},
};

let now = 0;
let units = 0;
let dir: string;
let unexpected: string[];
let restore: Array<() => void>;

beforeEach(async () => {
	now = 0;
	unexpected = [];
	restore = [];
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	resetLinkTeardownPendingForTest();
	seedStreamLifecycleState("idle");
	dir = await mkdtemp(join(tmpdir(), "modem-poll-"));
	setMutationJournalDeps({ dir, fs: journalFs });
	setMutationCaptureDeps({ enumerate: async () => [] });
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	setModemIdPathReader(async () => new Map([["wwan0", KEY]]));
	const run = spyOn(runner, "run").mockImplementation(async (binary, args) => {
		unexpected.push(`${binary} ${args.join(" ")}`);
		throw new Error("No command may leave this test");
	});
	// Two steps that find nothing to do on a modem that is set up already.
	const speed = spyOn(usbSpeed, "runUsbSpeedPreparation").mockResolvedValue([]);
	const profiles = spyOn(
		carrierProfiles,
		"runAutomaticCarrierProfiles",
	).mockResolvedValue([]);
	// Diagnostics only: it reads this machine's own kernel log.
	const radio = spyOn(radioHealth, "refreshRadioHealth").mockResolvedValue();
	for (const spy of [run, speed, profiles, radio])
		restore.push(() => spy.mockRestore());
});

afterEach(async () => {
	for (const undo of restore) undo();
	setModemPresenceDepsForTest(null);
	setModemReadyActivationDepsForTest(null);
	setDeadBearerDepsForTest(null);
	resetMutationCaptureDeps();
	resetMutationJournalDeps();
	setModemIdPathReader(null);
	resetModemWireProducer();
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	resetLinkTeardownPendingForTest();
	seedStreamLifecycleState("idle");
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	await rm(dir, { recursive: true, force: true });
	expect(unexpected).toEqual([]);
});

/** A box with one USB modem on an automatic carrier profile and one cable. */
function boxWith(model: Model) {
	units += 1;
	const uuid = `121ca73b-9f75-42bd-a737-${String(units).padStart(12, "0")}`;
	const equipment = String(units).padStart(15, "0");
	const records = new Map<string, PreparationRecord>();
	/** What reached the hardware or NetworkManager, in order. */
	const log: string[] = [];
	const during: {
		dial?: () => Promise<void>;
		rawIp?: () => Promise<void>;
		setup?: () => Promise<void>;
	} = {};
	let autoconnect = "yes";
	let qmap = 1;
	let eps: CellularControlTarget["initialEps"] = {
		apn: "foreign.invalid",
		family: "ipv4",
	};
	const modem = {
		id: 1,
		generation: `unit-${units}-return-0`,
		rawIp: "N" as "N" | "Y",
		/** NetworkManager's device state: 30 disconnected, 100 connected. */
		nm: "30" as "30" | "100",
		/** ModemManager's state of the modem. */
		mm: "registered",
		network: "home",
		/** The network ended the session and the modem has not noticed. */
		forgotten: false,
		/** Probes get through again from here on after a dial. */
		answersFrom: 0,
	};
	const carries = () =>
		modem.nm === "100" &&
		modem.network === "home" &&
		!modem.forgotten &&
		now >= modem.answersFrom;

	const comeBack = (mm = "registered") => {
		modem.id += 1;
		modem.generation = `unit-${units}-return-${modem.id}`;
		modem.rawIp = "N";
		modem.nm = "30";
		modem.mm = mm;
		modem.forgotten = false;
	};
	const target = () =>
		({
			id: modem.id,
			key: KEY,
			deviceId: DEVICE_ID,
			simId: SIM_ID,
			equipment,
			subscriber: "000000000000001",
			generation: modem.generation,
			ifindex: "19",
			ifname: "wwan0",
			netDevice: "synthetic-net-device",
			usbDevice: "synthetic-usb",
			identity: MODELS[model],
			initialEps: eps,
			sim: {
				simInfo: { "sim.properties.operator-code": "310260" },
				modemInfo: { "modem.3gpp.registration-state": modem.network },
			},
		}) as unknown as CellularControlTarget;
	const present = async (asked: CellularControlTarget) =>
		asked.generation === modem.generation;
	const dial = async () => {
		log.push("dial");
		await during.dial?.();
		modem.nm = "100";
		modem.mm = "connected";
		modem.forgotten = false;
		modem.answersFrom = now + 40_000;
		return true;
	};
	const sleep = async (ms: number) => {
		now += ms;
	};

	const row = (config: Modem["config"]): Modem => ({
		ifname: "wwan0",
		name: model,
		sim_network: "Test",
		iccid: SIM_ID,
		network_type: { supported: {}, active: null },
		config,
		status: {
			connection: modem.mm,
			network_type: "5g",
			signal: 60,
			roaming: false,
		} as Modem["status"],
	});
	setModemPresenceDepsForTest({
		listModems: async () => [modem.id],
		registerModem: async (id) => {
			setModem(
				id,
				row({
					conn: uuid,
					autoconfig: true,
					apn: "",
					username: "",
					password: "",
					roaming: true,
					network: "",
				}),
			);
		},
		refreshStatus: async (id) => {
			const config = getModem(id)?.config;
			setModem(id, row(config));
			return undefined;
		},
		refreshIdPaths: refreshModemIdPaths,
	});

	// Preparation: the module, the host's interface, the profile, the records.
	const defaults = defaultCellularPreparationDeps;
	const replace = <Name extends keyof typeof defaults>(
		name: Name,
		stub: unknown,
	) => {
		const spy = spyOn(defaults, name as never).mockImplementation(
			stub as never,
		);
		restore.push(() => spy.mockRestore());
	};
	const reads = [
		spyOn(modemReads, "readCellularControlTarget").mockImplementation(
			async () => target(),
		),
		spyOn(modemReads, "cellularTargetPresent").mockImplementation(present),
		spyOn(modemReads, "readCellularRawIp").mockImplementation(
			async () => modem.rawIp,
		),
	];
	for (const spy of reads) restore.push(() => spy.mockRestore());
	replace("now", () => WALL + now);
	replace("present", present);
	replace("state", async () => modem.mm);
	replace("raw", async () => modem.rawIp);
	replace("writeRaw", async (_target: unknown, value: "N" | "Y") => {
		log.push("raw-ip");
		modem.rawIp = value;
		await during.rawIp?.();
		return true;
	});
	replace("acquire", async () => {
		await during.setup?.();
		return {
			valid: async () => true,
			verifySubscriber: async () => true,
			readAutoConnect: async () => qmap,
			disableAutoConnect: async () => {
				qmap = 0;
				return true;
			},
			reset: async () => {
				log.push("module reset");
				comeBack();
			},
			close: async () => {},
		};
	});
	replace("setEps", async (_target: unknown, wanted: typeof eps) => {
		eps = { ...wanted } as typeof eps;
		return true;
	});
	replace("reset", async () => {
		log.push("module reset");
		comeBack();
		return true;
	});
	replace("read", async (key: string) => records.get(key));
	replace("write", async (record: PreparationRecord) => {
		records.set(record.key, structuredClone(record));
	});
	replace("fields", async () => [
		DEVICE_ID,
		SIM_ID,
		"yes",
		"",
		autoconnect,
		"legacy",
	]);
	replace(
		"setFields",
		async (_uuid: string, wanted: Record<string, string>) => {
			autoconnect = wanted["connection.autoconnect"] ?? autoconnect;
			return true;
		},
	);
	replace("intent", async () => undefined);
	replace("provenance", async () => undefined);
	replace("autoConfigSupported", () => true);

	setModemReadyActivationDepsForTest({
		now: () => now,
		sleep,
		readRegistration: async () => modem.mm,
		resolveDevice: async () => "cdc-wdm0",
		readDevice: async (_device, prop) => {
			if (prop === "GENERAL.STATE")
				return [modem.nm === "100" ? "100 (connected)" : "30 (disconnected)"];
			if (prop === "GENERAL.REASON") return ["0 (No reason given)"];
			return [modem.nm === "100" ? uuid : ""];
		},
		readAutoconnect: async () => autoconnect,
		readProfileSimId: async () => SIM_ID,
		everConnected: async () => true,
		// Parking a swapped SIM's profile has its own tests; this SIM stays.
		settleSwap: async () => "done",
		connect: dial,
	});

	const health = (iface: string): UplinkHealthRecord => {
		const up = iface === "eth0" || carries();
		return {
			iface,
			kind: iface === "eth0" ? "ethernet" : "cellular",
			state: up ? "up" : "down",
			weight: up ? 100 : 0,
			lastTransition: WALL + now,
			staleAt: WALL + now + 15_000,
			probes: {
				successes: 0,
				failures: up ? 0 : DEAD_BEARER_MIN_FAILURES,
			},
			signals: {},
			...(up ? {} : { reason: "probe_failed" as const }),
		};
	};
	setDeadBearerDepsForTest({
		health,
		healthList: () => [health("eth0"), health("wwan0")],
		clatParent: () => undefined,
		clatTun: () => undefined,
		streaming: () => getStreamLifecycleState() !== "idle",
		carrying: () => (carries() ? "carrying" : "not_carrying"),
		wallNow: () => WALL + now,
		readAutoconnect: async () => autoconnect,
		nmState: async () => modem.nm,
		mmState: async () => modem.mm,
		registration: async () => modem.network,
		disconnect: async () => {
			log.push("hang up");
			modem.nm = "30";
			modem.mm = "registered";
		},
		connect: dial,
		resolveDevice: async () => "cdc-wdm0",
		deviceState: async () => ({
			state: modem.nm,
			connection: modem.nm === "100" ? uuid : undefined,
		}),
		activation: async () => undefined,
		sleep,
		nmStateReason: async () => "0",
		identity: () => undefined,
		broadcast: () => {},
	});

	/** What the next polls did, one entry per action. */
	const polls = async (count: number) => {
		log.length = 0;
		for (let n = 0; n < count; n++) {
			await runModemStatusPoll();
			now += POLL_MS;
		}
		return [...log];
	};
	return {
		modem,
		during,
		polls,
		comeBack,
		grantedNow: () => automaticActivationReady(uuid),
		/** Set up from the first poll after power-on until it has its session. */
		connect: async () => {
			const seen: string[] = [];
			for (let n = 0; n < 8 && modem.nm !== "100"; n++)
				seen.push(...(await polls(1)));
			expect(modem.nm).toBe("100");
			return seen;
		},
		/** Connected for a while, then a stream that has run for ten minutes. */
		goLive: async () => {
			await polls(20);
			seedStreamLifecycleState("streaming");
			expect(await polls(20)).toEqual([]);
		},
	};
}

function admitStart(): LifecycleLease {
	const admission = tryAcquireLifecycle("streaming");
	if (!admission.admitted)
		throw new Error(`The Start was refused by ${admission.heldBy}`);
	seedStreamLifecycleState("starting");
	return admission.lease;
}

/** The session as production wires it against the modems, without an engine. */
function pressStart(origin: "ui" | "autostart") {
	const seen = { launched: false };
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => `attempt-${origin}`,
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		modemAdmissionWait: streamSessionProductionDeps.modemAdmissionWait,
		blockingMutation: globalStreamHold,
	});
	const result = session.start({
		origin,
		launch: async () => {
			seen.launched = true;
		},
	});
	return { seen, result };
}

for (const model of ["RM520N-GL", "DW5821e"] as const) {
	const dialAgain = model === "RM520N-GL" ? ["raw-ip", "dial"] : ["dial"];

	test(`${model}: a return over USB during a stream is dialled in the same poll, once`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.comeBack();
		expect(await box.polls(1)).toEqual(dialAgain);
		expect(await box.polls(10)).toEqual([]);
	});

	test(`${model}: a Start on its way goes first, the modem follows in the next poll`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		seedStreamLifecycleState("idle");
		const launch = admitStart();
		box.comeBack();
		expect(await box.polls(2)).toEqual([]);
		launch.release();
		seedStreamLifecycleState("streaming");
		expect(await box.polls(1)).toEqual(dialAgain);
	});

	test(`${model}: a session lost after such a return is dialled again, once`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.comeBack();
		await box.polls(20);
		box.modem.nm = "30";
		box.modem.mm = "registered";
		expect(await box.polls(4)).toEqual(["dial"]);
		expect(await box.polls(10)).toEqual([]);
	});

	test(`${model}: a tunnel that leaves the session up is waited out`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.modem.network = "searching";
		expect(await box.polls(20)).toEqual([]);
		box.modem.network = "home";
		expect(await box.polls(10)).toEqual([]);
	});

	test(`${model}: a tunnel that ends the session is followed by one dial`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.modem.network = "searching";
		box.modem.mm = "searching";
		box.modem.nm = "30";
		expect(await box.polls(20)).toEqual([]);
		box.modem.network = "home";
		box.modem.mm = "registered";
		expect(await box.polls(4)).toEqual(["dial"]);
		expect(await box.polls(10)).toEqual([]);
	});

	test(`${model}: a session the network has forgotten is replaced once`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.modem.forgotten = true;
		expect(await box.polls(5)).toEqual(["hang up", "dial"]);
		expect(await box.polls(10)).toEqual([]);
	});

	test(`${model}: a return over USB inside a tunnel is dialled at its end`, async () => {
		const box = boxWith(model);
		await box.connect();
		await box.goLive();
		box.modem.network = "searching";
		box.comeBack("searching");
		expect(await box.polls(10)).not.toContain("dial");
		box.modem.network = "home";
		box.modem.mm = "registered";
		expect((await box.polls(4)).filter((step) => step === "dial")).toEqual([
			"dial",
		]);
		expect(await box.polls(10)).toEqual([]);
	});

	for (const origin of ["ui", "autostart"] as const)
		test(`${model}: a Start (${origin}) does not wait for a first dial`, async () => {
			const box = boxWith(model);
			await box.connect();
			box.comeBack();
			let start: ReturnType<typeof pressStart> | undefined;
			box.during.dial = async () => {
				start = pressStart(origin);
				expect((await start.result).result).toBe("started");
			};
			await box.polls(3);
			expect(start?.seen.launched).toBe(true);
			expect(box.modem.nm).toBe("100");
		});
}

test("RM520N-GL: a Start between the raw-IP switch and the dial goes first", async () => {
	const box = boxWith("RM520N-GL");
	await box.connect();
	await box.goLive();
	seedStreamLifecycleState("idle");
	let launch: LifecycleLease | undefined;
	box.during.rawIp = async () => {
		launch = admitStart();
	};
	seedStreamLifecycleState("streaming");
	box.comeBack();
	expect(await box.polls(1)).toEqual(["raw-ip"]);
	launch?.release();
	seedStreamLifecycleState("streaming");
	expect(await box.polls(1)).toEqual(["dial"]);
});

for (const origin of ["ui", "autostart"] as const)
	test(`RM520N-GL: a Start (${origin}) waits for the module's first setup, then runs`, async () => {
		const box = boxWith("RM520N-GL");
		let start: ReturnType<typeof pressStart> | undefined;
		box.during.setup = async () => {
			if (start !== undefined) return;
			start = pressStart(origin);
			for (let n = 0; n < 20; n++) await Promise.resolve();
			expect(start.seen.launched).toBe(false);
		};
		await box.polls(1);
		expect((await start?.result)?.result).toBe("started");
		expect(start?.seen.launched).toBe(true);
		await box.connect();
	});
