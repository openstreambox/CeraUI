/**
 * Start admission against the image's manual OS updater (`ceralive-update`).
 *
 * The updater holds the update lock, sets its flag, reads the stream marker
 * last and then stops the encoder. Start writes the marker first and then
 * refuses while the flag stands with the lock held. These tests run a real
 * stand-in for the updater (bash and flock(1), the same order of steps on the
 * same kind of files) against the real marker owner, the real probe and the
 * real orchestrator, in both orders, and with a flag left by an updater that
 * is gone.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CerastreamConnectionError,
	CerastreamTimeoutError,
} from "@ceraui/cerastream";
import {
	manualUpdateBlocksLaunch,
	manualUpdateFlagPath,
	manualUpdateLockPath,
	manualUpdaterPath,
	manualUpdateState,
} from "../modules/streaming/manual-update-gate.ts";
import { createOtaMarkerOwner } from "../modules/streaming/ota-streaming-marker.ts";
import { MANUAL_OS_UPDATE } from "../modules/streaming/start-failure-taxonomy.ts";
import {
	createStreamSessionOrchestrator,
	type StreamStartRequest,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { SOFTWARE_UPDATE_LOCK } from "../modules/system/software-update-service-contract.ts";

const UPDATER = `
set -u
LOCK=$1 FLAG=$2 MARKER=$3 GO=$4
exec 9>"$LOCK"
flock -n -x 9 || { echo "update lock busy"; exit 3; }
trap 'rm -f -- "$FLAG"' EXIT
: >"$FLAG"
if [[ -e "$MARKER" ]]; then echo "stream marker present; refusing"; exit 1; fi
echo "installing"
while [[ ! -e "$GO" ]]; do sleep 0.02; done
echo "installed"
`;

let dir: string;
let flag: string;
let lock: string;
let marker: string;
let go: string;
let updaterBin: string;
let saved: Record<string, string | undefined>;
const running: Bun.Subprocess[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "manual-update-gate-"));
	flag = join(dir, "manual-update");
	lock = join(dir, "update.lock");
	marker = join(dir, "streaming");
	go = join(dir, "go");
	updaterBin = join(dir, "ceralive-update");
	saved = {
		CERALIVE_MANUAL_UPDATE_FLAG: process.env.CERALIVE_MANUAL_UPDATE_FLAG,
		CERALIVE_UPDATE_LOCK_PATH: process.env.CERALIVE_UPDATE_LOCK_PATH,
		CERALIVE_MANUAL_UPDATER: process.env.CERALIVE_MANUAL_UPDATER,
	};
	process.env.CERALIVE_MANUAL_UPDATE_FLAG = flag;
	process.env.CERALIVE_UPDATE_LOCK_PATH = lock;
	process.env.CERALIVE_MANUAL_UPDATER = updaterBin;
});

afterEach(async () => {
	for (const child of running.splice(0)) {
		child.kill();
		await child.exited;
	}
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

function markerOwner(path = () => marker) {
	return createOtaMarkerOwner({
		path,
		fs: require("node:fs"),
		setShutdownProtection: () => true,
		quiet: true,
	});
}

/** The updater in the background, resolved once it holds lock and flag. */
async function updaterInstalling(): Promise<Bun.Subprocess<"ignore", "pipe">> {
	const child = Bun.spawn(
		["bash", "-c", UPDATER, "updater", lock, flag, marker, go],
		{
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	running.push(child);
	const reader = child.stdout.getReader();
	let seen = "";
	while (!seen.includes("installing")) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`updater ended before installing: ${seen}`);
		seen += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	return child;
}

function updaterNow() {
	// An updater that wrongly installs would wait for `go` forever: killed, it
	// has no exit code and fails the assertion instead.
	const run = Bun.spawnSync(
		["bash", "-c", UPDATER, "updater", lock, flag, marker, go],
		{ timeout: 5_000, killSignal: "SIGKILL" },
	);
	return { code: run.exitCode, out: run.stdout.toString() };
}

function session(owner: ReturnType<typeof markerOwner>, launched: string[]) {
	let admission: AbortSignal | undefined;
	// What the gate found on disk when it was asked.
	const markerAtProbe: boolean[] = [];
	const orchestrator = createStreamSessionOrchestrator({
		createAttemptId: () => `attempt-${launched.length}`,
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		ensureShutdownProtection: (_current, signal) => {
			admission = signal;
			return true;
		},
		claimLaunchMarker: () =>
			owner.claimForLaunch((marked) => {
				markerAtProbe.push(existsSync(marker));
				return manualUpdateBlocksLaunch(marked);
			}),
	});
	return { orchestrator, admission: () => admission, markerAtProbe };
}

test("updater first: Start is refused as an update and leaves nothing behind", async () => {
	const updater = await updaterInstalling();
	expect(manualUpdateState()).toBe("running");
	const owner = markerOwner();
	const launched: string[] = [];
	const { orchestrator, admission } = session(owner, launched);

	const result = await orchestrator.start({
		origin: "ui",
		launch: async () => {
			launched.push("launch");
		},
	});

	expect(result.result).toBe("failed");
	if (result.result !== "failed") throw new Error("unreachable");
	expect(result.failure).toMatchObject({
		phase: "params",
		class: "update_in_progress",
		code: MANUAL_OS_UPDATE,
	});
	expect(launched).toEqual([]);
	// The marker the claim wrote is gone again, and the shutdown owner this
	// Start took was handed back.
	expect(existsSync(marker)).toBe(false);
	expect(owner.liveness()).toBe("idle");
	expect(admission()?.aborted).toBe(true);
	expect(orchestrator.streamLiveness()).toBe("idle");

	// The updater runs to its end untouched and takes its flag with it.
	writeFileSync(go, "");
	expect(await updater.exited).toBe(0);
	expect(existsSync(flag)).toBe(false);
	expect(manualUpdateState()).toBe("absent");
	expect(owner.claimForLaunch(manualUpdateBlocksLaunch)).toBe("claimed");
	expect(existsSync(marker)).toBe(true);
});

test("launch first: the updater finds the marker and refuses", async () => {
	const owner = markerOwner();
	const launched: string[] = [];
	const { orchestrator, markerAtProbe } = session(owner, launched);
	let refusal: ReturnType<typeof updaterNow> | undefined;
	// Were the marker missing, the updater would install and return at once.
	writeFileSync(go, "");

	await orchestrator.start({
		origin: "ui",
		launch: async () => {
			launched.push("launch");
			// The updater starts the moment the encoder is asked to launch.
			refusal = updaterNow();
		},
	});

	expect(launched).toEqual(["launch"]);
	expect(markerAtProbe).toEqual([true]);
	expect(refusal).toEqual({
		code: 1,
		out: "stream marker present; refusing\n",
	});
	expect(existsSync(flag)).toBe(false);
});

test("a refused claim puts a carrying marker back as it was", async () => {
	// The updater refuses any marker, carrying too, so client traffic begins
	// while it installs.
	await updaterInstalling();
	const owner = markerOwner();
	owner.setCarrying(true);
	expect(readFileSync(marker, "utf8")).toBe("carrying\n");
	expect(owner.claimForLaunch(manualUpdateBlocksLaunch)).toBe("manual_update");
	expect(readFileSync(marker, "utf8")).toBe("carrying\n");
	expect(owner.liveness()).toBe("idle");
});

test("a stale flag never blocks Start", () => {
	writeFileSync(flag, "");
	// No lock file at all: nobody can hold it.
	expect(manualUpdateState()).toBe("stale");
	expect(markerOwner().claimForLaunch(manualUpdateBlocksLaunch)).toBe(
		"claimed",
	);
	rmSync(marker);
	// A lock file nobody holds, as a killed updater leaves it.
	writeFileSync(lock, "");
	expect(manualUpdateState()).toBe("stale");
	expect(markerOwner().claimForLaunch(manualUpdateBlocksLaunch)).toBe(
		"claimed",
	);
	// The probe released the lock it took: an updater still gets it.
	rmSync(marker);
	writeFileSync(go, "");
	expect(updaterNow()).toEqual({ code: 0, out: "installing\ninstalled\n" });
});

test("the update lock without the flag never blocks Start", async () => {
	// CeraUI's own staging and the recovery tool hold the lock without a flag.
	const holder = Bun.spawn(
		["flock", "-x", lock, "bash", "-c", "echo held; exec sleep 30"],
		{ stdout: "pipe" },
	);
	running.push(holder);
	const { value } = await holder.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("held\n");
	writeFileSync(go, "");
	expect(updaterNow()).toEqual({ code: 3, out: "update lock busy\n" });
	expect(manualUpdateState()).toBe("absent");
	expect(markerOwner().claimForLaunch(manualUpdateBlocksLaunch)).toBe(
		"claimed",
	);
});

test("unreadable evidence beside the flag refuses", () => {
	writeFileSync(flag, "");
	symlinkSync(join(dir, "elsewhere"), lock);
	expect(manualUpdateState()).toBe("unknown");
	expect(markerOwner().claimForLaunch(manualUpdateBlocksLaunch)).toBe(
		"manual_update",
	);
	expect(existsSync(marker)).toBe(false);

	rmSync(flag);
	mkdirSync(join(dir, "file-dir"));
	writeFileSync(join(dir, "file-dir", "f"), "");
	process.env.CERALIVE_MANUAL_UPDATE_FLAG = join(dir, "file-dir", "f", "flag");
	expect(manualUpdateState()).toBe("unknown");
	expect(markerOwner().claimForLaunch(manualUpdateBlocksLaunch)).toBe(
		"manual_update",
	);
});

test("production Start admission asks the probe after the marker", async () => {
	const { streamSessionProductionDeps } = await import(
		"../modules/streaming/stream-session-production.ts"
	);
	await updaterInstalling();
	expect(streamSessionProductionDeps.claimLaunchMarker?.()).toBe(
		"manual_update",
	);
	writeFileSync(go, "");
});

test("a launch the updater cannot see is refused where it is installed", async () => {
	// The marker cannot be created: its directory does not exist.
	const unwritable = join(dir, "missing", "streaming");
	const launched: string[] = [];
	// No updater on this host: nothing can race the launch, which goes ahead.
	expect(
		markerOwner(() => unwritable).claimForLaunch(manualUpdateBlocksLaunch),
	).toBe("claimed");
	writeFileSync(updaterBin, "");
	const owner = markerOwner(() => unwritable);
	expect(owner.claimForLaunch(manualUpdateBlocksLaunch)).toBe("unmarked");
	expect(owner.liveness()).toBe("idle");
	const orchestrator = createStreamSessionOrchestrator({
		createAttemptId: () => "attempt-unmarked",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		ensureShutdownProtection: () => true,
		claimLaunchMarker: () => owner.claimForLaunch(manualUpdateBlocksLaunch),
	});
	const result = await orchestrator.start({
		origin: "ui",
		launch: async () => {
			launched.push("launch");
		},
	});
	expect(result.result).toBe("failed");
	if (result.result !== "failed") throw new Error("unreachable");
	expect(result.failure.class).toBe("start_invalid");
	expect(launched).toEqual([]);
	expect(orchestrator.streamLiveness()).toBe("idle");
});

test("an unseen launch still yields to an updater running from elsewhere", async () => {
	// No updater at the configured path, yet one holds the lock and the flag.
	const unwritable = join(dir, "missing", "streaming");
	const updater = await updaterInstalling();
	const owner = markerOwner(() => unwritable);
	expect(owner.claimForLaunch(manualUpdateBlocksLaunch)).toBe("unmarked");
	expect(owner.liveness()).toBe("idle");
	writeFileSync(go, "");
	expect(await updater.exited).toBe(0);
	expect(
		markerOwner(() => unwritable).claimForLaunch(manualUpdateBlocksLaunch),
	).toBe("claimed");
});

test("empty path overrides name the updater's own defaults", () => {
	process.env.CERALIVE_MANUAL_UPDATE_FLAG = "";
	process.env.CERALIVE_UPDATE_LOCK_PATH = "";
	process.env.CERALIVE_MANUAL_UPDATER = "";
	expect(manualUpdateFlagPath()).toBe("/run/ceralive/manual-update");
	expect(manualUpdateLockPath()).toBe(SOFTWARE_UPDATE_LOCK);
	expect(manualUpdaterPath()).toBe("/usr/local/bin/ceralive-update");
});

test("something other than a file at the lock path refuses without waiting", () => {
	writeFileSync(flag, "");
	// A FIFO with no writer would block a plain open forever, so the probe
	// runs in a child with a deadline instead of in the test runner.
	expect(Bun.spawnSync(["mkfifo", lock]).exitCode).toBe(0);
	const gate = join(
		import.meta.dir,
		"../modules/streaming/manual-update-gate.ts",
	);
	const probe = (): string => {
		const run = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`const { manualUpdateState } = await import(${JSON.stringify(gate)});
				console.log(manualUpdateState());`,
			],
			{ env: { ...process.env }, timeout: 10_000, stderr: "inherit" },
		);
		expect(run.exitCode).toBe(0);
		return run.stdout.toString().trim();
	};
	expect(probe()).toBe("unknown");
	rmSync(lock);
	mkdirSync(lock);
	expect(probe()).toBe("unknown");
});

/**
 * A legacy engine beside the real marker owner, wired as production wires it:
 * the stream's protection is the marker file. The engine can be down, and a
 * read of it can be held open.
 */
function sessionWithEngine() {
	const owner = markerOwner();
	const engine = {
		up: true,
		instance: "engine-1",
		read: undefined as Promise<void> | undefined,
	};
	let streaming = false;
	let gateAsked = 0;
	const gone = () =>
		new CerastreamConnectionError("connect failed", undefined, "closed");
	const orchestrator = createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		initialLiveness: owner.liveness,
		setStreamingStatus: (value) => {
			streaming = value;
		},
		getStreamingStatus: () => streaming,
		markStreamingForOta: owner.takeEncoder,
		unmarkStreamingForOta: owner.releaseEncoder,
		confirmStreamingForOta: owner.adoptStream,
		latestEngineInstance: () => engine.instance,
		engineUnreachable: () => !engine.up,
		stopRuntime: async (_generation, _confirmUnknown, request) => {
			if (request?.facts !== undefined) request.facts.swept = true;
			if (!engine.up) throw gone();
		},
		queryRuntime: async () => {
			await engine.read;
			if (!engine.up) throw gone();
			return "idle";
		},
		retryPolicy: {
			maxAttempts: 1,
			attemptTimeoutMs: 10_000,
			totalBudgetMs: 10_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
		},
		ensureShutdownProtection: () => true,
		claimLaunchMarker: () =>
			owner.claimForLaunch((marked) => {
				gateAsked++;
				return manualUpdateBlocksLaunch(marked);
			}),
	});
	return {
		orchestrator,
		engine,
		gateAsked: () => gateAsked,
		press: (launch: StreamStartRequest["launch"] = async () => {}) =>
			orchestrator.start({ origin: "ui", launch }),
	};
}

/** The updater stopped the engine: Start names the update, not the outage. */
async function expectUpdateNamed(
	box: ReturnType<typeof sessionWithEngine>,
): Promise<void> {
	expect(existsSync(marker)).toBe(false);
	const updater = await updaterInstalling();
	box.engine.up = false;

	// Pressed while a read of the stopped engine is still open.
	const held = Promise.withResolvers<void>();
	box.engine.read = held.promise;
	const reading = box.orchestrator.reconcile();
	expect(box.orchestrator.snapshot().state).toBe("reconciling");
	const pressed = box.press();
	await Bun.sleep(5);
	held.resolve();
	await reading;
	box.engine.read = undefined;
	const update = {
		result: "failed",
		failure: { class: "update_in_progress", code: MANUAL_OS_UPDATE },
	};
	expect(await pressed).toMatchObject(update);
	// And again with no read under way.
	expect(await box.press()).toMatchObject(update);

	// The refusals wrote no Start: nothing is owed, held or marked.
	expect(existsSync(marker)).toBe(false);
	expect(box.orchestrator.snapshot().state).toBe("idle");
	expect(box.orchestrator.streamLiveness()).toBe("idle");

	writeFileSync(go, "");
	expect(await updater.exited).toBe(0);
	box.engine.up = true;
	expect((await box.press()).result).toBe("started");
	expect(existsSync(marker)).toBe(true);
}

test("a Stop that lost the engine is answered before the updater is asked", async () => {
	const box = sessionWithEngine();
	expect((await box.press()).result).toBe("started");
	box.engine.up = false;
	expect((await box.orchestrator.stop("operator")).result).toBe("stop_failed");

	// The session may still run, so its marker keeps the updater out, and Start
	// names the engine without touching that marker.
	expect(updaterNow().code).toBe(1);
	const asked = box.gateAsked();
	expect(await box.press()).toMatchObject({
		result: "failed",
		failure: { class: "engine_unavailable", code: "engine_unreachable" },
	});
	expect(box.gateAsked()).toBe(asked);
	expect(existsSync(marker)).toBe(true);

	box.engine.up = true;
	await box.orchestrator.reconcileLostSession(() => true);
	await expectUpdateNamed(box);
});

test("an owed Start keeps the updater out until its debt ends", async () => {
	const box = sessionWithEngine();
	const lost = await box.press(async (context) => {
		context.noteStartSent(Promise.resolve("lost"), () => false, {
			instance: "engine-1",
			authority: false,
			scoped: false,
		});
		throw new CerastreamTimeoutError("start", 10_000);
	});
	expect(lost.result).toBe("failed");
	await box.orchestrator.reconcile();

	// The engine says idle, but it may still open the Start it was sent.
	expect(box.orchestrator.snapshot().state).toBe("reconciling");
	expect(updaterNow().code).toBe(1);
	const asked = box.gateAsked();
	expect((await box.press()).result).toBe("busy");
	expect(box.gateAsked()).toBe(asked);
	expect(existsSync(marker)).toBe(true);

	// A new engine process cannot: the box is free for the updater.
	box.engine.instance = "engine-2";
	await box.orchestrator.reconcileLostSession(() => true);
	await Bun.sleep(5);
	expect(box.orchestrator.snapshot().state).toBe("idle");
	await expectUpdateNamed(box);
});
