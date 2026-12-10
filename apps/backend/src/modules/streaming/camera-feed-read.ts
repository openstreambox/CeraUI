// How the engine reads a camera feed that was published to the local gateway.

import type { NetworkIngest } from "@ceraui/rpc/schemas";
import { getNetworkIngestInfo } from "../network/network-ingest.ts";
import { searchPipelines } from "./pipelines.ts";

export type CameraFeedReadDeps = {
	getNetworkIngest: () => NetworkIngest;
	engineOffers: (pipelineId: string) => boolean;
};

const defaultDeps: CameraFeedReadDeps = {
	getNetworkIngest: getNetworkIngestInfo,
	engineOffers: (pipelineId) => searchPipelines(pipelineId) !== null,
};

/**
 * The engine pipeline that reads the operator's source.
 *
 * The engine pulls an RTMP source as a legacy RTMP reader, and MediaMTX hands
 * H.265 only to readers that negotiate Enhanced RTMP. An H.265 camera feed
 * therefore reaches the engine as audio alone. MediaMTX serves the same
 * `publish/live` path on its SRT side as MPEG-TS, which carries H.264 and
 * H.265 alike, and the engine's SRT input reads exactly that path. So while
 * MediaMTX terminates SRT, an RTMP source is read over SRT.
 *
 * Only the engine's reader changes: the operator's source stays `rtmp`. The
 * standalone SRT gateway of older images never sees an RTMP publish, so there
 * the RTMP reader stays. The operator's SRT ingest switch does not stop this
 * read: one MediaMTX serves both protocols and runs while either is wanted.
 */
export function cameraFeedReadPipeline<T extends string | undefined>(
	pipeline: T,
	deps: CameraFeedReadDeps = defaultDeps,
): T | "srt" {
	if (pipeline !== "rtmp") return pipeline;
	const srt = deps.getNetworkIngest().srt;
	if (srt?.gateway !== "mediamtx" || !srt.service_active) return pipeline;
	return deps.engineOffers("srt") ? "srt" : pipeline;
}
