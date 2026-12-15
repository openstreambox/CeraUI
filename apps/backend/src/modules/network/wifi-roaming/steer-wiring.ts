/**
 * The one place where the level that moves radios meets the box: it opens the
 * bus for the actuator, sets the link marks, follows the Wi-Fi client and reads
 * the box's own state, and hands all of it to the coordinator.
 *
 * Built only for the levels `steer` and `rescue`, or while locks of an
 * earlier backend are taken off; nothing here runs by being loaded.
 */

import { readFileSync, readlinkSync } from "node:fs";
import {
	createDbusTransport,
	type DbusTransport,
} from "@ceralive/modem-control/transport";
import type { SenderStats } from "@ceraui/srtla-send/control";
import { logger } from "../../../helpers/logger.ts";
import { monotonicMs } from "../../../helpers/monotonic-clock.ts";
import { argMatch, ID_RE, run } from "../../../helpers/run.ts";
import { getms } from "../../../helpers/time.ts";
import { resolveSystemBusAddress } from "../../bluetooth/bluetooth-constants.ts";
import { isBindMapWriterSettled } from "../../streaming/bind-map-writer.ts";
import { isStreamReconcileHoldReleased } from "../../system/stream-reconciliation-latch.ts";
import { wifiRadioPublicationPending } from "../../wifi/wifi-adapter-admission.ts";
import { getPersistedWifiAdapterModes } from "../../wifi/wifi-adapter-mode-intent.ts";
import { wifiMutationSnapshot } from "../../wifi/wifi-mutation-tokens.ts";
import { normalizeMacAddress } from "../../wifi/wifi-permanent-mac.ts";
import { readBoottime } from "../clat-translation.ts";
import { listAdoption } from "../roaming-list-adoption.ts";
import {
	cancelRoamingMoveMark,
	clearRoamingMoveMarks,
	noteRoamingDeliveryReport,
	onRoamingMoveMarkChange,
	releaseRoamingMoveMark,
	renewRoamingMoveMark,
	roamingMoveMarkState,
	roamingReadmissionHold,
	roamingReadmissions,
	setRoamingMoveMark,
} from "../roaming-move-mark.ts";
import {
	CALL_TIMEOUT_MS,
	type SupplicantStateSink,
	WifiSupplicantStateFeed,
} from "../wifi-supplicant-state.ts";
import {
	devKmsg,
	ifnamesOfDevice,
	watchKernelFaults,
} from "./kernel-faults.ts";
import {
	type ActuatorDeps,
	createNmActuator,
	installedNmVersion,
	ownedFileStore,
	randomNonce,
} from "./nm-actuator.ts";
import type { ObserverStatus } from "./observer.ts";
import { apOnPhyOf, parseIwDev, type RadioRead } from "./radio-port.ts";
import { startTimeOf } from "./sender-port.ts";
import type { StallFire } from "./stall-watch.ts";
import {
	SteerCoordinator,
	type SteerCoordinatorDeps,
	type SteerLine,
	type SteerStatus,
	type SteerView,
} from "./steer-coordinator.ts";
import { type LoopTimers, SteerLoop, SteerMarkPoll } from "./steer-loop.ts";
import type { MarkPort } from "./steer-mark-first.ts";
import type { SteerMode } from "./steer-policy.ts";
import type { MovePath } from "./steer-receipt.ts";
import { FLAG_OFF_MS, ownedLeft, type RetireWhy } from "./steer-retire.ts";
import type { StreamView } from "./steer-sender.ts";

/** Wi-Fi work by a person or another part keeps the radios quiet this long. */
export const WIFI_QUIET_MS = 60_000;
/** A bus that could not be opened is tried again this much later. */
export const CONNECT_AGAIN_MS = 5_000;
/** At shutdown the locks have this long; the status and journal the rest. */
export const STEER_STOP_MS = 1_600;
const IW_TIMEOUT_MS = 2_000;

/** What the streaming module says about the stream. */
export type StreamSession = Readonly<{ state: string; generation: number }>;

/** Everything outside this module that it needs; a test seam. */
export type SteerIo = Readonly<{
	transport: DbusTransport;
	actuator: Omit<ActuatorDeps, "now" | "transport">;
	marks: MarkPort & {
		readmissions: SteerCoordinatorDeps["marks"]["readmissions"];
		clear(why: RetireWhy): void;
		onChange(listener: () => void): () => void;
		report(stats: SenderStats): void;
	};
	feed(
		sink: SupplicantStateSink,
	): Pick<WifiSupplicantStateFeed, "connected" | "start" | "stop">;
	lists: SteerCoordinatorDeps["lists"];
	wifiWork: SteerCoordinatorDeps["wifiWork"];
	/** `iw dev`; rejects when it cannot be read. */
	devs(): Promise<string>;
	/** Permanent MACs of radios set up as a hotspot, normalized. */
	hotspotModes(): ReadonlySet<string>;
	publishing(): boolean;
	/**
	 * Boot has asked the engine what the stream is (the reconcile returned or
	 * threw). Before that the stream reads idle without proof, so no round runs:
	 * nothing is locked, moved or swept until it is true.
	 */
	settled(): boolean;
	now(): number;
	monotonicMs(): number | undefined;
	timers: LoopTimers;
	/** Driver faults from the kernel log, until the returned stop. */
	kernelFaults(
		onFault: (ifname: string, device: string, ageMs: number) => void,
	): () => void;
}>;

export type SteerOptions = Readonly<{
	movePath: MovePath | "auto";
	/** `rescue`: only the stall watch's moves. Default `steer`. */
	mode?: SteerMode | undefined;
	/** The stall watch's fire still stands: nothing came in since. */
	stallCurrent?: ((fire: StallFire) => boolean) | undefined;
	stream(): StreamSession | undefined;
	poll(): Promise<void>;
	journal(line: SteerLine): void;
}>;

export type SteerPort = Readonly<{
	/** The observer read the radios: run a round on that. */
	round(read: RadioRead, status: ObserverStatus | null): void;
	/** A reply of the owned sender, or null when it is gone. */
	reply(stats: SenderStats | null): void;
	/** The stall watch fired; nothing once the port is stopping. */
	stalled(fire: StallFire): void;
	/** Why the stall watch may not fire on a radio now, or null. */
	hold(radio: string, ifname: string): Promise<string | null>;
	/**
	 * Take our locks off, for good. `flag-off`: an attempt in flight may end
	 * first, and a link that was taken out must be seen back, or its stream be
	 * over. A `stop` meanwhile cuts that short.
	 */
	stop(why: RetireWhy): Promise<void>;
	status(): SteerStatus;
}>;

/** Only a stream that is surely off is idle. */
export function streamViewOf(s: StreamSession | undefined): StreamView {
	if (s === undefined) return { state: "starting", epoch: 0 };
	return {
		state: s.state === "idle" || s.state === "streaming" ? s.state : "starting",
		epoch: s.generation,
	};
}

const failed = (error: unknown) =>
	logger.warn(`wifi-roaming: steering failed: ${error}`);

function assemble(
	io: SteerIo,
	options: SteerOptions,
	round: (c: SteerCoordinator, view: SteerView) => Promise<void>,
) {
	const { marks, timers, transport } = io;
	let triedMs: number | null = null;
	let opened = false;
	/** The first connection is made here; the transport repairs it later. */
	const connect = () => {
		if (opened || (triedMs !== null && io.now() - triedMs < CONNECT_AGAIN_MS))
			return;
		triedMs = io.now();
		transport.connect().then(
			() => {
				opened = true;
			},
			(error: unknown) => {
				logger.debug("wifi-roaming: no bus", { error });
			},
		);
	};
	const actuator = createNmActuator({
		...io.actuator,
		transport,
		now: io.now,
	});
	const stream = () => streamViewOf(options.stream());
	/** The links this process took out. */
	const out = new Set<string>();
	const poll = new SteerMarkPoll({
		out: () => [...out].some((i) => marks.state(i)?.state === "marked"),
		streaming: () => stream().state !== "idle",
		poll: options.poll,
		timers,
		failed,
	});
	const feed = io.feed({
		state: (ifname, state) => coordinator.clientState(ifname, state),
		reason: (ifname, reason) => coordinator.clientReason(ifname, reason),
		reset: () => coordinator.clientReset(),
	});
	const coordinator: SteerCoordinator = new SteerCoordinator({
		actuator,
		marks: {
			set(iface, ifindex) {
				const r = marks.set(iface, ifindex);
				if (r.ok) out.add(iface);
				poll.check();
				return r;
			},
			renew: (iface) => marks.renew(iface),
			release: (iface) => marks.release(iface),
			cancel: (iface) => marks.cancel(iface),
			state: (iface) => marks.state(iface),
			holding: () => marks.holding(),
			readmissions: () => marks.readmissions(),
		},
		movePath: options.movePath,
		...(options.mode === undefined ? {} : { mode: options.mode }),
		...(options.stallCurrent === undefined
			? {}
			: { stallCurrent: options.stallCurrent }),
		poll: options.poll,
		stream,
		lists: io.lists,
		feedConnected: () => feed.connected,
		wifiWork: io.wifiWork,
		reserved: async (radios) => {
			try {
				const devs = parseIwDev(await io.devs());
				// One that was set up a moment ago need not be up yet.
				const modes = io.hotspotModes();
				return radios.some(
					({ identity: { ifname, permMac } }) =>
						modes.has(normalizeMacAddress(permMac) ?? "") ||
						apOnPhyOf(devs, ifname).apOnPhy !== false,
				);
			} catch {
				return true;
			}
		},
		now: io.now,
		boottimeMs: io.actuator.boottimeMs,
		monotonicMs: io.monotonicMs,
		wait: (ms) => new Promise((done) => timers.after(ms, done)),
		journal: (line) => {
			options.journal(line);
			loop.arm();
		},
		record: (line) => options.journal(line),
		again: () => loop.again(),
	});
	const loop: SteerLoop = new SteerLoop({
		round: (view) => {
			// The observer's next read or the sweep's next second asks again.
			if (!io.settled()) return Promise.resolve();
			connect();
			poll.check();
			return round(coordinator, view);
		},
		runner: coordinator.runner,
		timers,
		failed,
	});
	const close = () => {
		actuator.dispose();
		transport.disconnect().catch((error: unknown) => {
			logger.debug("wifi-roaming: bus not closed", { error });
		});
	};
	return { coordinator, feed, loop, poll, close };
}

/** After the end, how often links still out are looked for. */
const LINK_READ_MS = 1_000;

/** The levels `steer` and `rescue`. */
export function createSteering(io: SteerIo, options: SteerOptions): SteerPort {
	const s = assemble(io, options, (c, view) => c.round(view));
	const { coordinator, loop, poll, feed } = s;
	const { timers } = io;
	const offChange = io.marks.onChange(() => poll.check());
	let stopping = false;
	let closed = false;
	const stopped = Promise.withResolvers<void>();
	/** The sender's reports, which show a link back, end with this port. */
	const linksBack = async () => {
		const back = Promise.withResolvers<void>();
		const check = () => {
			if (io.marks.readmissions().length === 0) back.resolve();
		};
		const cancel = timers.every(LINK_READ_MS, check);
		check();
		await Promise.race([back.promise, stopped.promise]);
		cancel();
	};
	feed.start();
	const offFaults = io.kernelFaults((ifname, device, ageMs) =>
		coordinator.fault(ifname, device, ageMs),
	);
	return {
		round(read, status) {
			void loop.round(viewOf(io, read, status));
		},
		reply(stats) {
			if (stats !== null) io.marks.report(stats);
			coordinator.senderReply(stats);
		},
		stalled(fire) {
			if (!stopping) coordinator.stalled(fire);
		},
		hold: (radio, ifname) =>
			stopping ? Promise.resolve("stopped") : coordinator.hold(radio, ifname),
		status: () => coordinator.status(),
		async stop(why) {
			// Nothing new from here on; then the links, then the locks.
			const retired = coordinator.stop(
				why,
				why === "stop" ? STEER_STOP_MS : FLAG_OFF_MS,
			);
			if (!stopping) {
				stopping = true;
				io.marks.clear(why);
				offChange();
				offFaults();
				poll.stop();
				// The bus closes below: a round still reading ends with it.
				void loop.stop();
			}
			if (why === "stop") stopped.resolve();
			await retired;
			if (!closed) {
				closed = true;
				feed.stop().catch(failed);
				s.close();
			}
			if (why === "flag-off") await linksBack();
		},
	};
}

/**
 * The other levels: take off what an earlier backend left on this box, and
 * end. Nothing is moved or locked.
 */
export function createLeftoverSweep(
	io: SteerIo,
	journal: (line: SteerLine) => void,
): Readonly<{ done: Promise<SteerStatus>; stop(): Promise<void> }> {
	const s = assemble(
		io,
		{
			movePath: "in-bond",
			stream: () => undefined,
			poll: async () => undefined,
			journal,
		},
		(c) => c.sweepOnly(),
	);
	const { coordinator, loop } = s;
	const over = Promise.withResolvers<SteerStatus>();
	const end = (cancel: () => void) => {
		cancel();
		s.close();
		over.resolve(coordinator.status());
	};
	const cancel = io.timers.every(1_000, () => {
		// Asked outside the round, which may never come back.
		if (!coordinator.sweep.ended(coordinator.runner.requested)) {
			void loop
				.round({ radios: [], skipped: [], publishing: false })
				.then(() => loop.arm());
			return;
		}
		coordinator.end();
		void loop.stop();
		end(cancel);
	});
	return {
		done: over.promise,
		async stop() {
			coordinator.end();
			void loop.stop();
			end(cancel);
		},
	};
}

/** An earlier backend's locks may still be on this box. */
export async function leftoversOnFile(dir?: string): Promise<boolean> {
	return ownedLeft(await ownedFileStore(dir).read());
}

function viewOf(
	io: SteerIo,
	read: RadioRead,
	status: ObserverStatus | null,
): SteerView {
	const hotspots = io.hotspotModes();
	return {
		radios: read.radios.map((r) => {
			const seen = status?.radios.find((x) => x.id === r.id);
			return {
				ifname: r.ifname,
				permanentMac: r.permanentMac,
				reserved: r.reserved,
				hotspotMode: hotspots.has(r.permanentMac),
				signalDbm: seen?.signalDbm ?? null,
				slopeDbPerS: seen?.slopeDbPerS ?? null,
			};
		}),
		skipped: read.skipped,
		publishing: io.publishing(),
	};
}

// ── The box ─────────────────────────────────────────────────────────────────

const text = (path: string): string | null => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

const orUndefined = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch {
		return undefined;
	}
};

/** The box this backend runs on. */
export function defaultSteerIo(dir?: string): SteerIo {
	const busAddress = resolveSystemBusAddress();
	return {
		transport: createDbusTransport({
			busAddress,
			callTimeoutMs: CALL_TIMEOUT_MS,
		}),
		actuator: {
			instance: randomNonce(),
			run,
			boottimeMs: () => {
				const s = readBoottime();
				return s === undefined ? undefined : Math.round(s * 1000);
			},
			readIfindex: (ifname) => {
				// The name comes from the bus: it must not lead out of the directory.
				const name = orUndefined(() => argMatch(ID_RE, ifname));
				if (name === undefined) return null;
				const n = Number(text(`/sys/class/net/${name}/ifindex`) ?? Number.NaN);
				return Number.isInteger(n) && n > 0 ? n : null;
			},
			readProcessStart: (pid) => {
				const stat = text(`/proc/${pid}/stat`);
				return stat === null ? null : (startTimeOf(stat) ?? null);
			},
			readBootId: () => text("/proc/sys/kernel/random/boot_id")?.trim() ?? null,
			readProcessExe: (pid) =>
				orUndefined(() => readlinkSync(`/proc/${pid}/exe`)) ?? null,
			readInstalledVersion: () => installedNmVersion(),
			owned: ownedFileStore(dir),
			nonce: randomNonce,
		},
		marks: {
			set: (iface, ifindex) => setRoamingMoveMark(iface, { ifindex }),
			renew: (iface) => {
				renewRoamingMoveMark(iface);
			},
			release: releaseRoamingMoveMark,
			cancel: cancelRoamingMoveMark,
			state: roamingMoveMarkState,
			holding: roamingReadmissionHold,
			readmissions: roamingReadmissions,
			clear: (why) => clearRoamingMoveMarks(why === "stop" ? "stopped" : why),
			onChange: onRoamingMoveMarkChange,
			report: noteRoamingDeliveryReport,
		},
		feed: (sink) =>
			new WifiSupplicantStateFeed({
				createTransport: () =>
					createDbusTransport({
						busAddress,
						reconnect: { enabled: false },
						callTimeoutMs: CALL_TIMEOUT_MS,
					}),
				sink,
				now: () => Date.now(),
				setTimeout: (callback, ms) => setTimeout(callback, ms),
				clearTimeout: (timer) => clearTimeout(timer),
			}),
		lists: (report) => {
			const { adoptedMs, pending } = listAdoption(report);
			return { adoptedMs, pending: pending || !isBindMapWriterSettled() };
		},
		wifiWork: () => {
			// Our own switch-off does not hold back the sweep that comes after it.
			const { outstanding, generation, lastReleaseMs } =
				wifiMutationSnapshot("roaming-off");
			return {
				quiet:
					outstanding.length > 0 ||
					(lastReleaseMs !== undefined &&
						getms() - lastReleaseMs < WIFI_QUIET_MS),
				generation,
			};
		},
		devs: () => run("iw", ["dev"], { timeout: IW_TIMEOUT_MS, quiet: true }),
		hotspotModes: () =>
			new Set(
				Object.entries(getPersistedWifiAdapterModes()).flatMap(
					([key, mode]) => {
						const mac = normalizeMacAddress(key.split("@")[0] ?? "");
						return mode === "station" || mac === undefined ? [] : [mac];
					},
				),
			),
		publishing: wifiRadioPublicationPending,
		settled: isStreamReconcileHoldReleased,
		now: () => performance.now(),
		monotonicMs: () => orUndefined(monotonicMs),
		kernelFaults: (onFault) =>
			watchKernelFaults({
				log: devKmsg,
				ifnamesOf: (device) => ifnamesOfDevice(device),
				onFault,
				monotonicMs: () => orUndefined(monotonicMs),
				after: (ms, go) => {
					const timer = setTimeout(go, ms);
					return () => clearTimeout(timer);
				},
				failed: (error) => {
					logger.debug("wifi-roaming: kernel log not read", { error });
				},
			}),
		timers: {
			after: (ms, go) => {
				const timer = setTimeout(go, ms);
				return () => clearTimeout(timer);
			},
			every: (ms, go) => {
				const timer = setInterval(go, ms);
				return () => clearInterval(timer);
			},
		},
	};
}
