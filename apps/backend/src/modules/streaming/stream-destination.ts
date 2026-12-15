import {
	type ArmedStreamConfig,
	pinnedLaunchedAudio,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";

/**
 * Where a launch with these settings sends: receiver, relay and stream ID, as
 * one comparable text. An empty setting counts as an absent one.
 */
export function destinationOf(config: Partial<ArmedStreamConfig>): string {
	return JSON.stringify(
		[
			config.relay_server,
			config.relay_account,
			config.relay_streamid_override,
			config.srtla_addr,
			config.srtla_port,
			config.srt_streamid,
			config.selected_ingest_endpoint,
		].map((value) => value || null),
	);
}

/** The latest launch that went on air, with the destination its request named. */
let committed: { readonly destination: string | undefined } | undefined;

/** A launch committed: remembers where the request it sent goes. */
export function rememberStreamedDestination(): void {
	const sent = pinnedLaunchedAudio();
	committed = {
		destination: sent === undefined ? undefined : destinationOf(sent),
	};
}

/**
 * Where the stream that ran last was launched to. Before the first commit of
 * this process the restoration marker says it, for the stream of the process
 * before. `undefined` without evidence; the saved settings are none.
 */
export function streamedDestination(): string | undefined {
	if (committed !== undefined) return committed.destination;
	const marker = readArmedStreamMarker();
	return marker === undefined ? undefined : destinationOf(marker.config);
}

/** Tests only. */
export function forgetStreamedDestinationForTest(): void {
	committed = undefined;
}
