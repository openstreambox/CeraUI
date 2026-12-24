import {
	type AudioMixExcludedInput,
	type AudioSource,
	audioCodecAllowedForTransport,
	type ConfigMessage,
	type LifecycleState,
	type NetworkIngest,
	type Pipeline,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import type { StreamingOptimismState } from "$lib/rpc/streaming-optimism.svelte";
import { isSelectedAudioLost } from "./audioLost";
import { isChosenNodeTaken, reconcileStartSource } from "./effective-source";
import {
	deriveGoLiveGates,
	GATE_FIX_ORDER,
	type GateFix,
	type GateState,
	type GoLiveGateKey,
	type GoLiveReadinessInput,
	READINESS_SOURCE_REASON,
} from "./go-live-readiness";
import { pipelineAvailability } from "./pipelineAvailability";
import { AUDIO_SOURCE_NO_AUDIO } from "./sourceSummary";
import { pipelinesFromSources } from "./sources-view-model";
import {
	type AudioOverride,
	buildStartConfig,
	withStartAudio,
} from "./startStreaming";

type Input = Omit<GoLiveReadinessInput, "gatewayStatus" | "audio"> & {
	audioOverride: AudioOverride;
	audioSources: AudioSource[] | undefined;
	audioIds: string[] | undefined;
	/** Saved mix inputs the device leaves out of the mix. */
	audioExcluded?: readonly AudioMixExcludedInput[] | undefined;
	networkIngest: NetworkIngest | null | undefined;
	lifecycle: LifecycleState | undefined;
	optimism: StreamingOptimismState;
	streaming: boolean;
	outcomeUnknown: boolean;
	updateRefused?: boolean;
	/** The update's refusal ends only with a restart of the device. */
	updateRestartRequired?: boolean;
	/** Names of devices listed earlier, for one whose row is gone by now. */
	knownNames?: {
		source: (id: string) => string | undefined;
		audio: (id: string) => string | undefined;
	};
};

export interface StartBlocker {
	readonly id: GoLiveGateKey | "update";
	readonly reasonKey: string;
	/** Fills `{name}` in the reason. */
	readonly name?: string | undefined;
	readonly fix: GateFix;
}

/** Worth knowing before going live; Start works regardless. */
export interface StartNote {
	readonly id: string;
	readonly reasonKey: string;
	readonly name?: string | undefined;
	/** `goWithout` drops the note: the device it names is gone on purpose. */
	readonly fix: GateFix | "goWithout";
}

type StartDecision =
	| { state: "ready"; config: ConfigMessage }
	| { state: "blocked"; blockers: readonly StartBlocker[] }
	| { state: "checking" | "starting" | "stopping" | "unconfirmed" | "live" };

function audioGate(
	input: Input,
	config: ConfigMessage,
	supportsAudio: boolean,
	embedded: boolean,
): GateState {
	if (
		config.acodec !== undefined &&
		!audioCodecAllowedForTransport(
			config.acodec,
			config.relay_protocol ?? "srtla",
		)
	) {
		return {
			state: "blocked",
			reasonKey: "live.startFailed.audio_codec_unsupported_transport",
			fix: "openAudio",
		};
	}
	if (!supportsAudio || embedded) return { state: "ok" };
	const selected = input.audioSources?.find(({ id }) => id === config.asrc);
	if (
		(selected?.kind === "device" &&
			selected.unavailable_reason !== undefined) ||
		(!selected && isSelectedAudioLost(config.asrc, input.audioIds))
	) {
		const missing = {
			reasonKey: "live.check.audioMissing",
			name:
				config.asrc && (input.knownNames?.audio(config.asrc) ?? config.asrc),
			fix: "chooseAudioSource",
		} as const;
		// A current typed roster can distinguish unplugged from listed but unusable.
		// Unplugged never blocks: the stream runs and the sound joins on return.
		const savedMix = config.audio_inputs;
		if (
			selected === undefined &&
			input.audioSources !== undefined &&
			config.asrc === input.config?.asrc &&
			(savedMix === undefined ||
				(savedMix.length === 1 && savedMix[0]?.id === config.asrc))
		)
			return { state: "warn", ...missing };
		if (selected === undefined) return { state: "blocked", ...missing };
		return {
			state: "blocked",
			reasonKey: "live.inputPicker.audioSourceLost",
			fix: "chooseAudioSource",
		};
	}
	return { state: "ok" };
}

/**
 * Unplugged microphones the audio gate does not speak for: the other inputs of
 * a mix, and the chosen one while the source is missing too (without a source
 * there is no audio gate).
 */
function microphoneNotes(
	input: Input,
	config: ConfigMessage,
	pipeline: Pipeline | undefined,
): StartNote[] {
	const { asrc } = config;
	if (pipeline?.supportsAudio === false || asrc === AUDIO_SOURCE_NO_AUDIO)
		return [];
	const note = (key: string, id: string, label: string): StartNote => ({
		id: key,
		reasonKey: "live.check.audioMissing",
		name: input.knownNames?.audio(id) ?? label,
		fix: "chooseAudioSource",
	});
	// A listed row is there, even one this device cannot use yet.
	const unlisted = (id: string) =>
		input.audioSources?.some((row) => row.id === id) === false;
	const chosenLost =
		pipeline === undefined &&
		asrc !== undefined &&
		unlisted(asrc) &&
		isSelectedAudioLost(asrc, input.audioIds);
	return [
		...(chosenLost ? [note("audio", asrc, asrc)] : []),
		...((input.caps?.audio_mix && config.audio_inputs) || []).flatMap(
			({ id }, index) => {
				const lost = input.audioExcluded?.find(
					(row) => row.id === id && row.reason === "unplugged",
				);
				return lost && id !== asrc && unlisted(id)
					? [note(`audio-${index}`, id, lost.label)]
					: [];
			},
		),
	];
}

/** A chosen source that is gone is named, not described as never chosen. */
function missingSource(
	input: Input,
	id: string | undefined,
	entry: StreamSource | undefined,
): Pick<StartBlocker, "reasonKey" | "name"> | undefined {
	if (id === undefined || (entry !== undefined && entry.lost !== true)) return;
	// Names are remembered by id: with another camera on the chosen one's node,
	// the id answers with the other one's name.
	const name =
		entry?.origin === "capture"
			? entry.displayName
			: isChosenNodeTaken(input.config, input.sources?.sources)
				? undefined
				: input.knownNames?.source(id);
	return name
		? { reasonKey: "live.check.sourceMissing", name }
		: { reasonKey: "live.check.sourceMissingUnnamed" };
}

/** Derive the card rows, checklist and dispatchable payload from the same evidence. */
export function assessStart(input: Input) {
	const {
		effective,
		entry,
		config: base,
	} = reconcileStartSource(input.config, input.sources);
	const pipelines = pipelinesFromSources(input.sources);
	const pipeline = base?.pipeline ? pipelines?.[base.pipeline] : undefined;
	const result = buildStartConfig(base, input.audioOverride, pipelines);
	const gatewayObserved =
		!pipeline?.requires_gateway || input.networkIngest !== undefined;
	const gates = deriveGoLiveGates(
		{
			...input,
			config: base,
			gatewayStatus: gatewayObserved
				? pipelineAvailability(pipeline, input.networkIngest)
				: undefined,
			// Even if another gate blocks assembly, an observed audio incompatibility
			// still belongs in the list; the pending override is the value Start uses.
			...(base &&
				pipeline && {
					audio: audioGate(
						input,
						result.ok
							? result.config
							: withStartAudio(base, input.audioOverride),
						pipeline.supportsAudio,
						pipeline.audio_kind === "embedded" &&
							input.caps?.network_embedded_audio === true,
					),
				}),
		},
		{
			entry,
			rejectedPipeline:
				!result.ok &&
				(result.error === "missingPipeline" ||
					result.error === "unknownPipeline"),
		},
	);
	const blockers: StartBlocker[] = [];
	const notes: StartNote[] = [];
	for (const id of GATE_FIX_ORDER) {
		const gate = gates[id];
		if (gate.fix === undefined) continue;
		const { state, ...item } = gate;
		if (state === "blocked")
			blockers.push({
				id,
				...item,
				...(id === "source" &&
					item.reasonKey === READINESS_SOURCE_REASON &&
					missingSource(input, effective.effectiveSourceId, entry)),
			});
		// The other advisory gates already say so on their own row.
		else if (id === "source" || id === "audio") notes.push({ id, ...item });
	}
	if (base)
		notes.push(
			...microphoneNotes(
				input,
				withStartAudio(base, input.audioOverride),
				pipeline,
			),
		);
	if (input.updateRefused)
		blockers.push({
			id: "update",
			reasonKey: input.updateRestartRequired
				? "live.updateRestartRequired.title"
				: "live.updateInProgress.title",
			fix: "none",
		});

	let decision: StartDecision;
	if (
		input.streaming ||
		input.lifecycle === "streaming" ||
		input.lifecycle === "reconfiguring"
	) {
		decision = { state: "live" };
	} else if (
		input.outcomeUnknown ||
		input.lifecycle === "reconciling" ||
		input.lifecycle === "stop_failed"
	) {
		decision = { state: "unconfirmed" };
	} else if (input.optimism === "stopping" || input.lifecycle === "stopping") {
		decision = { state: "stopping" };
	} else if (input.optimism === "starting" || input.lifecycle === "starting") {
		decision = { state: "starting" };
	} else if (blockers.length > 0) {
		decision = { state: "blocked", blockers };
	} else if (
		!input.isConnected ||
		input.lifecycle !== "idle" ||
		!result.ok ||
		Object.values(gates).some((gate) => gate.state === "unknown") ||
		input.caps?.engineStarting === true
	) {
		decision = { state: "checking" };
	} else {
		decision = { state: "ready", config: result.config };
	}
	return { gates, decision, notes, ...effective };
}

export type StartAssessment = ReturnType<typeof assessStart>;
