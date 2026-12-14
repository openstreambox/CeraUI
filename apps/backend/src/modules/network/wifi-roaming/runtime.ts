/**
 * Boot wiring for the roaming observer (`wifi_roaming.level: observe`) and, on
 * top of it, the levels that move radios (`steer`, and `rescue`, which moves a
 * radio only when the stall watch finds it stalled). Off by default. Never
 * next to the two-radio coordinator.
 *
 * Off and `observe` change nothing. They read one file at start: if it says
 * that an earlier backend on this box left locks of its own on a radio, those
 * are taken off, and that is all.
 *
 * Each round (once a second, never overlapping): one sender read, one read of
 * the radios, one observer step, then the status file (when it changed, or
 * every 10 s) and any journal lines. Both live under /run, mode 0600 in a 0700
 * directory (they name networks and radios), and are diagnostics only: nothing
 * reads them back for a decision, so a restart or a failed write loses nothing
 * that matters. At most 256 journal lines wait for the disk; past that new
 * events are dropped and counted in the status. At `steer` and `rescue` the
 * coordinator gets what was read and runs its own round beside the loop; its
 * part is in the same status and journal. There the stall watch also samples
 * each client radio every 20 ms on its own timer and hands its fires to the
 * coordinator, which asks the actuator for the move; stalls it held back are
 * journal lines.
 *
 * `stop()` ends the loop and, within 2 s, waits for the round in flight,
 * closes the sender client, writes a final "stopped" status and drains the
 * journal. At `steer` and `rescue` it takes our locks off within that time, and the final
 * status names those that stayed. After that deadline nothing more is written.
 * Switched off at run time, the locks come off first, for up to 40 s; a
 * `stop()` meanwhile cuts that short.
 */

import {
	appendFile,
	chmod,
	mkdir,
	readFile,
	rename,
	unlink,
	writeFile,
} from "node:fs/promises";
import { logger } from "../../../helpers/logger.ts";
import { run } from "../../../helpers/run.ts";
import { isStreamReconcileHoldReleased } from "../../system/stream-reconciliation-latch.ts";
import { normalizeMacAddress } from "../../wifi/wifi-permanent-mac.ts";
import {
	defaultLossWatchDeps,
	LOSS_TICK_MS,
	type LossEvent,
	type LossStatus,
	LossWatch,
	type WatchedRadio,
} from "./loss-watch.ts";
import { type ObserverStatus, RoamingObserver } from "./observer.ts";
import {
	createRadioPort,
	defaultRadioPortDeps,
	type RadioRead,
} from "./radio-port.ts";
import {
	createSenderPort,
	defaultSenderPortDeps,
	type SenderPort,
} from "./sender-port.ts";
import {
	defaultStallWatchDeps,
	STALL_TICK_MS,
	type StallFire,
	type StallHeld,
	type StallRadio,
	type StallStatus,
	type StallStream,
	StallWatch,
} from "./stall-watch.ts";
import {
	createLeftoverSweep,
	createSteering,
	defaultSteerIo,
	leftoversOnFile,
	type SteerIo,
	type SteerPort,
	type StreamSession,
} from "./steer-wiring.ts";

export const WIFI_ROAMING_RUN_DIR = "/run/ceralive/wifi-roaming";
export const ROUND_MS = 1_000;
/** Shutdown waits at most this long for the round in flight and the drain. */
export const STOP_DEADLINE_MS = 2_000;
/** A sender read that has not answered in this long has failed. */
export const SENDER_TIMEOUT_MS = 1_000;
/** Journal lines that may wait for the disk; newer events are dropped past it. */
export const JOURNAL_MAX_PENDING = 256;
/** An unchanged status is still rewritten this often, as a liveness mark. */
export const STATUS_REFRESH_MS = 10_000;
/** The journal keeps at most this many lines; older ones are dropped. */
export const JOURNAL_MAX_LINES = 2_000;

export type WifiRoamingConfig = Readonly<{
	level: "off" | "observe" | "steer" | "rescue";
	exclude?: readonly string[] | undefined;
	/** Whether a planned move may first take its link out of the bond. */
	steer_move_path?: "in-bond" | "mark-first" | "auto" | undefined;
}>;

/** Why the observer does not start, or `null` when it may. */
export function roamingBlocker(
	config: WifiRoamingConfig | undefined,
	twoRadioEnabled: boolean,
): "off" | "two-radio-coordinator-enabled" | null {
	if (
		config?.level !== "observe" &&
		config?.level !== "steer" &&
		config?.level !== "rescue"
	)
		return "off";
	if (twoRadioEnabled) return "two-radio-coordinator-enabled";
	return null;
}

export type RuntimeIo = Readonly<{
	writeStatus(json: string): Promise<void>;
	appendJournal(line: string): Promise<void>;
	/** From now on no file step runs: a write in progress stops at its next step. */
	seal?(): void;
}>;

/**
 * Atomic status writes and a bounded JSONL journal, both 0600 in a 0700
 * directory. Journal writes are serialized and rotation replaces the file
 * atomically, so no line is lost to a race.
 */
/** The file operations `fileIo` uses; a test seam. */
export type FileOps = Readonly<{
	appendFile: typeof appendFile;
	chmod: typeof chmod;
	mkdir: typeof mkdir;
	readFile: typeof readFile;
	rename: typeof rename;
	unlink: typeof unlink;
	writeFile: typeof writeFile;
}>;

const fileOps: FileOps = {
	appendFile,
	chmod,
	mkdir,
	readFile,
	rename,
	unlink,
	writeFile,
};

/**
 * Sealing fences every later step: a file operation already handed to the
 * kernel still completes, but nothing after it (a rename, an append) runs.
 */
export function fileIo(
	dir = WIFI_ROAMING_RUN_DIR,
	fs: FileOps = fileOps,
): RuntimeIo {
	let sealed = false;
	let lines: number | null = null;
	let queue: Promise<void> = Promise.resolve();
	const journal = `${dir}/journal.jsonl`;
	const read = async () =>
		(await fs.readFile(journal, "utf8").catch(() => ""))
			.split("\n")
			.filter(Boolean);
	let prepared = false;
	// Existing files keep their mode on rename and append: set it once.
	const ensureDir = async () => {
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		if (prepared || sealed) return;
		await fs.chmod(dir, 0o700);
		if (sealed) return;
		await fs.chmod(journal, 0o600).catch(() => {
			// No journal yet: it is created 0600.
		});
		prepared = true;
	};
	const discard = (tmp: string) =>
		fs.unlink(tmp).catch(() => {
			// Gone already: nothing was published.
		});
	return {
		seal() {
			sealed = true;
		},
		async writeStatus(json) {
			if (sealed) return;
			await ensureDir();
			if (sealed) return;
			const tmp = `${dir}/status.json.${process.pid}.tmp`;
			await fs.writeFile(tmp, json, { mode: 0o600 });
			// Sealed while writing: the new status is never published.
			if (sealed) {
				await discard(tmp);
				return;
			}
			await fs.rename(tmp, `${dir}/status.json`);
		},
		appendJournal(line) {
			const next = queue.then(async () => {
				if (sealed) return;
				await ensureDir();
				if (sealed) return;
				if (lines === null) lines = (await read()).length;
				if (sealed) return;
				if (lines >= JOURNAL_MAX_LINES) {
					const kept = (await read()).slice(-Math.floor(JOURNAL_MAX_LINES / 2));
					if (sealed) return;
					const tmp = `${journal}.${process.pid}.tmp`;
					await fs.writeFile(tmp, `${kept.join("\n")}\n`, { mode: 0o600 });
					if (sealed) {
						await discard(tmp);
						return;
					}
					await fs.rename(tmp, journal);
					lines = kept.length;
				}
				if (sealed) return;
				await fs.appendFile(journal, `${line}\n`, { mode: 0o600 });
				lines++;
			});
			queue = next.catch(() => {
				// The caller sees the failure; the queue only keeps the order.
			});
			return next;
		},
	};
}

/** The dead-link watch as the runtime drives it. */
export type LossPort = Readonly<{
	watch(radios: readonly WatchedRadio[]): void;
	tick(): Promise<void>;
	/** The tick in flight, if any, settled. */
	settled(): Promise<void>;
	drain(): LossEvent[];
	dropped(): number;
	status(id: string): LossStatus | null;
}>;

/** The stall watch as the runtime drives it. */
export type StallPort = Readonly<{
	watch(radios: readonly StallRadio[]): void;
	tick(): Promise<void>;
	drain(): { fires: StallFire[]; held: StallHeld[]; dropped: number };
	status(id: string): StallStatus | null;
	close(): void;
}>;

export type RuntimeLevel = "observe" | "steer" | "rescue";

export type RuntimeDeps = Readonly<{
	now(): number;
	sender: SenderPort;
	radios: { read(): Promise<RadioRead> };
	loss: LossPort;
	io: RuntimeIo;
	/** The level that moves radios; absent below it. */
	steer?: SteerPort | undefined;
	/** The stall watch, beside `steer`; its fires go to it. */
	stall?: StallPort | undefined;
	/** For the status; by default `steer` with a steer port, else `observe`. */
	level?: RuntimeLevel | undefined;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}>;

export type ObserverRuntime = Readonly<{
	/** One round now; rounds never overlap (a call during one joins it). */
	round(): Promise<void>;
	stop(): Promise<void>;
	/** Switched off while running: our locks come off without haste, then stop. */
	flagOff(): Promise<void>;
	status(): ObserverStatus | null;
	/** A line of the level that moves radios, for the journal. */
	note(line: Readonly<Record<string, unknown>>): void;
}>;

function statusDocument(
	state: "observing" | "stopped",
	startedAt: number,
	status: ObserverStatus | null,
	journalDropped: number,
	lossDropped: number,
	steer: SteerPort | undefined,
	level: RuntimeLevel,
	stallDropped: number | null,
): string {
	const part = steer === undefined ? {} : { steer: steer.status() };
	const stall = stallDropped === null ? {} : { stallDropped };
	return `${JSON.stringify({ level, state, startedAt, journalDropped, lossDropped, ...stall, ...(status ?? {}), ...part }, null, 2)}\n`;
}

export function createObserverRuntime(deps: RuntimeDeps): ObserverRuntime {
	const observer = new RoamingObserver();
	const startedAt = deps.now();
	let stopped = false;
	let stopping: Promise<void> | null = null;
	let offing: Promise<void> | null = null;
	/** Set when the stop deadline passed: nothing is written after it. */
	let sealed = false;
	let inFlight: Promise<void> | null = null;
	/** The last journal append; appends are ordered and never reject. */
	let journalTail: Promise<void> = Promise.resolve();
	let journalPending = 0;
	let journalDropped = 0;
	let lastStatus: { body: string; at: number } | null = null;
	const level: RuntimeLevel =
		deps.level ?? (deps.steer === undefined ? "observe" : "steer");
	/** Stall fires the watch dropped before the runtime took them. */
	let stallDropped = 0;

	/** The observer's status with each radio's dead-link record. */
	const current = (): ObserverStatus | null => {
		const st = observer.status();
		return st
			? {
					...st,
					radios: st.radios.map((r) => ({
						...r,
						loss: deps.loss.status(r.id),
						...(deps.stall === undefined
							? {}
							: { stall: deps.stall.status(r.id) }),
					})),
				}
			: null;
	};

	const document = (state: "observing" | "stopped") =>
		statusDocument(
			state,
			startedAt,
			current(),
			journalDropped,
			deps.loss.dropped(),
			deps.steer,
			level,
			deps.stall === undefined ? null : stallDropped,
		);

	const writeStatus = async (state: "observing" | "stopped") => {
		if (sealed) return;
		const now = deps.now();
		// Compare without the round's time: only a change is worth a write.
		const body = statusDocument(
			state,
			startedAt,
			current() ? { ...(current() as ObserverStatus), at: 0 } : null,
			journalDropped,
			deps.loss.dropped(),
			deps.steer,
			level,
			deps.stall === undefined ? null : stallDropped,
		);
		if (
			state === "observing" &&
			lastStatus?.body === body &&
			now - lastStatus.at < STATUS_REFRESH_MS
		)
			return;
		try {
			await deps.io.writeStatus(document(state));
			lastStatus = { body, at: now };
		} catch (error) {
			logger.debug("wifi-roaming: status write failed", { error });
		}
	};

	const journal = (line: string) => {
		if (journalPending >= JOURNAL_MAX_PENDING) {
			journalDropped++;
			return;
		}
		journalPending++;
		journalTail = journalTail
			.then(() => (sealed ? undefined : deps.io.appendJournal(line)))
			.catch((error: unknown) => {
				logger.debug("wifi-roaming: journal write failed", { error });
			})
			.finally(() => {
				journalPending--;
			});
	};

	const once = async () => {
		await deps.sender.poll();
		if (stopped) return;
		const read = await deps.radios.read();
		if (stopped) return;
		// Every admitted client radio, associated or not: a loss leaves it
		// unassociated, and its record must stay.
		const clients = read.radios.filter((r) => r.reserved === false);
		deps.loss.watch(
			clients.map((r) => ({
				id: r.id,
				permanentMac: r.permanentMac,
				ifname: r.ifname,
				bssid: r.link ? r.link.bssid : null,
				addresses: r.addresses,
			})),
		);
		deps.stall?.watch(
			clients.map((r) => ({
				id: r.id,
				ifname: r.ifname,
				bssid: r.link ? r.link.bssid : null,
			})),
		);
		const events = observer.round({
			at: deps.now(),
			radios: read.radios,
			skipped: read.skipped,
			snapshot: deps.sender.snapshot(),
			sender: deps.sender.view(),
		});
		if (stopped) return;
		for (const event of [...events, ...deps.loss.drain()])
			journal(JSON.stringify(event));
		deps.steer?.round(read, observer.status());
		await writeStatus("observing");
	};

	const round = () => {
		if (stopped) return Promise.resolve();
		inFlight ??= once()
			.catch((error: unknown) => {
				logger.warn(`wifi-roaming: observer round failed: ${error}`);
			})
			.finally(() => {
				inFlight = null;
			});
		return inFlight;
	};

	const handle = deps.setInterval(() => {
		void round();
	}, ROUND_MS);
	const lossHandle = deps.setInterval(() => {
		if (!stopped)
			deps.loss.tick().catch((error: unknown) => {
				logger.debug("wifi-roaming: loss watch failed", { error });
			});
	}, LOSS_TICK_MS);

	/** Fires go to steering; stalls held back are journal lines. */
	const stallTick = async (stall: StallPort) => {
		await stall.tick();
		if (stopped) return;
		const { fires, held, dropped } = stall.drain();
		stallDropped += dropped;
		for (const fire of fires) deps.steer?.stalled(fire);
		for (const { at, ...h } of held)
			journal(
				JSON.stringify({
					at: deps.now(),
					event: "stall-held",
					...h,
					stallAt: at,
				}),
			);
	};
	const { stall } = deps;
	const stallHandle =
		stall === undefined
			? undefined
			: deps.setInterval(() => {
					if (!stopped)
						stallTick(stall).catch((error: unknown) => {
							logger.debug("wifi-roaming: stall watch failed", { error });
						});
				}, STALL_TICK_MS);

	const retire = (why: "stop" | "flag-off") =>
		deps.steer?.stop(why).catch((error: unknown) => {
			logger.warn(`wifi-roaming: steering did not stop cleanly: ${error}`);
		});

	const end = async () => {
		stopped = true;
		const retired = retire("stop");
		deps.clearInterval(handle);
		deps.clearInterval(lossHandle);
		if (stallHandle !== undefined) deps.clearInterval(stallHandle);
		deps.stall?.close();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, STOP_DEADLINE_MS);
		});
		try {
			await Promise.race([
				(async () => {
					await inFlight;
					deps.sender.close();
					// Losses that ended since the last round, including one a tick
					// in flight finishes now, still reach the journal.
					await deps.loss.settled();
					for (const event of deps.loss.drain()) journal(JSON.stringify(event));
					await retired;
					await writeStatus("stopped");
					await journalTail;
				})(),
				deadline,
			]);
		} finally {
			sealed = true;
			deps.io.seal?.();
			clearTimeout(timer);
			deps.sender.close();
		}
	};
	const stop = () => {
		stopping ??= end();
		return stopping;
	};

	return {
		round,
		status: () => observer.status(),
		note: (line) => journal(JSON.stringify({ at: deps.now(), ...line })),
		stop,
		flagOff() {
			// The rounds go on meanwhile: the status shows what is left.
			offing ??= (async () => {
				await retire("flag-off");
				await stop();
			})();
			return offing;
		},
	};
}

let current: ObserverRuntime | null = null;
/** Where the running observer keeps its files. */
let currentDir = WIFI_ROAMING_RUN_DIR;
let sweep: ReturnType<typeof createLeftoverSweep> | null = null;
/** A sweep being started: the file is still being read. */
let sweepStart: Promise<void> | null = null;
let session: () => StreamSession | undefined = () => undefined;

/** The stall watch arms only on a stream that runs. */
export function stallStreamOf(s: StreamSession | undefined): StallStream {
	return { on: s?.state === "streaming", generation: s?.generation ?? 0 };
}

/** Where the level that moves radios learns whether a stream runs. */
export function configureWifiRoaming(options: {
	readonly stream: () => StreamSession;
}): void {
	session = options.stream;
}

/** Whether the observer runs in this process (for tests and diagnostics). */
export function wifiRoamingRunning(): boolean {
	return current !== null;
}

/**
 * Locks of ours that an earlier backend left here are taken off. Which radios
 * and access points is written to the journal in /run only, which is 0600.
 * Returns once the sweep is started, not once it is over.
 */
export function sweepLeftovers(
	dir = WIFI_ROAMING_RUN_DIR,
	steerIo: (dir: string) => SteerIo = defaultSteerIo,
): Promise<void> {
	sweepStart ??= startSweep(dir, steerIo).finally(() => {
		sweepStart = null;
	});
	return sweepStart;
}

async function startSweep(
	dir: string,
	steerIo: (dir: string) => SteerIo,
): Promise<void> {
	if (sweep !== null || !(await leftoversOnFile(dir))) return;
	logger.info("wifi-roaming: taking off locks an earlier start left");
	const files = fileIo(dir);
	const note = (line: Readonly<Record<string, unknown>>) => {
		// One writer per file: the observer's, where it runs.
		if (current !== null) current.note(line);
		else
			files
				.appendJournal(JSON.stringify({ at: Date.now(), ...line }))
				.catch((error: unknown) => {
					logger.debug("wifi-roaming: journal write failed", { error });
				});
	};
	sweep = createLeftoverSweep(steerIo(dir), note);
	void sweep.done.then(({ leftover }) => {
		sweep = null;
		if (leftover.length === 0) return;
		note({ event: "steer-left", leftover });
		logger.warn(`wifi-roaming: locks left on ${leftover.length} radios`);
	});
}

/** How often roaming was switched off. A start that waited reads it again. */
let switchOffs = 0;

/** Start the observer when the runtime config asks for it. */
export async function initWifiRoaming(
	config: WifiRoamingConfig | undefined,
	twoRadioEnabled: boolean,
	dir = WIFI_ROAMING_RUN_DIR,
): Promise<void> {
	if (current) return;
	const blocker = roamingBlocker(config, twoRadioEnabled);
	const before = switchOffs;
	const moving = config?.level === "steer" || config?.level === "rescue";
	if (blocker !== null || !moving) await sweepLeftovers(dir);
	// Switched off meanwhile: the switch-off found nothing running to end.
	if (switchOffs !== before) return;
	if (blocker === "off") return;
	if (blocker !== null) {
		logger.warn(`wifi-roaming: observer not started: ${blocker}`);
		return;
	}
	const exclude = new Set(
		(config?.exclude ?? [])
			.map((mac) => normalizeMacAddress(mac))
			.filter((mac): mac is string => mac !== undefined),
	);
	const now = () => Date.now();
	const level =
		config?.level === "rescue"
			? "rescue"
			: config?.level === "steer"
				? "steer"
				: "observe";
	const sender: SenderPort = createSenderPort({
		...defaultSenderPortDeps(now, SENDER_TIMEOUT_MS),
		...(moving ? { reply: (stats) => steer?.reply(stats) } : {}),
	});
	let stall: StallWatch | undefined;
	const steer = moving
		? createSteering(defaultSteerIo(dir), {
				movePath: config?.steer_move_path ?? "auto",
				mode: level === "rescue" ? "rescue" : "steer",
				stallCurrent: (fire) => stall?.current(fire) ?? false,
				stream: () => session(),
				poll: () => sender.poll(),
				journal: (line) => runtime.note(line),
			})
		: undefined;
	// The rescue level only: at steer the pair rules keep their partner checks.
	if (steer !== undefined && level === "rescue")
		stall = new StallWatch(
			defaultStallWatchDeps(
				() => stallStreamOf(session()),
				(radio, ifname) => steer.hold(radio, ifname),
			),
		);
	const runtime: ObserverRuntime = createObserverRuntime({
		now,
		sender,
		radios: createRadioPort(defaultRadioPortDeps(run, now, exclude)),
		loss: new LossWatch(defaultLossWatchDeps(now)),
		io: fileIo(dir),
		steer,
		stall,
		level,
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
	});
	current = runtime;
	currentDir = dir;
	logger.info(
		level === "steer"
			? "wifi-roaming: started (level steer, moves and locks radios)"
			: level === "rescue"
				? "wifi-roaming: started (level rescue, moves a radio only when it stalls)"
				: "wifi-roaming: observer started (level observe, acts on nothing)",
	);
}

/**
 * The level was set to off in a running backend. A lock of ours comes off once
 * its radio is not in an attempt, for up to 40 s; nothing else is touched.
 * With nothing running there is nothing to end.
 *
 * Before boot has asked the engine what the stream is, steering has not run a
 * round and its end reaches no radio. What an earlier start left is then swept
 * as at a start with level off, once boot has asked.
 *
 * Settles once no sweep runs any more either, this one or one that the start
 * began and did not wait for: until then our locks may still be on a radio.
 */
export async function turnOffWifiRoaming(): Promise<void> {
	switchOffs++;
	const runtime = current;
	if (runtime !== null) {
		logger.info("wifi-roaming: switched off");
		const early = !isStreamReconcileHoldReleased();
		await runtime.flagOff();
		if (current === runtime) current = null;
		if (early && current === null) await sweepLeftovers(currentDir);
	}
	await sweepStart;
	await sweep?.done;
}

/** Stop the observer and drain its round in flight; a no-op when off. */
export async function stopWifiRoaming(): Promise<void> {
	const runtime = current;
	current = null;
	await Promise.all([sweep?.stop(), runtime?.stop()]);
}
