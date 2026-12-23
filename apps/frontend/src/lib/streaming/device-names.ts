import type { AudioSource, SourcesMessage } from "@ceraui/rpc/schemas";

/**
 * Names of the cameras and microphones listed so far. An unplugged device has no
 * row left to read a name from, and "this one is missing" needs one.
 */
export function createDeviceNames() {
	const sources = new Map<string, string>();
	const audio = new Map<string, string>();
	const names = {
		source: (id: string) => sources.get(id),
		audio: (id: string) => audio.get(id),
	};

	return {
		observe(
			sourcesMessage: SourcesMessage | undefined,
			audioSources: readonly AudioSource[] | undefined,
			audioLabel: (source: AudioSource) => string,
		) {
			for (const source of sourcesMessage?.sources ?? [])
				if (source.origin === "capture")
					sources.set(source.id, source.displayName);
			for (const source of audioSources ?? [])
				if (source.kind === "device") audio.set(source.id, audioLabel(source));
			return names;
		},
	};
}
