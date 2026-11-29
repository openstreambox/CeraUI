/**
 * The HDMI audio card parked at boot: the targeted re-probe, its guards, and
 * what Start does when the card stays unavailable.
 *
 * Measured on a Rock 5B+ with a mainline kernel: WirePlumber probes the HDMI-RX
 * audio card before the receiver has a link, gets ENOLINK, and parks the card
 * with only `off` and `pro-audio`. The kernel keeps `pcmC3D0c`, the engine's
 * `list-devices` omits `hw:CARD=HDMIIN`, and nothing probes the card again. A
 * udev `remove` then `change` for that card alone brings it back.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureDevice, StreamSource } from "@ceraui/rpc/schemas";
import { AUDIO_SOURCE_AUTO } from "@ceraui/rpc/schemas";

import { getConfig } from "../modules/config.ts";
import type { ScannedAlsaCard } from "../modules/streaming/alsa-card-scan.ts";
import {
	AudioProbeTimeoutError,
	getAudioDevices,
	updateAudioDevices,
} from "../modules/streaming/audio.ts";
import {
	engineListedCardIdsOf,
	resolveAutoAsrc,
} from "../modules/streaming/auto-audio.ts";
import {
	ensureHdmiAudioCard,
	HDMI_AUDIO_REPROBE_INTERVAL_MS,
	type HdmiAudioCardState,
	type HdmiAudioReprobeDeps,
	isHdmiAudioCardKey,
	resetHdmiAudioReprobeState,
} from "../modules/streaming/hdmi-audio-reprobe.ts";
import type { Pipeline } from "../modules/streaming/pipelines.ts";
import {
	forgetEngineAudioEvidence,
	getEngineAudioDevices,
	getObservedEngineAudioDevices,
	refreshEngineAudioDevices,
	refreshEngineDeviceCache,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import {
	AUDIO_SOURCE_PROBE_FAILED,
	HDMI_AUDIO_NOT_DETECTED,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";

const HDMI = "HDMIIN";
const ANALOG = "rk3588es8316";

const hdmiCard: ScannedAlsaCard = {
	id: HDMI,
	index: 3,
	entries: ["id", "pcmC3D0c", "controlC3"],
};
const analogCard: ScannedAlsaCard = {
	id: ANALOG,
	index: 0,
	entries: ["id", "pcmC0D0c", "pcmC0D0p"],
};

function hdmiVideo(withSignal: boolean): CaptureDevice {
	return {
		input_id: "/dev/video0",
		device_path: "/dev/video0",
		display_name: "snps_hdmirx",
		media_class: "video",
		kind: "hdmi",
		caps: withSignal
			? [
					{
						width: 1920,
						height: 1080,
						framerate: "60000/1001",
						media_type: "video/x-raw",
					},
				]
			: [],
	} as CaptureDevice;
}

/** A board whose engine lists the HDMI card once `listedAfter` probes ran. */
function board(
	over: Partial<HdmiAudioReprobeDeps> & {
		listedAfter?: number;
		signal?: boolean | undefined;
	} = {},
) {
	let clock = 1_000_000;
	const triggers: string[][] = [];
	const freshLists: boolean[] = [];
	const listedAfter = over.listedAfter ?? Number.POSITIVE_INFINITY;
	const probes = () => triggers.length / 2;
	const deps: HdmiAudioReprobeDeps = {
		scanCards: async () => [analogCard, hdmiCard],
		engineCardIds: async (fresh) => {
			freshLists.push(fresh);
			return new Set(probes() >= listedAfter ? [ANALOG, HDMI] : [ANALOG]);
		},
		engineVideoDevices: () => [hdmiVideo(over.signal !== false)],
		hdmiVideoSignal: async () => ("signal" in over ? over.signal : true),
		udevadm: async (args) => {
			triggers.push([...args]);
		},
		sleep: async (ms) => {
			clock += ms;
		},
		now: () => clock,
		isStreaming: () => false,
		...over,
	};
	return {
		deps,
		triggers,
		freshLists,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

beforeEach(() => resetHdmiAudioReprobeState());
afterEach(() => resetHdmiAudioReprobeState());

describe("resolveAutoAsrc rule 3 asks the engine's list too", () => {
	const source = {
		id: "video0",
		pipelineId: "hdmi",
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "selectable",
		available: true,
		origin: "capture",
		kind: "hdmi",
		displayName: "HDMI",
		devicePath: "/dev/video0",
	} as StreamSource;
	const audioDevices = { HDMI: HDMI, Analog: ANALOG };
	const captureCapableCardIds = new Set([HDMI, ANALOG]);

	test("a capture PCM the engine does not list resolves to video-only", () => {
		expect(
			resolveAutoAsrc({
				source,
				audioDevices,
				engineAudio: [],
				networkEmbeddedAudio: undefined,
				captureCapableCardIds,
				engineListedCardIds: new Set([ANALOG]),
			}),
		).toEqual({
			asrcKey: "No audio",
			cardId: null,
			reason: "no-capture-audio",
		});
	});

	test("a card the engine lists still binds", () => {
		expect(
			resolveAutoAsrc({
				source,
				audioDevices,
				engineAudio: [],
				networkEmbeddedAudio: undefined,
				captureCapableCardIds,
				engineListedCardIds: new Set([ANALOG, HDMI]),
			}),
		).toEqual({ asrcKey: "HDMI", cardId: HDMI, reason: "hdmi" });
	});

	test("no engine evidence never suppresses the bind", () => {
		expect(
			resolveAutoAsrc({
				source,
				audioDevices,
				engineAudio: [],
				networkEmbeddedAudio: undefined,
				captureCapableCardIds,
			}).reason,
		).toBe("hdmi");
		expect(engineListedCardIdsOf([HDMI], undefined, new Map())).toBeUndefined();
		expect(
			engineListedCardIdsOf(
				[HDMI],
				[{ input_id: "x", display_name: "x", device_path: "x" }] as never,
				new Map(),
			),
		).toBeUndefined();
	});

	test("an answered empty list is evidence, not an unknown", () => {
		expect(engineListedCardIdsOf([HDMI, ANALOG], [], new Map())).toEqual(
			new Set(),
		);
	});

	// The PipeWire arm names a card by its PCM id, not its kernel card id.
	test("a card the engine names by its PCM alias counts as listed", () => {
		const pcm = "fddf8000.i2s-i2s-hifi i2s-hifi-0";
		const aliases = new Map([
			[HDMI, new Set([HDMI, pcm])],
			[ANALOG, new Set([ANALOG])],
		]);
		expect(
			engineListedCardIdsOf(
				[HDMI, ANALOG],
				[
					{
						input_id: "pw:42",
						display_name: "HDMI",
						device_path: "pw:42",
						alsa_card_id: pcm,
					},
				] as never,
				aliases,
			),
		).toEqual(new Set([HDMI]));
	});
});

describe("ensureHdmiAudioCard at Start", () => {
	test("re-probes only the HDMI card, remove then change, and reports it listed", async () => {
		const b = board({ listedAfter: 1 });
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("listed");
		expect(b.triggers).toEqual([
			[
				"trigger",
				"--action=remove",
				"--subsystem-match=sound",
				"--sysname-match=card3",
			],
			[
				"trigger",
				"--action=change",
				"--subsystem-match=sound",
				"--sysname-match=card3",
			],
		]);
		// Start asks the engine afresh before it decides.
		expect(b.freshLists[0]).toBe(true);
	});

	test("never touches a card the engine already lists", async () => {
		const b = board({ listedAfter: 0 });
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("listed");
		expect(b.triggers).toEqual([]);
	});

	test("never probes without an HDMI video signal", async () => {
		for (const signal of [false, undefined]) {
			const b = board({ signal });
			expect(await ensureHdmiAudioCard("start", b.deps)).toBe("absent");
			expect(b.triggers).toEqual([]);
		}
	});

	test("is not applicable without a recordable HDMI card or engine evidence", async () => {
		const noPcm = board({
			scanCards: async () => [analogCard, { ...hdmiCard, entries: ["id"] }],
		});
		expect(await ensureHdmiAudioCard("start", noPcm.deps)).toBe(
			"not-applicable",
		);
		const noEngine = board({ engineCardIds: async () => undefined });
		expect(await ensureHdmiAudioCard("start", noEngine.deps)).toBe(
			"not-applicable",
		);
		expect([...noPcm.triggers, ...noEngine.triggers]).toEqual([]);
	});

	test("reports absent when the card stays parked after the probe", async () => {
		const b = board();
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("absent");
		expect(b.triggers).toHaveLength(2);
	});

	test("probes at most once per 30 s and three times per signal episode", async () => {
		const b = board();
		await ensureHdmiAudioCard("start", b.deps);
		await ensureHdmiAudioCard("start", b.deps);
		expect(b.triggers).toHaveLength(2);
		for (let i = 0; i < 4; i += 1) {
			b.advance(HDMI_AUDIO_REPROBE_INTERVAL_MS);
			await ensureHdmiAudioCard("start", b.deps);
		}
		expect(b.triggers).toHaveLength(6);
	});

	test("a signal loss starts a new episode", async () => {
		let signal = true;
		const b = board({ hdmiVideoSignal: async () => signal });
		for (let i = 0; i < 3; i += 1) {
			await ensureHdmiAudioCard("start", b.deps);
			b.advance(HDMI_AUDIO_REPROBE_INTERVAL_MS);
		}
		expect(b.triggers).toHaveLength(6);
		signal = false;
		await ensureHdmiAudioCard("start", b.deps);
		signal = true;
		await ensureHdmiAudioCard("start", b.deps);
		expect(b.triggers).toHaveLength(8);
	});

	test("concurrent callers share one probe", async () => {
		const b = board({ listedAfter: 1 });
		const results = await Promise.all([
			ensureHdmiAudioCard("start", b.deps),
			ensureHdmiAudioCard("start", b.deps),
		]);
		expect(results).toEqual(["listed", "listed"]);
		expect(b.triggers).toHaveLength(2);
	});

	test("a fresh ask the engine does not answer is no evidence, so nothing is touched", async () => {
		const b = board({
			engineCardIds: async (fresh) => (fresh ? undefined : new Set([ANALOG])),
		});
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("not-applicable");
		expect(b.triggers).toEqual([]);
	});

	test("a card that comes back before the remove is left alone", async () => {
		let asks = 0;
		const b = board({
			engineCardIds: async () => {
				asks += 1;
				return new Set(asks > 1 ? [ANALOG, HDMI] : [ANALOG]);
			},
		});
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("listed");
		expect(b.triggers).toEqual([]);
	});

	test("a change always follows an issued remove, and is retried once", async () => {
		const calls: string[] = [];
		let changeFailures = 1;
		const b = board({
			listedAfter: 0,
			udevadm: async (args) => {
				const action = args[1] ?? "";
				calls.push(action);
				if (action === "--action=remove") throw new Error("remove failed");
				if (changeFailures > 0) {
					changeFailures -= 1;
					throw new Error("change failed");
				}
			},
			engineCardIds: async () => new Set([ANALOG]),
		});
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("absent");
		expect(calls).toEqual([
			"--action=remove",
			"--action=change",
			"--action=change",
		]);
	});

	test("seeing the card again does not start a new episode", async () => {
		let listed = false;
		const b = board({
			engineCardIds: async () => new Set(listed ? [ANALOG, HDMI] : [ANALOG]),
		});
		for (let i = 0; i < 3; i += 1) {
			await ensureHdmiAudioCard("start", b.deps);
			listed = true;
			await ensureHdmiAudioCard("start", b.deps);
			listed = false;
			b.advance(HDMI_AUDIO_REPROBE_INTERVAL_MS);
		}
		await ensureHdmiAudioCard("start", b.deps);
		expect(b.triggers).toHaveLength(6);
	});

	test("a failing udevadm is reported absent, never thrown", async () => {
		const b = board({
			udevadm: async () => {
				throw new Error("udevadm missing");
			},
		});
		expect(await ensureHdmiAudioCard("start", b.deps)).toBe("absent");
	});
});

describe("ensureHdmiAudioCard on the signal recheck", () => {
	test("probes when the signal arrives and the card is parked", async () => {
		const b = board({ listedAfter: 1 });
		expect(await ensureHdmiAudioCard("signal", b.deps)).toBe("listed");
		expect(b.triggers).toHaveLength(2);
		// It decides on the view the recheck just refreshed.
		expect(b.freshLists[0]).toBe(false);
	});

	test("costs no scan and no process while the card is listed or there is no signal", async () => {
		let scans = 0;
		let signalReads = 0;
		const counted = {
			scanCards: async () => {
				scans += 1;
				return [analogCard, hdmiCard];
			},
			hdmiVideoSignal: async () => {
				signalReads += 1;
				return true;
			},
		};
		const listed = board({ ...counted, listedAfter: 0 });
		expect(await ensureHdmiAudioCard("signal", listed.deps)).toBe("listed");
		const dark = board({ ...counted, signal: false });
		expect(await ensureHdmiAudioCard("signal", dark.deps)).toBe("absent");
		expect({ scans, signalReads }).toEqual({ scans: 0, signalReads: 0 });
	});

	test("never queries the receiver, even once the episode's probes are used up", async () => {
		let signalReads = 0;
		const b = board({
			hdmiVideoSignal: async () => {
				signalReads += 1;
				return true;
			},
		});
		for (let i = 0; i < 6; i += 1) {
			await ensureHdmiAudioCard("signal", b.deps);
			b.advance(HDMI_AUDIO_REPROBE_INTERVAL_MS);
		}
		expect(b.triggers).toHaveLength(6);
		expect(signalReads).toBe(0);
	});

	test("never probes when a stream started while it was deciding", async () => {
		let streaming = false;
		const b = board({
			isStreaming: () => streaming,
			engineCardIds: async (fresh) => {
				if (fresh) streaming = true;
				return new Set([ANALOG]);
			},
		});
		expect(await ensureHdmiAudioCard("signal", b.deps)).toBe("absent");
		expect(b.triggers).toEqual([]);
	});

	test("a signal loss ends the episode even while the card is listed", async () => {
		let signal = true;
		let listed = false;
		const b = board({
			engineVideoDevices: () => [hdmiVideo(signal)],
			engineCardIds: async () => new Set(listed ? [ANALOG, HDMI] : [ANALOG]),
		});
		for (let i = 0; i < 3; i += 1) {
			await ensureHdmiAudioCard("signal", b.deps);
			b.advance(HDMI_AUDIO_REPROBE_INTERVAL_MS);
		}
		expect(b.triggers).toHaveLength(6);
		listed = true;
		signal = false;
		await ensureHdmiAudioCard("signal", b.deps);
		signal = true;
		listed = false;
		await ensureHdmiAudioCard("signal", b.deps);
		expect(b.triggers).toHaveLength(8);
	});

	test("a signal lost while it was deciding stops the probe", async () => {
		let signal = true;
		const b = board({
			engineVideoDevices: () => [hdmiVideo(signal)],
			engineCardIds: async (fresh) => {
				if (fresh) signal = false;
				return new Set([ANALOG]);
			},
		});
		expect(await ensureHdmiAudioCard("signal", b.deps)).toBe("absent");
		expect(b.triggers).toEqual([]);
	});

	test("a probe that finished while another caller was deciding counts against the interval", async () => {
		let release: (() => void) | undefined;
		let freshAsks = 0;
		const b = board({
			engineCardIds: async (fresh) => {
				// Hold the first caller at its last ask before the remove.
				if (fresh && ++freshAsks === 2)
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				return new Set([ANALOG]);
			},
		});
		const slow = ensureHdmiAudioCard("start", b.deps);
		await new Promise((resolve) => setImmediate(resolve));
		await ensureHdmiAudioCard("start", b.deps);
		release?.();
		await slow;
		expect(b.triggers).toHaveLength(2);
	});

	test("never probes while a stream runs", async () => {
		const b = board({ isStreaming: () => true });
		expect(await ensureHdmiAudioCard("signal", b.deps)).toBe("absent");
		expect(b.triggers).toEqual([]);
	});
});

const hdmiPipeline = {
	source: "hdmi",
	name: "Test HDMI",
	hardware: "rk3588",
	description: "test pipeline",
	supportsAudio: true,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audio_kind: "selectable",
} as Pipeline;

describe("startStream with the HDMI audio card parked", () => {
	let root: string | undefined;
	let savedAsrc: string | undefined;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "ceraui-hdmi-reprobe-"));
		for (const card of [analogCard, hdmiCard]) {
			const dir = join(root, `card${card.index}`);
			await mkdir(dir);
			await Bun.write(join(dir, "id"), `${card.id}\n`);
			for (const entry of card.entries)
				if (entry.startsWith("pcm")) await mkdir(join(dir, entry));
		}
		await updateAudioDevices(root);
		savedAsrc = getConfig().asrc;
	});
	afterEach(async () => {
		getConfig().asrc = savedAsrc;
		const empty = await mkdtemp(join(tmpdir(), "ceraui-hdmi-reprobe-empty-"));
		await updateAudioDevices(empty);
		await rm(empty, { recursive: true, force: true });
		if (root !== undefined) await rm(root, { recursive: true, force: true });
	});

	function hdmiKey(): string {
		const key = Object.entries(getAudioDevices()).find(
			([, id]) => id === HDMI,
		)?.[0];
		if (key === undefined) throw new Error("HDMI card not listed");
		return key;
	}

	async function start(
		asrc: string,
		ensure: (origin: "start") => Promise<HdmiAudioCardState>,
	) {
		getConfig().asrc = asrc;
		return startStream(
			hdmiPipeline,
			"192.0.2.10",
			5000,
			"sid",
			{
				hdmiVideoSignal: async () => true,
				ensureHdmiAudio: ensure,
				probe: () => Promise.reject(new AudioProbeTimeoutError(asrc)),
			},
			"att_hdmi",
		);
	}

	test("an explicit HDMI pick that stays parked fails with its own reason", async () => {
		expect(isHdmiAudioCardKey(hdmiKey(), getAudioDevices())).toBe(true);
		const origins: string[] = [];
		const failure = await start(hdmiKey(), async (origin) => {
			origins.push(origin);
			return "absent";
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(origins).toEqual(["start"]);
		expect(failure).toBeInstanceOf(StreamStartFailure);
		expect((failure as StreamStartFailure).failure).toMatchObject({
			attemptId: "att_hdmi",
			phase: "params",
			class: "audio_source_unavailable",
			code: HDMI_AUDIO_NOT_DETECTED,
			retriable: false,
		});
	});

	test("an explicit HDMI pick the re-probe restored goes on to launch", async () => {
		const result = await start(hdmiKey(), async () => "listed");
		// The stub audio probe stops it right after the HDMI check.
		expect(result).toMatchObject({
			success: false,
			error: AUDIO_SOURCE_PROBE_FAILED,
		});
	});

	test("Auto on HDMI asks for the re-probe before it resolves", async () => {
		const origins: string[] = [];
		await start(AUDIO_SOURCE_AUTO, async (origin) => {
			origins.push(origin);
			return "absent";
		}).catch(() => undefined);
		expect(origins).toEqual(["start"]);
	});

	test("a pipeline with the source's own audio never asks for the HDMI card", async () => {
		const origins: string[] = [];
		getConfig().asrc = hdmiKey();
		const result = await startStream(
			{ ...hdmiPipeline, source: "rtmp", audio_kind: "embedded" } as Pipeline,
			"192.0.2.10",
			5000,
			"sid",
			{
				networkEmbeddedAudio: true,
				ensureHdmiAudio: async (origin) => {
					origins.push(origin);
					return "absent";
				},
			},
			"att_embedded",
		).catch((error: unknown) => error);
		expect(origins).toEqual([]);
		expect(result).not.toBeInstanceOf(StreamStartFailure);
	});

	test("another explicit input never waits for the HDMI card", async () => {
		const analogKey = Object.entries(getAudioDevices()).find(
			([, id]) => id === ANALOG,
		)?.[0];
		if (analogKey === undefined) throw new Error("analog card not listed");
		const origins: string[] = [];
		const result = await start(analogKey, async (origin) => {
			origins.push(origin);
			return "absent";
		});
		expect(origins).toEqual([]);
		expect(result).toMatchObject({ error: AUDIO_SOURCE_PROBE_FAILED });
	});
});

describe("the audio-only engine refresh", () => {
	const audio = (id: string) => ({
		input_id: `hw:CARD=${id}`,
		device_path: `hw:CARD=${id}`,
		display_name: id,
		media_class: "audio" as const,
		kind: "audio" as const,
		alsa_card_id: id,
	});
	afterEach(() => resetEngineDeviceCache());

	test("never replaces a list committed while its probe was in flight", async () => {
		let answer: (() => void) | undefined;
		const slow = refreshEngineAudioDevices({
			fetchEngineDevices: () =>
				new Promise((resolve) => {
					answer = () => resolve({ devices: [audio(ANALOG)] });
				}),
		});
		await refreshEngineDeviceCache({
			fetchEngineDevices: async () => ({
				devices: [audio(ANALOG), audio(HDMI)],
			}),
		});
		answer?.();
		await slow;
		expect(getEngineAudioDevices().map((d) => d.alsa_card_id)).toEqual([
			ANALOG,
			HDMI,
		]);
	});

	test("an earlier-dispatched reply never replaces a later one, whichever lands last", async () => {
		let answer: (() => void) | undefined;
		const early = refreshEngineDeviceCache({
			fetchEngineDevices: () =>
				new Promise((resolve) => {
					answer = () => resolve({ devices: [] });
				}),
		});
		expect(
			await refreshEngineAudioDevices({
				fetchEngineDevices: async () => ({
					devices: [audio(ANALOG), audio(HDMI)],
				}),
			}),
		).toBe(true);
		answer?.();
		await early;
		expect(getEngineAudioDevices().map((d) => d.alsa_card_id)).toEqual([
			ANALOG,
			HDMI,
		]);
	});

	test("a reply begun before a new card scan is not that scan's evidence", async () => {
		let answer: (() => void) | undefined;
		const before = refreshEngineAudioDevices({
			fetchEngineDevices: () =>
				new Promise((resolve) => {
					answer = () => resolve({ devices: [audio(ANALOG)] });
				}),
		});
		forgetEngineAudioEvidence();
		answer?.();
		await before;
		expect(getObservedEngineAudioDevices()).toBeUndefined();
		await refreshEngineAudioDevices({
			fetchEngineDevices: async () => ({ devices: [audio(ANALOG)] }),
		});
		expect(getObservedEngineAudioDevices()?.length).toBe(1);
	});

	test("updates the audio list when nothing else committed", async () => {
		await refreshEngineAudioDevices({
			fetchEngineDevices: async () => ({
				devices: [audio(ANALOG), audio(HDMI)],
			}),
		});
		expect(getEngineAudioDevices().map((d) => d.alsa_card_id)).toEqual([
			ANALOG,
			HDMI,
		]);
	});
});
