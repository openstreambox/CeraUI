import {
	type StreamingConfigInput,
	streamingConfigInputSchema,
} from "@ceraui/rpc/schemas";

import { dropsStreamIdOverride } from "./stream-id-override.ts";

function definedFields(input: StreamingConfigInput): StreamingConfigInput {
	return Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	) as StreamingConfigInput;
}

export function mergePersistedStartConfig(
	persistedConfig: unknown,
	requestedConfig: unknown,
): StreamingConfigInput {
	const persisted = streamingConfigInputSchema.parse(persistedConfig);
	const requested = definedFields(
		streamingConfigInputSchema.parse(requestedConfig),
	);
	const effective: StreamingConfigInput = { ...persisted, ...requested };
	// A source brings its own capture input: one that has none clears the saved.
	if (requested.source !== undefined)
		effective.selected_video_input = requested.selected_video_input;

	const requestsManualEndpoint =
		requested.srtla_addr !== undefined || requested.srtla_port !== undefined;
	if (requested.relay_server !== undefined) {
		effective.srtla_addr = undefined;
		effective.srtla_port = undefined;
	} else if (requestsManualEndpoint) {
		effective.relay_server = undefined;
		effective.relay_account = undefined;
	}

	if (!requestsManualEndpoint && requested.relay_account !== undefined) {
		effective.srt_streamid = undefined;
	} else if (requested.srt_streamid !== undefined) {
		effective.relay_account = undefined;
	}

	// Empty, not absent: an absent one would leave the saved override in place.
	if (dropsStreamIdOverride(persisted, requested, "start"))
		effective.relay_streamid_override = "";

	return effective;
}
