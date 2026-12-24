/*
 * "USB audio" is a place in the plug order, not a device.
 *
 * `98-ceralive-audio.rules` renames the FIRST USB sound card to `usbaudio`; every
 * later one keeps its own id. With a wireless receiver and a capture stick on the
 * same box, a reboot can therefore hand the saved name to the other device. On the
 * PipeWire arm the engine reports `stable_id: "card:<id>"`, which names the same
 * place again, so nothing but the USB model can tell the two apart.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIO_SOURCE_AUTO } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";

import * as configModule from "../modules/config.ts";
import * as alsaCardScan from "../modules/streaming/alsa-card-scan.ts";
import {
	broadcastAudioSources,
	deriveAudioSources,
	resetRememberedAudioIdentities,
	updateAudioDevices,
} from "../modules/streaming/audio.ts";
import * as capabilities from "../modules/streaming/capabilities.ts";
import * as sources from "../modules/streaming/sources.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	acceptStartAudio,
	resolvePinnedLaunchAudio,
	type StartAudio,
} from "../modules/streaming/start-audio.ts";
import * as orchestrator from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import * as runner from "../modules/streaming/streamloop/process-runner.ts";
import { retireGenerationResources } from "../modules/streaming/streamloop/session.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const { getConfig } = configModule;

interface Usb {
	readonly product: string;
	readonly name: string;
	readonly port: string;
}
type Cards = ReadonlyArray<readonly [id: string, usb: Usb]>;

const RECEIVER: Usb = {
	product: "2ca3/4011",
	name: "DJI MIC MINI",
	port: "1-1",
};
const STICK: Usb = {
	product: "19f7/80",
	name: "RØDE HDMI to USB-C",
	port: "5-1",
};
const RECEIVER_FIRST: Cards = [
	["usbaudio", RECEIVER],
	["RODE", STICK],
];
const STICK_FIRST: Cards = [
	["usbaudio", STICK],
	["MINI", RECEIVER],
];

let root: string;
let scans = 0;

/** The cards in enumeration order, as `/sys/class/sound` shows them. */
async function soundFolder(cards: Cards): Promise<string> {
	const sound = join(root, `scan${scans++}`);
	for (const [index, [id, usb]] of cards.entries()) {
		const card = join(sound, `card${index}`);
		await mkdir(join(card, `pcmC${index}D0c`), { recursive: true });
		await Bun.write(join(card, "id"), `${id}\n`);
		const parent = join(root, `usb${scans}`, usb.port);
		await mkdir(join(parent, `${usb.port}:1.0`), { recursive: true });
		await Bun.write(
			join(parent, "uevent"),
			`DEVTYPE=usb_device\nPRODUCT=${usb.product}/100\n`,
		);
		await symlink(join(parent, `${usb.port}:1.0`), join(card, "device"));
	}
	return sound;
}

function engineAnswers(cards: Cards) {
	return sources.refreshEngineDeviceCache({
		fetchEngineDevices: async () => ({
			devices: cards.map(([id, usb]) => ({
				alsa_card_id: id,
				input_id: `hw:CARD=${id}`,
				device_path: `hw:CARD=${id}`,
				media_class: "audio" as const,
				display_name: usb.name,
				product_name: usb.name,
				transport: "usb" as const,
				stable_id: `card:${id}`,
				physical_group_id: `usb:${usb.port}`,
			})),
		}),
	});
}

/** Cards that came or went while the box runs. */
async function plugged(cards: Cards) {
	await updateAudioDevices(await soundFolder(cards));
	await engineAnswers(cards);
	await broadcastAudioSources();
}

/** One boot: nothing of the time before is remembered but the config. */
async function boot(cards: Cards) {
	resetRememberedAudioIdentities();
	await plugged(cards);
}

const pick = (asrc: string) =>
	call(
		setConfigProcedure,
		{ asrc, audio_pick: true },
		{
			context: {
				ws: { data: { isAuthenticated: true } } as AppWebSocket,
				isAuthenticated: () => true,
				markActive: () => {},
			} as unknown as RPCContext,
		},
	);

/** What the next Start opens, by the name the page shows for it. */
function chosen(): string | undefined {
	const { asrc } = acceptStartAudio().config;
	return deriveAudioSources().find(({ id }) => id === asrc)?.label;
}

/** The sound the engine is sent for a Start pressed with this audio. */
const launched = ({ config, audioEvidence }: StartAudio) =>
	resolvePinnedLaunchAudio({ ...getConfig(), ...config }, audioEvidence, {
		audioOff: false,
		embedded: false,
	});

/** The audio the Start of a boot is frozen with, while `scan` is under way. */
async function startedAtBoot(scan: Promise<void>): Promise<StartAudio[]> {
	const started: StartAudio[] = [];
	using _links = spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]);
	using _settings = spyOn(streaming, "validateConfig").mockImplementation(
		async (_config, startAudio) => {
			if (startAudio !== undefined) started.push(startAudio);
			throw new Error("This test ends where the settings are checked");
		},
	);
	using _session = spyOn(orchestrator, "startStreamSession").mockImplementation(
		async (request) => {
			await request.prepare?.("boot");
			return { result: "cancelled", attemptId: "boot" };
		},
	);
	await autoStartStream();
	await scan;
	return started;
}

const strip = (
	id: string,
	change: { mute?: boolean; delay_ms?: number } = {},
) => ({
	id,
	tracks: [1],
	gain_db: 0,
	mute: false,
	delay_ms: 0,
	...change,
});

const before = { ...getConfig() };
beforeEach(async () => {
	sources.setEngineAudioChangeHandler(() => {});
	root = await mkdtemp(join(tmpdir(), "ceraui-usb-slot-"));
});
afterEach(async () => {
	sources.setEngineAudioChangeHandler(undefined);
	const config: Record<string, unknown> = getConfig();
	for (const key of Object.keys(config)) delete config[key];
	Object.assign(config, before);
	await rm(root, { recursive: true, force: true });
});

test("the receiver stays chosen when a reboot gives its name to the capture stick", async () => {
	await boot(RECEIVER_FIRST);
	expect((await pick("USB audio")).success).toBe(true);
	expect(chosen()).toBe("DJI MIC MINI");

	await boot(STICK_FIRST);
	expect(chosen()).toBe("DJI MIC MINI");
});

test("the receiver stays chosen when a reboot makes it the first USB sound card", async () => {
	await boot(STICK_FIRST);
	expect((await pick("MINI")).success).toBe(true);
	expect(chosen()).toBe("DJI MIC MINI");

	await boot(RECEIVER_FIRST);
	expect(chosen()).toBe("DJI MIC MINI");
});

test("a receiver chosen before the box knew models stays chosen from its next boot on", async () => {
	getConfig().asrc = "USB audio";
	await boot(RECEIVER_FIRST);
	expect(chosen()).toBe("DJI MIC MINI");

	await boot(STICK_FIRST);
	expect(chosen()).toBe("DJI MIC MINI");
});

test("a second card scan before the engine answered the first still finds the receiver", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");

	resetRememberedAudioIdentities();
	const sound = await soundFolder(STICK_FIRST);
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<boolean>();
	using _cards = spyOn(
		alsaCardScan,
		"resolveConfiguredAlsaCards",
	).mockImplementation(() => alsaCardScan.scanAlsaCards(sound));
	using _engine = spyOn(
		sources,
		"refreshEngineAudioDevices",
	).mockImplementation(() => {
		asked.resolve();
		return answer.promise;
	});
	const first = updateAudioDevices();
	await asked.promise;
	const second = updateAudioDevices();
	answer.resolve(true);
	await Promise.all([first, second]);
	expect(getConfig().asrc).toBe("MINI");
});

test("a Start at boot waits for the scan that finds the receiver", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");

	resetRememberedAudioIdentities();
	const started = await startedAtBoot(
		updateAudioDevices(await soundFolder(STICK_FIRST)),
	);
	expect(started.map(({ config }) => config.asrc)).toEqual(["MINI"]);
});

test("a Start at boot waits for the engine to name the receiver it opens", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");

	resetRememberedAudioIdentities();
	const sound = await soundFolder(STICK_FIRST);
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	using _cards = spyOn(
		alsaCardScan,
		"resolveConfiguredAlsaCards",
	).mockImplementation(() => alsaCardScan.scanAlsaCards(sound));
	using _engine = spyOn(
		sources,
		"refreshEngineAudioDevices",
	).mockImplementation(async () => {
		asked.resolve();
		await answer.promise;
		await engineAnswers(STICK_FIRST);
		return true;
	});
	const starting = startedAtBoot(updateAudioDevices());
	await asked.promise;
	// Time for a Start that does not wait for the answer.
	await Bun.sleep(20);
	answer.resolve();
	expect((await starting).map(launched)).toMatchObject([
		{ ok: true, asrc: "MINI" },
	]);
});

test("a receiver that turns up while a Start runs is chosen when that Start has failed", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");
	const alone: Cards = [["usbaudio", STICK]];
	await boot(alone);

	const start = acceptStartAudio();
	const attempt = Promise.withResolvers<void>();
	const starting = start.whileInFlight(attempt.promise);
	await plugged(STICK_FIRST);
	// The page names what this Start opens.
	expect(getConfig().asrc).toBe("USB audio");

	attempt.reject(new Error("No link"));
	await expect(starting).rejects.toThrow("No link");
	expect(chosen()).toBe("DJI MIC MINI");
});

test("the chosen receiver keeps its own strip in the mix under its new name", async () => {
	using _mix = spyOn(capabilities, "getLastCapabilities").mockReturnValue({
		audio_mix: {
			max_inputs: 4,
			max_tracks: 4,
			gain_db_min: -60,
			gain_db_max: 12,
			delay_ms_max: 2000,
		},
	} as ReturnType<typeof capabilities.getLastCapabilities>);
	await boot(RECEIVER_FIRST);
	await pick("USB audio");
	const own = { mute: true, delay_ms: 120 };
	getConfig().audio_inputs = [strip("USB audio", own), strip("RODE")];

	await boot(STICK_FIRST);
	expect(launched(acceptStartAudio())).toMatchObject({
		ok: true,
		asrc: "MINI",
		audio_inputs: [strip("MINI", own)],
	});
});

test("a name that has a strip of its own is not given to a second one", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");
	const mix = [strip("USB audio", { mute: true }), strip("MINI")];
	getConfig().audio_inputs = mix;

	await boot(STICK_FIRST);
	expect(getConfig()).toMatchObject({ asrc: "USB audio", audio_inputs: mix });
});

test("a receiver that got another name during a stream is chosen again after it", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");

	const sender = {
		proc: { exited: new Promise<number>(() => {}) },
		spawnfile: "srtla_send",
		exitListeners: [],
	} as unknown as StreamingProcess;
	using running = spyOn(runner, "getStreamingProcesses").mockReturnValue([
		sender,
	]);
	await plugged(STICK_FIRST);
	// The engine keeps the card it opened.
	expect(getConfig().asrc).toBe("USB audio");

	running.mockReturnValue([]);
	await retireGenerationResources(1);
	expect(chosen()).toBe("DJI MIC MINI");
});

test("a config that cannot be written does not end the card scan", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");

	using _full = spyOn(configModule, "saveConfig").mockImplementation(() => {
		throw new Error("ENOSPC");
	});
	await boot(STICK_FIRST);
	expect(chosen()).toBe("DJI MIC MINI");
});

test("a spare receiver of another make still takes over the name alone", async () => {
	await boot([["usbaudio", RECEIVER]]);
	await pick("USB audio");
	await boot([["usbaudio", { ...STICK, name: "Wireless PRO RX" }]]);
	expect(chosen()).toBe("Wireless PRO RX");
	expect(getConfig().asrc).toBe("USB audio");
});

test("a second receiver of the same model is not taken for a chosen one that was pulled", async () => {
	const twin: Cards = [["MINI", { ...RECEIVER, port: "1-2" }]];
	await boot([["usbaudio", RECEIVER], ...twin]);
	await pick("USB audio");
	await plugged(twin);
	expect(getConfig().asrc).toBe("USB audio");
	expect(chosen()).toBeUndefined();
});

test("Auto picked after a USB device stays Auto", async () => {
	await boot(RECEIVER_FIRST);
	await pick("USB audio");
	expect((await pick(AUDIO_SOURCE_AUTO)).success).toBe(true);

	await boot(STICK_FIRST);
	expect(getConfig().asrc).toBe(AUDIO_SOURCE_AUTO);
});
