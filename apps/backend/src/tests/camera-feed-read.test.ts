import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	type CerastreamClient,
	type ChangeConfigParams,
	readCerastreamConfig,
	type StartParams,
	type Subscription,
} from "@ceralive/cerastream";
import type { NetworkIngest } from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import * as cameraFeedRead from "../modules/streaming/camera-feed-read.ts";
import { cameraFeedReadPipeline } from "../modules/streaming/camera-feed-read.ts";
import * as capabilities from "../modules/streaming/capabilities.ts";
import {
	CerastreamBackend,
	type CerastreamBackendDeps,
	defaultCerastreamBackendDeps,
} from "../modules/streaming/cerastream-backend.ts";
import * as pipelines from "../modules/streaming/pipelines.ts";
import {
	type Pipeline,
	sourceStartResolution,
} from "../modules/streaming/pipelines.ts";
import type { StreamRunOptions } from "../modules/streaming/streaming-backend.ts";

const MEDIAMTX_SRT: NetworkIngest = {
	rtmp: { service_active: true, url: "rtmp://192.0.2.10/publish/live" },
	srt: {
		service_active: true,
		url: "srt://192.0.2.10:4001?streamid=publish:publish/live",
		gateway: "mediamtx",
	},
};

const offersSrt = { engineOffers: (id: string) => id === "srt" };

function read(pipeline: string | undefined, ingest: NetworkIngest) {
	return cameraFeedReadPipeline(pipeline, {
		getNetworkIngest: () => ingest,
		...offersSrt,
	});
}

describe("how the engine reads a camera feed sent to the RTMP input", () => {
	test("an RTMP source is read over SRT while MediaMTX serves both", () => {
		expect(read("rtmp", MEDIAMTX_SRT)).toBe("srt");
	});

	test("the operator's SRT ingest switch does not change the read", () => {
		const srt = MEDIAMTX_SRT.srt;
		if (srt === null) throw new Error("fixture has an SRT slot");
		expect(
			read("rtmp", {
				...MEDIAMTX_SRT,
				srt: { ...srt, operator_disabled: true },
			}),
		).toBe("srt");
	});

	test.each([
		[
			"a standalone SRT gateway",
			{
				...MEDIAMTX_SRT,
				srt: { service_active: true, url: null, gateway: "srt-live-transmit" },
			},
		],
		[
			"a stopped gateway",
			{
				...MEDIAMTX_SRT,
				srt: { service_active: false, url: null, gateway: "mediamtx" },
			},
		],
		[
			"an SRT slot that names no gateway",
			{ ...MEDIAMTX_SRT, srt: { service_active: true, url: null } },
		],
		["a board without SRT ingest", { ...MEDIAMTX_SRT, srt: null }],
	] as const satisfies ReadonlyArray<readonly [string, NetworkIngest]>)(
		"%s keeps the RTMP read",
		(_name, ingest) => {
			expect(read("rtmp", ingest)).toBe("rtmp");
		},
	);

	test("an engine without an SRT source keeps the RTMP read", () => {
		expect(
			cameraFeedReadPipeline("rtmp", {
				getNetworkIngest: () => MEDIAMTX_SRT,
				engineOffers: () => false,
			}),
		).toBe("rtmp");
	});

	test.each(["srt", "hdmi", "test", undefined])(
		"source %p is read as it is",
		(pipeline) => {
			expect(read(pipeline, MEDIAMTX_SRT)).toBe(pipeline);
		},
	);
});

type Advertised = Pick<
	Pipeline,
	"defaultEngineResolution" | "supportsResolutionOverride"
> | null;

const fixedSize: NonNullable<Advertised> = {
	defaultEngineResolution: "1920x1080",
	supportsResolutionOverride: false,
};

describe("the size a start names for a source", () => {
	const find = (entry: Advertised) => () => entry;

	test.each(["rtmp", "srt"])(
		"%s names the size the engine advertises for it",
		(id) => {
			expect(sourceStartResolution(id, undefined, find(fixedSize))).toBe(
				"1920x1080",
			);
		},
	);

	test("a size chosen for another source does not reach a network source", () => {
		expect(sourceStartResolution("rtmp", "1280x720", find(fixedSize))).toBe(
			"1920x1080",
		);
	});

	test("a network source that takes the operator's size gets it", () => {
		const takesSize = { ...fixedSize, supportsResolutionOverride: true };
		expect(sourceStartResolution("rtmp", "1280x720", find(takesSize))).toBe(
			"1280x720",
		);
		expect(sourceStartResolution("rtmp", undefined, find(takesSize))).toBe(
			"1920x1080",
		);
	});

	test("a network source with no advertised size names none", () => {
		const noSize = { supportsResolutionOverride: false };
		expect(
			sourceStartResolution("rtmp", "1280x720", find(noSize)),
		).toBeUndefined();
		expect(
			sourceStartResolution("rtmp", "1280x720", find(null)),
		).toBeUndefined();
	});

	test.each(["hdmi", "test", undefined])(
		"%p keeps the operator's size",
		(id) => {
			expect(sourceStartResolution(id, "1280x720", find(fixedSize))).toBe(
				"1280x720",
			);
			expect(
				sourceStartResolution(id, undefined, find(fixedSize)),
			).toBeUndefined();
		},
	);
});

const CONFIG: RuntimeConfig = {
	pipeline: "rtmp",
	max_br: 8000,
	srt_latency: 2000,
	balancer: "adaptive",
};

const RUN_OPTS: StreamRunOptions = {
	pipeline: "rtmp",
	host: "127.0.0.1",
	port: 9000,
	streamid: "stream-1",
};

const silentLogger: CerastreamBackendDeps["logger"] = {
	debug() {},
	info() {},
	warn() {},
	error() {},
};

type CameraFeed = NonNullable<CerastreamBackendDeps["cameraFeed"]>;

type Harness = {
	readonly backend: CerastreamBackend;
	readonly configPath: string;
	readonly starts: StartParams[];
	readonly changes: ChangeConfigParams[];
};

let harnessCount = 0;

function makeHarness(config: RuntimeConfig, cameraFeed?: CameraFeed): Harness {
	const starts: StartParams[] = [];
	const changes: ChangeConfigParams[] = [];
	const subscription: Subscription = { result: { subscribed: [] }, close() {} };
	const client = {
		hello: {
			protocol: "cerastream-ipc/1",
			// An engine from before prepared starts: one plain `start` call.
			schema_version: "0.4.0",
			engine_version: "test",
		},
		start: async (params: StartParams) => {
			starts.push(params);
			return { session_id: "s1", state: "streaming" };
		},
		stop: async () => ({ state: "idle" }),
		reloadConfig: async (params: unknown) => ({ applied: params }),
		setBitrate: async (params: { max_bitrate: number }) => ({
			applied: { max_bitrate: params.max_bitrate },
		}),
		changeConfig: async (params: ChangeConfigParams) => {
			changes.push(params);
			return { attempt_id: "a1", phase: "applied", state: "streaming" };
		},
		listDevices: async () => ({ devices: [] }),
		subscribeEvents: async () => subscription,
		close: async () => {},
	} as unknown as CerastreamClient;
	harnessCount += 1;
	const configPath = join(
		tmpdir(),
		`cerastream-camera-feed-${process.pid}-${harnessCount}.json`,
	);
	const backend = new CerastreamBackend({
		connect: async () => client,
		connectOptions: {},
		getConfig: () => config,
		saveConfig: () => {},
		bridge: {
			notify() {},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus() {},
			broadcastBuffering() {},
		},
		execPath: "cerastream",
		configPath,
		logger: silentLogger,
		getActiveInput: () => undefined,
		isEmbeddedAudioActive: () => false,
		...(cameraFeed ? { cameraFeed } : {}),
	});
	return { backend, configPath, starts, changes };
}

/** The two real decisions, over a gateway and an engine the test describes. */
function cameraFeedOver(advertised: Advertised): CameraFeed {
	return {
		readPipeline: (pipeline) =>
			cameraFeedReadPipeline(pipeline, {
				getNetworkIngest: () => MEDIAMTX_SRT,
				...offersSrt,
			}),
		startResolution: (pipeline, chosen) =>
			sourceStartResolution(pipeline, chosen, () => advertised),
	};
}

const overSrt = cameraFeedOver(fixedSize);
const takesSize = cameraFeedOver({
	...fixedSize,
	supportsResolutionOverride: true,
});

async function startWith(
	config: RuntimeConfig,
	cameraFeed: CameraFeed = overSrt,
): Promise<Harness> {
	const harness = makeHarness(config, cameraFeed);
	await harness.backend.start(config, {
		...RUN_OPTS,
		pipeline: config.pipeline ?? RUN_OPTS.pipeline,
	});
	await harness.backend.settle();
	return harness;
}

// A start retires the capability snapshot the whole process shares. These
// starts talk to a stub, so they leave the snapshot other files rely on alone.
let epoch: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
	epoch = spyOn(capabilities, "beginCapabilitiesEpoch").mockImplementation(
		() => {},
	);
});
afterEach(() => {
	epoch?.mockRestore();
});

describe("what a start with a camera feed asks of the engine", () => {
	test("an RTMP source starts on the read the gateway can serve", async () => {
		const { starts } = await startWith(CONFIG);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.pipeline).toBe("srt");
	});

	test("an RTMP source names the advertised size, so 16:9 stays 16:9", async () => {
		const { starts } = await startWith(CONFIG);
		expect(starts[0]?.resolution).toBe("1920x1080");
	});

	test("a size saved for another source does not reach a network source", async () => {
		const { starts } = await startWith({ ...CONFIG, resolution: "720p" });
		expect(starts[0]?.resolution).toBe("1920x1080");
	});

	test("a network source that takes a size starts at the saved one", async () => {
		const { starts } = await startWith(
			{ ...CONFIG, resolution: "720p" },
			takesSize,
		);
		expect(starts[0]?.resolution).toBe("1280x720");
	});

	test("a network source with no advertised size names none", async () => {
		const { starts } = await startWith(
			{ ...CONFIG, resolution: "720p" },
			cameraFeedOver({ supportsResolutionOverride: false }),
		);
		expect(starts[0]).not.toHaveProperty("resolution");
	});

	test("a capture source keeps its own id and its saved size", async () => {
		const { starts } = await startWith({
			...CONFIG,
			pipeline: "hdmi",
			resolution: "720p",
		});
		expect(starts[0]?.pipeline).toBe("hdmi");
		expect(starts[0]?.resolution).toBe("1280x720");
	});

	test("a capture source with no saved size still names none", async () => {
		const { starts } = await startWith({ ...CONFIG, pipeline: "hdmi" });
		expect(starts[0]).not.toHaveProperty("resolution");
	});

	test("a switch to the RTMP source mid-stream names the same read and size", async () => {
		const { backend, changes } = await startWith({
			...CONFIG,
			pipeline: "hdmi",
		});
		await backend.changeConfig({ pipeline: "rtmp" });
		expect(changes).toEqual([{ pipeline: "srt", resolution: "1920x1080" }]);
	});

	test("a switch to the RTMP source drops the size the last source ran at", async () => {
		const { backend, changes } = await startWith({
			...CONFIG,
			pipeline: "hdmi",
		});
		await backend.changeConfig({ pipeline: "rtmp", resolution: "1280x720" });
		expect(changes).toEqual([{ pipeline: "srt", resolution: "1920x1080" }]);
	});

	test("a switch to a network source that takes a size keeps the one asked", async () => {
		const { backend, changes } = await startWith(
			{ ...CONFIG, pipeline: "hdmi" },
			takesSize,
		);
		await backend.changeConfig({ pipeline: "rtmp", resolution: "1280x720" });
		expect(changes).toEqual([{ pipeline: "srt", resolution: "1280x720" }]);
	});

	test("a switch to a network source with no advertised size names none", async () => {
		const { backend, changes } = await startWith(
			{ ...CONFIG, pipeline: "hdmi" },
			cameraFeedOver({ supportsResolutionOverride: false }),
		);
		await backend.changeConfig({ pipeline: "rtmp", resolution: "1280x720" });
		expect(changes).toEqual([{ pipeline: "srt" }]);
	});

	test("a switch to a capture source keeps the size it was asked with", async () => {
		const { backend, changes } = await startWith(CONFIG);
		await backend.changeConfig({ pipeline: "hdmi", resolution: "1280x720" });
		expect(changes).toEqual([{ pipeline: "hdmi", resolution: "1280x720" }]);
	});

	test("a change that names no source is passed on untouched", async () => {
		const { backend, changes } = await startWith(CONFIG);
		await backend.changeConfig({ framerate: 30 });
		expect(changes).toEqual([{ framerate: 30 }]);
	});
});

describe("the engine config written for a camera feed", () => {
	test("it carries the same read and size a start names", () => {
		const config: RuntimeConfig = { ...CONFIG, resolution: "720p" };
		const { backend, configPath } = makeHarness(config, overSrt);
		try {
			backend.writeConfig(config);
			const written = readCerastreamConfig(configPath);
			expect(written.pipeline).toBe("srt");
			expect(written.resolution).toBe("1920x1080");
		} finally {
			rmSync(configPath, { force: true });
		}
	});

	test("a capture source is written with its own id and saved size", () => {
		const config: RuntimeConfig = {
			...CONFIG,
			pipeline: "hdmi",
			resolution: "720p",
		};
		const { backend, configPath } = makeHarness(config, overSrt);
		try {
			backend.writeConfig(config);
			const written = readCerastreamConfig(configPath);
			expect(written.pipeline).toBe("hdmi");
			expect(written.resolution).toBe("1280x720");
		} finally {
			rmSync(configPath, { force: true });
		}
	});
});

describe("the adapter the running box uses", () => {
	test("asks the live gateway and registry for the read and the size", async () => {
		const read = spyOn(
			cameraFeedRead,
			"cameraFeedReadPipeline",
		).mockImplementation(((pipeline: string | undefined) =>
			pipeline === "rtmp" ? "srt" : pipeline) as typeof cameraFeedReadPipeline);
		const size = spyOn(pipelines, "sourceStartResolution").mockImplementation(
			() => "1920x1080",
		);
		try {
			const wired = defaultCerastreamBackendDeps(() => {}).cameraFeed;
			expect(wired).toBeDefined();
			const { starts } = await startWith(
				{ ...CONFIG, resolution: "720p" },
				wired,
			);
			expect(starts[0]?.pipeline).toBe("srt");
			expect(starts[0]?.resolution).toBe("1920x1080");
			expect(read).toHaveBeenCalledWith("rtmp");
			expect(size).toHaveBeenCalledWith("rtmp", "1280x720");
		} finally {
			read.mockRestore();
			size.mockRestore();
		}
	});
});
