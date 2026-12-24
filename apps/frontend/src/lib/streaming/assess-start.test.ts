import type {
	AudioMixExcludedInput,
	AudioSource,
	ConfigMessage,
	StreamSource,
} from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";
import { assessStart } from "./assess-start";
import { createDeviceNames } from "./device-names";

function camera(extra: Partial<StreamSource> = {}): StreamSource {
	return {
		id: "cam",
		pipelineId: "cam",
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audioKind: "selectable",
		available: true,
		origin: "capture",
		kind: "hdmi",
		displayName: "Main camera",
		devicePath: "/dev/video0",
		...extra,
	} as StreamSource;
}

const MIC: AudioSource = {
	id: "mic",
	kind: "device",
	label: "Desk mic",
} as unknown as AudioSource;

// The device always lists this one.
const NO_AUDIO = { id: "No audio", kind: "none" } as unknown as AudioSource;

function assess(
	over: {
		config?: Partial<ConfigMessage>;
		cameras?: StreamSource[];
		mics?: AudioSource[];
		excluded?: AudioMixExcludedInput[];
		knownNames?: ReturnType<ReturnType<typeof createDeviceNames>["observe"]>;
	} = {},
) {
	const mics = [...(over.mics ?? [MIC]), NO_AUDIO];
	return assessStart({
		config: {
			source: "cam",
			relay_server: "one",
			asrc: "mic",
			...over.config,
		} as ConfigMessage,
		caps: { audio_mix: { max_inputs: 4 } } as never,
		audioExcluded: over.excluded,
		sources: { hardware: "generic", sources: over.cameras ?? [camera()] },
		netif: { eth0: { tp: 0, enabled: true, ip: "10.0.0.2" } },
		isConnected: true,
		networkIngest: null,
		pipelines: undefined,
		relays: undefined,
		managedSlots: undefined,
		audioOverride: null,
		audioSources: mics,
		audioIds: mics.map(({ id }) => id),
		lifecycle: "idle",
		optimism: "idle",
		streaming: false,
		outcomeUnknown: false,
		...(over.knownNames && { knownNames: over.knownNames }),
	});
}

const seen = createDeviceNames().observe(
	{ hardware: "generic", sources: [camera()] },
	[MIC],
	() => "Desk mic",
);

describe("assessStart notes", () => {
	it("is quiet when camera and microphone are there", () => {
		const { notes, decision } = assess();
		expect(notes).toEqual([]);
		expect(decision.state).toBe("ready");
	});

	it("names a camera without a picture and leaves Start alone", () => {
		const { notes, decision } = assess({
			cameras: [camera({ signal: "absent" } as Partial<StreamSource>)],
		});
		expect(notes).toEqual([
			{
				id: "source",
				reasonKey: "live.check.sourceNoPicture",
				name: "Main camera",
				fix: "openSource",
			},
		]);
		expect(decision.state).toBe("ready");
	});

	it.each(["present", "unknown", undefined])(
		"makes no claim about a picture that is %s",
		(signal) => {
			expect(
				assess({ cameras: [camera({ signal } as Partial<StreamSource>)] })
					.notes,
			).toEqual([]);
		},
	);

	it("names a missing microphone and leaves Start alone", () => {
		const { notes, decision } = assess({ mics: [], knownNames: seen });
		expect(notes).toEqual([
			{
				id: "audio",
				reasonKey: "live.check.audioMissing",
				name: "Desk mic",
				fix: "chooseAudioSource",
			},
		]);
		expect(decision.state).toBe("ready");
	});

	it("falls back to the saved name of a microphone it never saw", () => {
		expect(assess({ mics: [] }).notes[0]?.name).toBe("mic");
	});

	it("is quiet about sound switched off on purpose", () => {
		expect(assess({ config: { asrc: "No audio" }, mics: [] }).notes).toEqual(
			[],
		);
	});

	it.each([
		[
			"still listed as lost",
			[camera({ available: false, lost: true })],
			undefined,
		],
		["gone, seen earlier", [], seen],
	])("names a missing camera: %s", (_, cameras, knownNames) => {
		const { decision } = assess({
			cameras,
			...(knownNames && { knownNames }),
		});
		expect(decision).toEqual({
			state: "blocked",
			blockers: [
				{
					id: "source",
					reasonKey: "live.check.sourceMissing",
					name: "Main camera",
					fix: "openSource",
				},
			],
		});
	});

	it("says so without a name when the camera was never seen", () => {
		const { decision } = assess({ cameras: [] });
		expect(decision).toMatchObject({
			blockers: [{ reasonKey: "live.check.sourceMissingUnnamed" }],
		});
	});

	it("does not take another camera on the same node for the chosen one", () => {
		const other = {
			stableId: "usb:2222:0002:second",
			displayName: "Second camera",
		} as Partial<StreamSource>;
		const cameras = [camera(other)];
		const config = { source_stable_id: "usb:1111:0001:first" } as never;
		const knownNames = createDeviceNames().observe(
			{ hardware: "generic", sources: cameras },
			[],
			() => "",
		);
		expect(assess({ config, cameras, knownNames }).decision).toEqual({
			state: "blocked",
			blockers: [
				{
					id: "source",
					reasonKey: "live.check.sourceMissingUnnamed",
					fix: "openSource",
				},
			],
		});
	});

	it("still asks for a choice when none was made", () => {
		const { decision } = assess({
			config: { source: undefined } as Partial<ConfigMessage>,
			cameras: [],
		});
		expect(decision).toMatchObject({
			blockers: [{ reasonKey: "live.cannotStartNoPipeline" }],
		});
	});

	const missing = (id: string, name: string) => ({
		id,
		reasonKey: "live.check.audioMissing",
		name,
		fix: "chooseAudioSource",
	});
	const mix = { audio_inputs: [{ id: "mic" }, { id: "guest" }] } as never;
	const GUEST = {
		id: "guest",
		label: "Guest mic",
		reason: "unplugged",
	} as const;

	it("names a second microphone that is missing from the mix", () => {
		const { notes, decision } = assess({ config: mix, excluded: [GUEST] });
		expect(notes).toEqual([missing("audio-1", "Guest mic")]);
		expect(decision.state).toBe("ready");
	});

	it("is quiet about a mix input that belongs to another source", () => {
		const excluded = [{ ...GUEST, reason: "other_source" as const }];
		expect(assess({ config: mix, excluded }).notes).toEqual([]);
	});

	it("is quiet about a mix input that is listed but cannot be used yet", () => {
		const guest = {
			id: "guest",
			kind: "device",
			label: "Guest mic",
			unavailable_reason: "engine_update_required",
		} as AudioSource;
		const input = { config: mix, excluded: [GUEST], mics: [MIC, guest] };
		expect(assess(input).notes).toEqual([]);
	});

	it("is quiet about the mix when sound is switched off", () => {
		const config = { ...(mix as object), asrc: "No audio" };
		expect(assess({ config, excluded: [GUEST] }).notes).toEqual([]);
	});

	it("names camera and microphone when both are gone", () => {
		const { notes, decision } = assess({
			cameras: [],
			mics: [],
			knownNames: seen,
		});
		expect(decision).toMatchObject({
			blockers: [{ reasonKey: "live.check.sourceMissing" }],
		});
		expect(notes).toEqual([missing("audio", "Desk mic")]);
	});
});
