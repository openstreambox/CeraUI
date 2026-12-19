/*
 * The configure procedure reports the dial that follows a save.
 *
 * Applying a changed APN to a connected modem takes its connection down. The
 * save then dials the profile itself, and the reply carries what came of it:
 * `reconnected` once NetworkManager shows the profile activated, `disconnected`
 * when it does not, so the dialog never closes on a modem that is off the
 * network without saying so. What counts is the profile's state after the
 * dial, not the exit code of `nmcli conn up`.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import * as runner from "../helpers/run.ts";
import * as mockService from "../mocks/mock-service.ts";
import { resetGsmAutoconfigProbe } from "../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../modules/modems/gsm-connections.ts";
import * as activation from "../modules/modems/modem-ready-activation.ts";
import {
	lastModemDialAt,
	modemDialClock,
	setModemReadyActivationDepsForTest,
} from "../modules/modems/modem-ready-activation.ts";
import * as registration from "../modules/modems/modem-registration.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import { modemStableKeyForId } from "../modules/modems/mutation-identity.ts";
import { resetLifecycleInterlock } from "../modules/streaming/lifecycle-admission.ts";
import { resetRecoveryBarrier } from "../modules/streaming/recovery-barrier.ts";
import * as websocket from "../modules/ui/websocket-server.ts";
import { configureModemProcedure } from "../rpc/procedures/modems.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const UUID = "00000000-0000-4000-8000-000000000a01";
const originalJournal = process.env.CERALIVE_MODEM_MUTATION_DIR;
let scratch: string;
let dialAnswer: "activated" | "failed";
/** `GENERAL.STATE` of the profile: empty while NetworkManager is not holding it. */
let profileState: string;
/** What the profile reads once an Up was sent; unset: the Up's own result. */
let stateAfterUp: string | undefined;
/** What ModemManager answers for the modem's state; unset: no answer. */
let modemState: string | undefined;
const commands: string[] = [];

const SAVE = {
	device: "0",
	network_type: "4g",
	roaming: false,
	network: "",
	autoconfig: false,
	apn: "new.example",
	username: "",
	password: "",
};

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "configure-dial-"));
	process.env.CERALIVE_MODEM_MUTATION_DIR = scratch;
	commands.length = 0;
	dialAnswer = "activated";
	profileState = "activated";
	stateAfterUp = undefined;
	modemState = undefined;
	setModemReadyActivationDepsForTest(null);
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	setModem(0, {
		ifname: "wwan0",
		name: "Synthetic modem",
		model: "Synthetic",
		sim_network: "",
		network_type: {
			supported: { "4g": { allowed: "4g", preferred: "none" } },
			active: "4g",
		},
		config: {
			conn: UUID,
			autoconfig: false,
			apn: "old.example",
			username: "",
			password: "",
			roaming: false,
			network: "",
		},
	});
	setModemIdPathReader(async () => new Map([["wwan0", "synthetic-port"]]));
	await refreshModemIdPaths();
	spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		commands.push(`${binary} ${args.join(" ")}`);
		if (args.join(" ") === "-K -m 0") {
			if (modemState === undefined) throw new Error("no answer");
			return `modem.generic.state : ${modemState}\n`;
		}
		if (binary !== "nmcli") return "";
		if (args.includes("down")) {
			profileState = "";
			return "";
		}
		if (args.includes("up")) {
			profileState =
				stateAfterUp ?? (dialAnswer === "failed" ? "" : "activated");
			if (dialAnswer === "failed")
				throw Object.assign(new Error("Connection activation failed"), {
					code: 4,
				});
			return "Connection successfully activated (D-Bus active path: /org/freedesktop/NetworkManager/ActiveConnection/7)";
		}
		if (args.join(" ") === "--terse --fields uuid,type,state connection show")
			return `${UUID}:gsm:activated`;
		const getValues = args.indexOf("--get-values");
		if (getValues >= 0)
			return (args[getValues + 1] ?? "")
				.split(",")
				.map((field) =>
					field === "GENERAL.STATE" ? `${profileState}\n` : "\n",
				)
				.join("");
		return "";
	});
});

afterEach(async () => {
	mock.restore();
	setModemReadyActivationDepsForTest(null);
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	setModemIdPathReader(null);
	resetModemWireProducer();
	for (const id of getModemIds()) removeModem(id);
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	if (originalJournal === undefined)
		delete process.env.CERALIVE_MODEM_MUTATION_DIR;
	else process.env.CERALIVE_MODEM_MUTATION_DIR = originalJournal;
	await rm(scratch, { recursive: true, force: true });
});

function nmcliVerbs(): string[] {
	return commands
		.filter((c) => /^nmcli (-w \d+ )?conn (up|down) /.test(c))
		.map((c) => c.replace(UUID, "<profile>"));
}

test("a save that took the connection down dials it and reports the activation", async () => {
	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.success).toBe(true);
	expect(nmcliVerbs()).toEqual([
		"nmcli conn down <profile>",
		"nmcli -w 10 conn up <profile>",
	]);
	expect(result.reconnected).toBe(true);
	expect(result.disconnected).toBeUndefined();
});

test("a save whose dial failed says the modem is disconnected", async () => {
	dialAnswer = "failed";

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.success).toBe(true);
	expect(nmcliVerbs()).toEqual([
		"nmcli conn down <profile>",
		"nmcli -w 10 conn up <profile>",
	]);
	expect(result.reconnected).toBe(false);
	expect(result.disconnected).toBe(true);
});

test("the save's dial is on the clock the redial spaces itself by", async () => {
	// The redial of a profile the device owns and the first activation both
	// wait from the last dial on the same physical modem. A save that dialled
	// without stamping it would be dialled over.
	const key = modemStableKeyForId(0);
	if (key === undefined) throw new Error("fixture modem has no stable key");
	expect(lastModemDialAt(key)).toBeUndefined();
	const before = modemDialClock();

	await call(configureModemProcedure, SAVE, { context: makeRpcContext() });

	expect(lastModemDialAt(key)).toBeGreaterThanOrEqual(before);
});

test("an Up that failed is not the answer when the profile came up anyway", async () => {
	// NetworkManager dials a changed profile by itself. An Up sent in that
	// moment can be refused while that dial brings the profile up.
	dialAnswer = "failed";
	stateAfterUp = "activated";

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.reconnected).toBe(true);
	expect(result.disconnected).toBeUndefined();
});

test("an Up that succeeded is not the answer when the connection is gone again", async () => {
	stateAfterUp = "";

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.reconnected).toBe(false);
	expect(result.disconnected).toBe(true);
});

/** What the status poll last read for the modem; the save must not go by it. */
function seedRow(connection: string): void {
	const modem = getModem(0);
	if (!modem) throw new Error("fixture modem is missing");
	modem.status = { connection, network_type: "4g", signal: 60, roaming: false };
}

const UNCHANGED = { ...SAVE, apn: "old.example" };

test("a save on a modem that dropped since the last poll dials it", async () => {
	// The row still shows the connection. NetworkManager has the profile idle
	// and ModemManager has the modem registered, and those two are asked.
	seedRow("connected");
	profileState = "";
	modemState = "registered";

	const result = await call(configureModemProcedure, UNCHANGED, {
		context: makeRpcContext(),
	});

	expect(modemReads(afterIdentityRead())).toHaveLength(1);
	expect(nmcliVerbs()).toEqual(["nmcli -w 10 conn up <profile>"]);
	expect(result.reconnected).toBe(true);
	expect(result.disconnected).toBeUndefined();
});

/** Every `status` frame the save sent, oldest first. */
function statusFrames(): unknown[] {
	const frames: unknown[] = [];
	spyOn(websocket, "broadcastMsg").mockImplementation((type, data) => {
		if (type === "status") frames.push(data);
	});
	return frames;
}

const modemReads = (from = 0): string[] =>
	commands.slice(from).filter((c) => c.endsWith(" -K -m 0"));

/**
 * Where the save's other reads start: every save first reads the modem once,
 * before it writes anything, to prove index 0 still names the modem whose
 * profile the row holds.
 */
function afterIdentityRead(): number {
	const at = commands.findIndex((c) => c.endsWith(" -K -m 0"));
	expect(at).toBeGreaterThanOrEqual(0);
	expect(
		commands.slice(0, at).some((c) => / conn (up|down|modify) /.test(c)),
	).toBe(false);
	return at + 1;
}

test("after a dial that failed the row says what the modem is doing now", async () => {
	// The row is from the last poll and shows the connection this save took
	// down. Sent again as it is, the page never sees the modem go down, and a
	// modem that connects before the next poll is never seen down at all.
	seedRow("connected");
	dialAnswer = "failed";
	modemState = "registered";
	const frames = statusFrames();

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.disconnected).toBe(true);
	// Past the identity read, one read of the modem, after the dial.
	expect(modemReads(afterIdentityRead())).toHaveLength(1);
	expect(
		modemReads(commands.findIndex((c) => / conn up /.test(c))),
	).toHaveLength(1);
	expect(getModem(0)?.status?.connection).toBe("registered");
	// It went out before the answer.
	expect(frames.at(-1)).toMatchObject({
		modems: { 0: { status: { connection: "registered" } } },
	});
	// The answer still names what was saved, not what that read found: here
	// the read carries no network type at all.
	expect(result.applied?.network_type).toBe("4g");
});

test("a row that cannot be read after a failed dial leaves the answer as it is", async () => {
	seedRow("connected");
	dialAnswer = "failed";
	const read = spyOn(registration, "refreshModemStatus").mockRejectedValue(
		new Error("no answer"),
	);

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.success).toBe(true);
	expect(result.disconnected).toBe(true);
	expect(getModem(0)?.status?.connection).toBe("connected");
	// The answer waits for this read, so it is given 3 s and not a poll's 10.
	expect(read).toHaveBeenCalledWith(0, {
		timeoutMs: 3000,
		failureCounts: false,
	});
});

test("a row read that fails after a failed dial is not a failed status read", async () => {
	// Two failed status reads in a row put "not responding" on the row, which
	// switches the modem's Configure control off. The read after a failed dial
	// gets 3 s where a poll's gets 10, so it is left out of that count.
	seedRow("connected");
	dialAnswer = "failed";
	try {
		await call(configureModemProcedure, SAVE, { context: makeRpcContext() });
		expect(commands.filter((c) => c.endsWith(" -K -m 0"))).not.toEqual([]);

		// One poll that gets no answer is the first failed read, not the second.
		await registration.refreshModemStatus(0);
		expect(getModem(0)?.not_responding).not.toBe(true);
		// Two polls still are two.
		await registration.refreshModemStatus(0);
		expect(getModem(0)?.not_responding).toBe(true);

		// The read after a failed dial clears the label when it answers.
		modemState = "registered";
		await call(
			configureModemProcedure,
			{ ...SAVE, apn: "third.example" },
			{ context: makeRpcContext() },
		);
		expect(getModem(0)?.not_responding).toBe(false);
	} finally {
		registration.forgetModemStatusReads(0);
	}
});

test("a dial that connected reads no row", async () => {
	seedRow("connected");
	modemState = "connected";

	const result = await call(configureModemProcedure, SAVE, {
		context: makeRpcContext(),
	});

	expect(result.reconnected).toBe(true);
	expect(modemReads(afterIdentityRead())).toEqual([]);
});

test("an idle profile is not dialled on a modem that is not registered now", async () => {
	seedRow("registered");
	profileState = "";

	for (const state of ["searching", "enabled", "connected", undefined]) {
		modemState = state;
		commands.length = 0;
		const result = await call(configureModemProcedure, UNCHANGED, {
			context: makeRpcContext(),
		});

		expect(nmcliVerbs()).toEqual([]);
		expect(result.reconnected).toBe(false);
		expect(result.disconnected).toBeUndefined();
	}
});

test("an unchanged save on a connected modem asks NetworkManager once and nothing else", async () => {
	seedRow("connected");
	modemState = "connected";

	const result = await call(configureModemProcedure, UNCHANGED, {
		context: makeRpcContext(),
	});

	expect(commands.filter((c) => c.includes("GENERAL.STATE"))).toHaveLength(1);
	expect(modemReads(afterIdentityRead())).toEqual([]);
	expect(nmcliVerbs()).toEqual([]);
	expect(result.reconnected).toBe(false);
});

test("a save with nothing to apply waits for the dial NetworkManager is running", async () => {
	// NetworkManager is activating the profile: no Down, no Up, and the reply
	// still says what came of it. The row is one poll behind and plays no part.
	seedRow("connected");
	let reads = 0;
	const states = ["activating", "activated"];
	const run = runner.run as unknown as {
		getMockImplementation: () => typeof runner.run;
	};
	const inner = run.getMockImplementation();
	spyOn(runner, "run").mockImplementation(async (binary, args, ...rest) => {
		if (binary === "nmcli" && args.includes("GENERAL.STATE")) {
			profileState = states[Math.min(reads, states.length - 1)] ?? "";
			reads += 1;
		}
		return inner(binary, args, ...rest);
	});

	const result = await call(configureModemProcedure, UNCHANGED, {
		context: makeRpcContext(),
	});

	expect(nmcliVerbs()).toEqual([]);
	expect(reads).toBe(2);
	expect(result.reconnected).toBe(true);
	expect(result.disconnected).toBeUndefined();
});

test("only a dial that ended connected is marked as one on the dial clock", async () => {
	// A dial left unmarked counts as failed: the next registration of that
	// modem would then wait five minutes for its first dial, not 30 s.
	const key = modemStableKeyForId(0);
	if (key === undefined) throw new Error("fixture modem has no stable key");
	const marked = spyOn(activation, "noteModemDialConnected");

	dialAnswer = "failed";
	await call(configureModemProcedure, SAVE, { context: makeRpcContext() });
	expect(marked).not.toHaveBeenCalled();

	dialAnswer = "activated";
	profileState = "activated";
	await call(
		configureModemProcedure,
		{ ...SAVE, apn: "third.example" },
		{ context: makeRpcContext() },
	);
	expect(marked).toHaveBeenCalledWith(key);
});
