import {
	buildSrtlaSendArgs,
	controlSocketPath,
} from "@ceraui/srtla-send/sender";
import { logger } from "../../helpers/logger.ts";
import {
	type SupervisedHandle,
	superviseWorker,
} from "../../helpers/spawn-policy.ts";
import { getConfig } from "../config.ts";
import { InterfaceReplacedError } from "../network/interface-effect.ts";
import { onNetworkInterfacesChange } from "../network/network-interfaces.ts";
import { getRelays } from "../remote/remote-relays.ts";
import { setup } from "../setup.ts";
import { closeAdapterLeases } from "../streaming/adapter-leases.ts";
import {
	defaultBindMapSpawnDeps,
	resolveBindMapArgs,
} from "../streaming/bind-map-spawn.ts";
import { SRTLA_LISTEN_PORT } from "../streaming/constants.ts";
import { setForwardActive } from "../streaming/forward-activity.ts";
import {
	countStartedStream,
	MODEM_TRANSITION_ACTIVE,
	STREAMING_ACTIVE,
	tryAcquireLifecycle,
} from "../streaming/lifecycle-admission.ts";
import {
	srtlaStatsFile,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../streaming/link-telemetry.ts";
import {
	awaitRecoveryBarrier,
	isRecoveryPending,
} from "../streaming/recovery-barrier.ts";
import {
	getLastPublishedBond,
	onBondRepublished,
	resolveSrtla,
	runWithCurrentBond,
	runWithPublishedBond,
} from "../streaming/srtla.ts";
import { getStreamLifecycleState } from "../streaming/stream-lifecycle-status.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import { srtlaSendExec } from "../streaming/streamloop/exec-paths.ts";
import {
	spawnForwardLoop,
	stopProcessAndWait,
} from "../streaming/streamloop/process-runner.ts";
import { prepareSrtlaIpAddresses } from "../streaming/streamloop/srtla-ip-preparation.ts";
import { resolveStreamEndpoint } from "../streaming/transport/resolve-endpoint.ts";
import { carryingTracker } from "../system/carrying.ts";
import { isUpdating } from "../system/software-updates.ts";
import { admitAndPrepareStreamStart } from "../system/update-orchestrator/runtime.ts";
import {
	createSrtForwardController,
	forwardSenderPort,
	forwardUrls,
} from "./srt-forward-core.ts";

// An unadmitted phone must never feed the encoder sender socket.
const FORWARD_PORT = forwardSenderPort(SRTLA_LISTEN_PORT);
let stop: (() => Promise<void>) | undefined;

/** Only the refusal codes this module throws reach the log. A dependency's
 * error text can carry a receiver hostname or stream ID, even one shaped like
 * a token, so any other error is reported by its kind. */
const OWN_REASONS: ReadonlySet<string> = new Set([
	"srt_forward_port_collision",
	"srt_forward_requires_srtla",
	"receiver_changed",
	"stream_or_update_busy",
	"update_or_recovery_busy",
	"sender_start_failed",
	"listener_start_failed",
	"forward_status_unreadable",
	MODEM_TRANSITION_ACTIVE,
	STREAMING_ACTIVE,
	// The bonded sender's IP list preparation: no uplink to send on.
	"no_available_network_connections",
]);
function reasonToken(error: unknown, fallback: string): string {
	const message = error instanceof Error ? error.message : "";
	return OWN_REASONS.has(message) ? message : fallback;
}

/** A failed attempt must clean up before rejecting. Only the backend owns this
 * listener; restarting it never restarts the encoder or backend service. */
export function superviseForwardListener(deps: {
	report(state: boolean | null): void;
	/** Resolves with the reason the attempt ended, as a fixed token. */
	attempt(
		signal: AbortSignal,
		accepted: () => void,
	): Promise<string | undefined>;
	schedule?: typeof setTimeout;
}) {
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = Promise.resolve();
	let failures = 0;
	const run = async () => {
		let reason = "attempt_ended";
		let failed = false;
		try {
			reason =
				(await deps.attempt(abort.signal, () => {
					failures = 0;
				})) || reason;
		} catch (error) {
			failed = true;
			reason = reasonToken(error, "attempt_failed");
		}
		if (abort.signal.aborted) return;
		deps.report(false);
		const delay = Math.min(8000, 250 * 2 ** Math.min(failures++, 5));
		const line = `SRT forwarding listener restarting in ${delay} ms: ${reason}`;
		if (failed) logger.warn(line);
		else logger.info(line);
		timer = (deps.schedule ?? setTimeout)(() => {
			running = run();
		}, delay);
	};
	running = run();
	return {
		ready: running,
		stop: async () => {
			abort.abort();
			clearTimeout(timer);
			await running;
			deps.report(false);
		},
	};
}

/** No engine calls. Only a caller on the explicitly configured LAN address. */
export async function initSrtForward(): Promise<void> {
	if (!setup.srt_forward || stop) return;
	const report = (state: boolean | null) =>
		carryingTracker.session("srt-forward", state, performance.now());
	report(false);
	const supervisor = superviseForwardListener({
		report,
		attempt: (signal, accepted) => runForwardAttempt(signal, runtime, accepted),
	});
	stop = async () => {
		await supervisor.stop();
		stop = undefined;
	};
	// Boot does not wait for a phone, relay DNS, or a retry timer.
}

const runtime = {
	getConfig,
	getRelays,
	resolveSrtla,
	prepareSrtlaIpAddresses,
	resolveBindMapArgs,
	spawnForwardLoop,
	onNetworkInterfacesChange,
	onBondRepublished,
	startLinkTelemetry,
	stopLinkTelemetry,
	superviseWorker,
	awaitRecoveryBarrier,
	isUpdating,
	getIsStreaming,
	getStreamLifecycleState,
	admitAndPrepareStreamStart,
	isRecoveryPending,
	readIps: () => Bun.file(setup.ips_file ?? "").text(),
};

export async function runForwardAttempt(
	signal: AbortSignal,
	deps = runtime,
	accepted: () => void = () => {
		/* Optional session observer. */
	},
): Promise<string | undefined> {
	const input = setup.srt_forward;
	if (!input || signal.aborted) return undefined;
	const report = (state: boolean | null) =>
		carryingTracker.session("srt-forward", state, performance.now());
	if (input.port === FORWARD_PORT || input.port === SRTLA_LISTEN_PORT)
		throw Error("srt_forward_port_collision");
	// Re-read receiver selection and DNS on every listener/session attempt.
	const selection = () => {
		const c = deps.getConfig();
		return JSON.stringify([
			c.relay_protocol,
			c.relay_server,
			c.relay_account,
			c.srtla_addr,
			c.srtla_port,
			c.srt_streamid,
			c.relay_streamid_override,
			c.srt_latency,
			deps.getRelays(),
		]);
	};
	const selected = selection();
	const config = deps.getConfig();
	if (config.relay_protocol && config.relay_protocol !== "srtla")
		throw Error("srt_forward_requires_srtla");
	const endpoint = resolveStreamEndpoint(
		{
			...(config.relay_server !== undefined
				? { relay_server: config.relay_server }
				: {}),
			...(config.relay_account !== undefined
				? { relay_account: config.relay_account }
				: {}),
			...(config.srtla_addr !== undefined
				? { srtla_addr: config.srtla_addr }
				: {}),
			...(config.srtla_port !== undefined
				? { srtla_port: config.srtla_port }
				: {}),
			...(config.srt_streamid !== undefined
				? { srt_streamid: config.srt_streamid }
				: {}),
			...(config.relay_streamid_override !== undefined
				? { relay_streamid_override: config.relay_streamid_override }
				: {}),
		},
		deps.getRelays(),
	);
	let address = "";
	let transmitter: SupervisedHandle | undefined;
	let stopping = false;
	let restarting = false;
	let rejectAttempt!: () => void;
	const ended = new Promise<void>((resolve) => {
		rejectAttempt = resolve;
	});
	let admissionRelease: (() => void) | undefined;
	const releaseForwardAdmission = () => {
		admissionRelease?.();
		admissionRelease = undefined;
	};
	let relayAccepted = false;
	let publisherAccepted = false;
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	// Session observability: the first reason wins, later teardown echoes don't.
	let endReason: string | undefined;
	let inputAcceptedAt: number | undefined;
	const reset = (reason: string) => {
		if (!stopping) {
			endReason ??= reason;
			restarting = true;
			rejectAttempt();
		}
	};
	// A stop is the session's end reason, even if the input drops during shutdown.
	const onAbort = () => {
		endReason ??= "stopped";
		rejectAttempt();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	const controller = createSrtForwardController({
		report: (state) => {
			if (state === true) {
				if (restarting || stopping) return;
				publisherAccepted = true;
				if (!relayAccepted) return;
			}
			report(state);
		},
		admit: async () => {
			await deps.awaitRecoveryBarrier();
			if (selection() !== selected) throw Error("receiver_changed");
			if (
				deps.isUpdating() ||
				deps.getIsStreaming() ||
				deps.getStreamLifecycleState() !== "idle"
			)
				throw Error("stream_or_update_busy");
			const admission = tryAcquireLifecycle("streaming");
			if (!admission.admitted) throw Error(admission.refusal);
			try {
				const update = await deps.admitAndPrepareStreamStart();
				if (!update.allowed || deps.isRecoveryPending())
					throw Error("update_or_recovery_busy");
				setForwardActive(true);
				admissionRelease = () => admission.lease.release();
				return () => {
					setForwardActive(false);
					releaseForwardAdmission();
				};
			} catch (error) {
				admission.lease.release();
				throw error;
			}
		},
		start: async () => {
			address = await deps.resolveSrtla(endpoint.srtlaAddr);
			// Publication holds the bonded adapters for the verified link classes.
			// Until link telemetry owns them, a failed start releases them here.
			const released = async (error: unknown): Promise<never> => {
				await closeAdapterLeases();
				throw error;
			};
			await deps.prepareSrtlaIpAddresses(address).catch(released);
			const admittedBond = getLastPublishedBond();
			const bind = await deps
				.resolveBindMapArgs(
					srtlaSendExec,
					defaultBindMapSpawnDeps(() => admittedBond),
				)
				.catch(released);
			const refreshPurpose = bind.includes("--allow-empty-bond")
				? "refresh"
				: "launch";
			const stats = srtlaStatsFile(FORWARD_PORT);
			const socket = controlSocketPath(FORWARD_PORT);
			const ips = await deps.readIps().catch(released);
			// The sender starts only on the bond whose netdevs were published.
			let sender: ReturnType<typeof deps.spawnForwardLoop>;
			try {
				sender = runWithCurrentBond(admittedBond, () =>
					deps.spawnForwardLoop(
						srtlaSendExec,
						[
							...buildSrtlaSendArgs({
								listenPort: FORWARD_PORT,
								srtlaHost: address,
								srtlaPort: endpoint.srtlaPort,
								ipsFile: setup.ips_file,
								statsFile: stats,
								controlSocket: socket,
								execPath: setup.srtla_path,
							}),
							...bind,
						],
						() => {
							/* Raw stderr may contain credentials; lifecycle observes process exit. */
						},
					),
				);
			} catch (error) {
				return released(error);
			}
			let retired = false;
			// A reload the bond check refused is still owed to this sender.
			let hupOwed = false;
			let refresh = Promise.resolve();
			const remove = deps.onNetworkInterfacesChange(() => {
				refresh = refresh.then(async () => {
					if (retired) return;
					try {
						const publication = await deps.prepareSrtlaIpAddresses(
							address,
							undefined,
							refreshPurpose,
						);
						// An owed reload is paid only by a list that reached disk.
						const wroteList =
							publication.ok ||
							publication.reason === "unmappable" ||
							publication.reason === "sidecar_write_failed";
						if (
							!retired &&
							(publication.changed || (hupOwed && wroteList)) &&
							sender.proc.exitCode === null &&
							sender.proc.signalCode === null
						) {
							hupOwed = true;
							runWithPublishedBond(() => sender.proc.kill("SIGHUP"));
							hupOwed = false;
						}
					} catch (error) {
						// A replaced netdev is reread; that netif change refreshes again
						// and delivers any reload still owed.
						if (error instanceof InterfaceReplacedError) return;
						if (!retired) reset("bond_refresh_failed");
					}
				});
				return refresh;
			});
			// The writer's own repair of the files reloads this sender too: a changed
			// list always, an unchanged one when a reload is still owed, without
			// waiting for another netif change.
			const unwatch = deps.onBondRepublished((changed) => {
				refresh = refresh.then(() => {
					if (
						(!changed && !hupOwed) ||
						retired ||
						sender.proc.exitCode !== null ||
						sender.proc.signalCode !== null
					)
						return;
					try {
						hupOwed = true;
						runWithPublishedBond(() => sender.proc.kill("SIGHUP"));
						hupOwed = false;
					} catch (error) {
						// Refused: still owed, paid by the next written refresh or repair.
						if (error instanceof InterfaceReplacedError) return;
						if (!retired) reset("bond_reload_failed");
					}
				});
			});
			sender.exitListeners.push(() => {
				if (!retired) reset("sender_exited");
			});
			try {
				deps.startLinkTelemetry(stats, ips.split("\n"), {
					controlSocket: socket,
					// Only the sender this attempt launched may confirm a held adapter.
					senderPid: sender.proc.pid,
					senderExecutable: srtlaSendExec,
				});
				await Bun.sleep(0);
				if (sender.proc.exitCode !== null) throw Error("sender_start_failed");
			} catch (error) {
				retired = true;
				remove();
				unwatch();
				await refresh;
				deps.stopLinkTelemetry(true);
				await stopProcessAndWait(sender);
				throw error;
			}
			return {
				stop: async () => {
					retired = true;
					remove();
					unwatch();
					await refresh;
					deps.stopLinkTelemetry(true);
					await stopProcessAndWait(sender);
				},
			};
		},
	});

	try {
		const urls = forwardUrls(input, {
			port: FORWARD_PORT,
			streamid: endpoint.streamid,
			latency: config.srt_latency ?? 2000,
			maxbw: input.maxbw,
			...(input.relay_passphrase ? { passphrase: input.relay_passphrase } : {}),
		});
		// Give the supervisor a redacted identity too: readiness/shutdown errors
		// include its argv. Only the spawn closure receives the private URLs.
		const argv = ["srt-live-transmit", urls.input, urls.output];
		transmitter = deps.superviseWorker(
			["srt-live-transmit", "[private endpoints]"],
			{
				waitForReady: async (proc) => {
					await Bun.sleep(100);
					if (proc.exitCode !== null || proc.signalCode !== null)
						throw Error("listener_start_failed");
				},
				spawn: () =>
					Bun.spawn(argv, {
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					}),
			},
		);
		void new Response(transmitter.proc.stdout).text();
		const stderr = transmitter.proc.stderr;
		if (!stderr) throw Error("forward_status_unreadable");
		void (async () => {
			const decoder = new TextDecoder();
			let pending = "";
			for await (const chunk of stderr) {
				pending += decoder.decode(chunk, { stream: true });
				while (pending.includes("\n")) {
					const end = pending.indexOf("\n");
					const line = pending.slice(0, end);
					pending = pending.slice(end + 1);
					if (stopping || restarting) continue;
					if (line.includes("Accepted SRT source connection")) {
						if (connectTimer) continue;
						// srt-live-transmit drops source input until its target is
						// connected, so the session starts at a later keyframe.
						inputAcceptedAt = performance.now();
						logger.info("SRT forwarding input accepted");
						connectTimer = setTimeout(
							() => reset("output_connect_timeout"),
							10000,
						);
						void controller.publisher(true).catch((error) => {
							reset(`start_failed${failureSuffix(error)}`);
						});
					} else if (line.includes("SRT target connected")) {
						if (!relayAccepted) countStartedStream();
						if (inputAcceptedAt !== undefined && !relayAccepted)
							logger.info(
								`SRT forwarding output connected after ${Math.round(performance.now() - inputAcceptedAt)} ms`,
							);
						relayAccepted = true;
						accepted();
						clearTimeout(connectTimer);
						// The target is end-to-end SRT through the bonded sender.
						releaseForwardAdmission();
						if (publisherAccepted) report(true);
					} else if (line.includes("SRT source disconnected")) {
						reset("input_disconnected");
					} else if (line.includes("SRT target disconnected")) {
						reset("output_disconnected");
					}
				}
				if (pending.length > 65536) {
					pending = "";
					reset("status_overflow");
				}
			}
			if (!stopping) {
				reset("status_ended");
			}
		})().catch(() => {
			if (!stopping) {
				reset("status_unreadable");
			}
		});
		void transmitter.proc.exited.then(() => {
			if (!stopping) reset("listener_exited");
		});
		await transmitter.ready;
		// Preserve acceptance evidence arriving before readiness.
		controller.listening();
		if (!signal.aborted) await ended;
		return signal.aborted ? undefined : endReason;
	} finally {
		stopping = true;
		clearTimeout(connectTimer);
		if (inputAcceptedAt !== undefined) {
			const seconds = (performance.now() - inputAcceptedAt) / 1000;
			const reason =
				endReason ?? (signal.aborted ? "stopped" : "attempt_failed");
			logger.info(
				`SRT forwarding session ended after ${seconds.toFixed(1)} s: ${reason}`,
			);
		}
		signal.removeEventListener("abort", onAbort);
		try {
			await transmitter?.shutdown();
		} finally {
			await controller.stop();
		}
	}
}

/** `:<token>` for a fixed refusal token, nothing for free-form error text. */
function failureSuffix(error: unknown): string {
	const token = reasonToken(error, "");
	return token ? `:${token}` : "";
}

export async function stopSrtForward(): Promise<void> {
	await stop?.();
}
