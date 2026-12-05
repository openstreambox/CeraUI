/*
    CeraUI - web UI for the CeraLive project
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

import type { ModeTrialRecord, RadioHealth } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { getConfig } from "../config.ts";
import { buildLinkTelemetry } from "../streaming/link-telemetry.ts";
import type { LinkTelemetryEntry } from "../streaming/link-telemetry-rows.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import { readFiveGPreference } from "./five-g-preference.ts";
import { decideModeTrial } from "./mode-choice.ts";
import { modemIdentityTagForId } from "./mode-choice-identity.ts";
import { modeTrialInputs } from "./mode-choice-inputs.ts";
import { isModeLocked } from "./mode-choice-saved.ts";
import { readModeChoice, recordEvaluatorVerdict } from "./mode-choice-store.ts";
import { getCommittedModemsWireMessage } from "./modem-status.ts";
import { getModems } from "./modems-state.ts";
import { isNetworkModeWriteBusy } from "./network-mode-slot.ts";
import { getRadioHealth } from "./radio-health-runtime.ts";

/** Where the runtime reads what the box measures. Replaced only in tests. */
export interface ModeTrialSources {
	decide: typeof decideModeTrial;
	streaming(): boolean;
	modeWriteBusy(): boolean;
	/** Fresh radio health per modem id. */
	radio(now: number): Readonly<Record<string, RadioHealth>>;
	/** The sender's rows, or undefined without fresh telemetry. */
	links(): readonly LinkTelemetryEntry[] | undefined;
	latencyBudgetMs(): number | undefined;
}

const defaultSources: ModeTrialSources = {
	decide: decideModeTrial,
	streaming: getIsStreaming,
	modeWriteBusy: isNetworkModeWriteBusy,
	radio: (now) => getRadioHealth(getCommittedModemsWireMessage(), now),
	links: () => {
		const telemetry = buildLinkTelemetry();
		return telemetry && !telemetry.stale ? telemetry.links : undefined;
	},
	latencyBudgetMs: () => getConfig().srt_latency,
};
let sources = defaultSources;

/** Tests only: `null` restores the live sources. */
export function setModeTrialSourcesForTest(
	next: Partial<ModeTrialSources> | null,
): void {
	sources = next ? { ...defaultSources, ...next } : defaultSources;
}

/** Evaluate at most once a minute per modem. In memory: no file read per tick. */
const lastEvaluatedAt = new Map<string, number>();

/**
 * Log-only. This module has no writer dependency. Inputs come from what the box
 * already measures (`mode-choice-inputs.ts`); anything without a live source
 * stays unavailable, so the evaluator does not try. The stored outcome is the
 * evaluator's own verdict. A verdict is stored only when it differs from the
 * last stored one.
 */
export function recordModeEvaluations(now = Date.now()) {
	const modems = Object.entries(getModems());
	const due: Array<[string, (typeof modems)[number][1], string]> = [];
	for (const [id, modem] of modems) {
		const tag = modemIdentityTagForId(Number(id));
		if (!tag) continue;
		const last = lastEvaluatedAt.get(tag);
		if (last !== undefined && now - last < 60_000 && now >= last) continue;
		lastEvaluatedAt.set(tag, now);
		due.push([id, modem, tag]);
	}
	if (!due.length) return;
	let shared:
		| {
				streaming: boolean;
				modeWriteBusy: boolean;
				radio: Readonly<Record<string, RadioHealth>>;
				links: readonly LinkTelemetryEntry[] | undefined;
				latencyBudgetMs: number | undefined;
				boxHistory: ModeTrialRecord[];
		  }
		| undefined;
	try {
		const boxHistory: ModeTrialRecord[] = [];
		for (const [id] of modems) {
			const tag = modemIdentityTagForId(Number(id));
			if (tag) boxHistory.push(...readModeChoice(tag).history);
		}
		shared = {
			streaming: sources.streaming(),
			modeWriteBusy: sources.modeWriteBusy(),
			radio: sources.radio(now),
			links: sources.links(),
			latencyBudgetMs: sources.latencyBudgetMs(),
			boxHistory,
		};
	} catch {
		logger.warn("Mode history unavailable", { module: "modems" });
		return;
	}
	for (const [id, modem, tag] of due) {
		try {
			const state = readModeChoice(tag);
			const current = readFiveGPreference(modem.radio_modes);
			const inputs = modeTrialInputs({
				...shared,
				now,
				currentMode: current ?? undefined,
				locked: isModeLocked(state.lock),
				model: modem.model,
				ifname: modem.ifname,
				radio: shared.radio[id],
				history: state.history,
			});
			const verdict = sources.decide(inputs);
			recordEvaluatorVerdict(tag, {
				at: now,
				source: "evaluator",
				current,
				target: verdict.target,
				window: inputs.window,
				hint: verdict.hint,
				coverage: verdict.covered,
				beforeBucket: null,
				afterBucket: null,
				beforeDeliveredUpload: null,
				afterDeliveredUpload: null,
				outcome: verdict.wouldTry ? "would-try" : "would-not-try",
				reasons: verdict.reasons,
				estimatedLinkOutSeconds: verdict.estimatedLinkOutSeconds,
			});
		} catch {
			logger.warn("Mode history unavailable", { module: "modems" });
		}
	}
}

/** Tests only. */
export function resetModeEvaluations(): void {
	lastEvaluatedAt.clear();
	sources = defaultSources;
}
