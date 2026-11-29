/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project


    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
 * Re-probe the HDMI-RX audio card when the session manager parked it.
 *
 * On a mainline-kernel RK3588 the HDMI-RX audio card registers before the
 * receiver has a link. WirePlumber probes it about 0.3 s after the EDID write,
 * gets ENOLINK, offers only the `off` and `pro-audio` profiles and never probes it
 * again. The kernel keeps a capture PCM for the card, but the engine's
 * `list-devices` never names `hw:CARD=HDMIIN`, so audio from a camera that is
 * plugged in and sending stays unavailable until the next boot.
 *
 * A synthetic udev `remove` then `change` for that one card makes WirePlumber
 * drop and re-create only that card's device and nodes; other audio keeps
 * running. `add` instead of `change` is wrong: the add event lacks
 * `SOUND_INITIALIZED`, so the session manager ignores it and the card is lost.
 * Selecting a profile through the session manager cannot help either, because
 * the parked card only offers `off` and `pro-audio`.
 *
 * The probe runs only when it cannot remove anything in use: the HDMI video
 * has a signal, the kernel lists a capture PCM for the card, and the engine does
 * not list the card. Without a signal the probe would only park the card again
 * and add kernel log noise, so it is skipped. At most one probe runs per 30 s
 * and three per signal episode; a later probe of a card that already has an
 * input profile is a no-op, so an image-side helper for the same race can run
 * beside this one.
 */

import type { CaptureDevice } from "@ceraui/rpc/schemas";
import { execFileP } from "../../helpers/exec.ts";
import { logger } from "../../helpers/logger.ts";
import {
	CANONICAL_SOUND_CLASS_DIR,
	type ScannedAlsaCard,
	scanAlsaCards,
} from "./alsa-card-scan.ts";
import { getAudioCardAliases, getAudioDevices } from "./audio.ts";
import { engineListedCardIdsOf, HDMI_CARD_IDS } from "./auto-audio.ts";
import { readHdmiVideoSignal } from "./hdmi-audio-signal.ts";
import {
	getEngineDeviceCache,
	getObservedEngineAudioDevices,
	refreshEngineAudioDevices,
} from "./sources.ts";
import { getIsStreaming } from "./streaming.ts";

/** The shortest gap between two probes. */
export const HDMI_AUDIO_REPROBE_INTERVAL_MS = 30_000;
/** Probes allowed while the HDMI signal stays up. */
export const HDMI_AUDIO_REPROBES_PER_EPISODE = 3;
/** How long the engine gets to list the re-created card. */
export const HDMI_AUDIO_RELIST_WAIT_MS = 3_000;
const RELIST_STEP_MS = 1_000;
const UDEVADM_TIMEOUT_MS = 5_000;

/**
 * - `listed`: the engine lists the HDMI audio card (already, or after a probe).
 * - `absent`: the kernel has the card but the engine still does not list it.
 * - `not-applicable`: no recordable HDMI audio card, or no engine evidence, so
 *   nothing is known and callers keep today's behaviour.
 */
export type HdmiAudioCardState = "listed" | "absent" | "not-applicable";

/** Why a probe is considered: a Start, or the periodic signal recheck. */
export type HdmiAudioReprobeOrigin = "start" | "signal";

export interface HdmiAudioReprobeDeps {
	scanCards: () => Promise<readonly ScannedAlsaCard[]>;
	/**
	 * The kernel card ids the engine lists, alias-joined; `fresh` asks the engine
	 * again first. `undefined` when there is no evidence, including a fresh ask
	 * the engine did not answer: a retained list is never read as a new one.
	 */
	engineCardIds: (fresh: boolean) => Promise<ReadonlySet<string> | undefined>;
	/** The engine's last video view, for the cheap signal answer. */
	engineVideoDevices: () => readonly CaptureDevice[];
	/** `true` only when the receiver reports DV timings. */
	hdmiVideoSignal: () => Promise<boolean | undefined>;
	udevadm: (args: readonly string[]) => Promise<void>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	isStreaming: () => boolean;
}

const defaultDeps: HdmiAudioReprobeDeps = {
	scanCards: () => scanAlsaCards(CANONICAL_SOUND_CLASS_DIR),
	engineCardIds: async (fresh) => {
		if (fresh && !(await refreshEngineAudioDevices())) return undefined;
		return engineListedCardIdsOf(
			Object.values(getAudioDevices()),
			getObservedEngineAudioDevices(),
			getAudioCardAliases(),
		);
	},
	engineVideoDevices: getEngineDeviceCache,
	hdmiVideoSignal: readHdmiVideoSignal,
	udevadm: async (args) => {
		await execFileP("udevadm", args, { timeout: UDEVADM_TIMEOUT_MS });
	},
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: () => Date.now(),
	isStreaming: getIsStreaming,
};

let lastProbeAt: number | undefined;
let probesThisEpisode = 0;
let probeInFlight: Promise<HdmiAudioCardState> | undefined;

/** The first HDMI-RX spelling the kernel lists WITH a capture PCM. */
function recordableHdmiCard(
	cards: readonly ScannedAlsaCard[],
): ScannedAlsaCard | undefined {
	for (const id of HDMI_CARD_IDS) {
		const card = cards.find((c) => c.id === id);
		if (card === undefined || !Number.isInteger(card.index)) continue;
		if (card.entries.some((entry) => /^pcmC\d+D\d+c$/.test(entry))) return card;
	}
	return undefined;
}

/** Does the engine's last video view show an HDMI input with a mode? */
function engineSeesHdmiSignal(
	devices: readonly CaptureDevice[],
): boolean | undefined {
	const hdmi = devices.filter(
		(device) => device.kind === "hdmi" && device.media_class === "video",
	);
	if (hdmi.length === 0) return undefined;
	return hdmi.some((device) => (device.caps?.length ?? 0) > 0);
}

/** Is a probe now outside the interval or the episode budget? */
function throttled(deps: HdmiAudioReprobeDeps): boolean {
	return (
		(lastProbeAt !== undefined &&
			deps.now() - lastProbeAt < HDMI_AUDIO_REPROBE_INTERVAL_MS) ||
		probesThisEpisode >= HDMI_AUDIO_REPROBES_PER_EPISODE
	);
}

function endEpisode(): void {
	probesThisEpisode = 0;
}

async function probeCard(
	card: ScannedAlsaCard,
	deps: HdmiAudioReprobeDeps,
): Promise<HdmiAudioCardState> {
	lastProbeAt = deps.now();
	probesThisEpisode += 1;
	const sysname = `card${card.index}`;
	logger.info("hdmi audio: re-probing the HDMI audio card", {
		card: card.id,
		sysname,
		probe: probesThisEpisode,
	});
	const trigger = (action: "remove" | "change") =>
		deps.udevadm([
			"trigger",
			`--action=${action}`,
			"--subsystem-match=sound",
			`--sysname-match=${sysname}`,
		]);
	// A `remove` that was issued must always be followed by a `change`, even
	// when udevadm reported an error: the session manager only re-creates the
	// card on `change`.
	let failed = false;
	try {
		await trigger("remove");
	} catch (error) {
		failed = true;
		logger.warn("hdmi audio: re-probe trigger failed", { error });
	}
	let changed = false;
	for (let attempt = 0; attempt < 2 && !changed; attempt += 1) {
		try {
			await trigger("change");
			changed = true;
		} catch (error) {
			logger.warn("hdmi audio: re-probe trigger failed", { error });
		}
	}
	if (failed || !changed) return "absent";
	for (
		let waited = 0;
		waited < HDMI_AUDIO_RELIST_WAIT_MS;
		waited += RELIST_STEP_MS
	) {
		await deps.sleep(RELIST_STEP_MS);
		if ((await deps.engineCardIds(true))?.has(card.id)) {
			logger.info("hdmi audio: the HDMI audio card is available again", {
				card: card.id,
			});
			return "listed";
		}
	}
	logger.warn("hdmi audio: the HDMI audio card is still not available", {
		card: card.id,
	});
	return "absent";
}

/**
 * Make the HDMI audio card available if a probe can, and say whether it is.
 *
 * A Start (`origin: "start"`) asks the engine again before it decides and may
 * probe while `is_streaming` has already flipped. The signal recheck
 * (`origin: "signal"`) reads the engine view it has just refreshed, including
 * its signal answer, so it never starts a process to decide, and it never
 * probes while a stream runs. Never rejects.
 */
export async function ensureHdmiAudioCard(
	origin: HdmiAudioReprobeOrigin,
	deps: HdmiAudioReprobeDeps = defaultDeps,
): Promise<HdmiAudioCardState> {
	try {
		if (probeInFlight !== undefined) return await probeInFlight;
		const fresh = origin === "start";
		if (!fresh) {
			// A signal loss ends the episode whether or not the card is listed.
			const signal = engineSeesHdmiSignal(deps.engineVideoDevices());
			if (signal === false) endEpisode();
			const cached = await deps.engineCardIds(false);
			if (cached === undefined) return "not-applicable";
			if (HDMI_CARD_IDS.some((id) => cached.has(id))) return "listed";
			if (signal !== true || deps.isStreaming()) return "absent";
		}
		const card = recordableHdmiCard(await deps.scanCards());
		if (card === undefined) return "not-applicable";
		const listed = await deps.engineCardIds(fresh);
		if (listed === undefined) return "not-applicable";
		if (listed.has(card.id)) return "listed";
		// The recheck's engine view has already answered the signal question;
		// only a Start asks the receiver, so a parked card that stays parked
		// costs the idle recheck no process every tick.
		const signal = fresh ? await deps.hdmiVideoSignal() : true;
		if (signal !== true) {
			if (signal === false) endEpisode();
			return "absent";
		}
		// A probe another caller started meanwhile answers this one too.
		if (probeInFlight !== undefined) return await probeInFlight;
		if (throttled(deps)) return "absent";
		// Everything above awaited, so ask the engine once more right before the
		// `remove`: the card may have come back (an image-side helper for the same
		// race), and on the recheck a stream may have started meanwhile.
		const latest = await deps.engineCardIds(true);
		if (latest === undefined) return "not-applicable";
		if (latest.has(card.id)) return "listed";
		if (probeInFlight !== undefined) return await probeInFlight;
		// The same three answers again, after the last await: the budget, a
		// stream that started, and (on the recheck) the signal.
		if (throttled(deps)) return "absent";
		if (
			!fresh &&
			(deps.isStreaming() ||
				engineSeesHdmiSignal(deps.engineVideoDevices()) !== true)
		)
			return "absent";
		probeInFlight = probeCard(card, deps);
		try {
			return await probeInFlight;
		} finally {
			probeInFlight = undefined;
		}
	} catch (error) {
		logger.warn("hdmi audio: re-probe check failed", { error });
		return "not-applicable";
	}
}

/** Is this asrc key the HDMI-RX audio card, under any of its spellings? */
export function isHdmiAudioCardKey(
	asrc: string | undefined,
	audioDevices: Record<string, string>,
): boolean {
	if (asrc === undefined) return false;
	const cardId = audioDevices[asrc];
	return cardId !== undefined && HDMI_CARD_IDS.includes(cardId);
}

/** Forget throttle and episode state (test isolation). */
export function resetHdmiAudioReprobeState(): void {
	lastProbeAt = undefined;
	probesThisEpisode = 0;
	probeInFlight = undefined;
}
