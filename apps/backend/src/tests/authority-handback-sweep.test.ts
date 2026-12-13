import { expect, test } from "bun:test";
import {
	type CerastreamClient,
	type EventParams,
	LIFECYCLE_AUTHORITY_FEATURE,
} from "@ceralive/cerastream";

import {
	type AuthorityIo,
	newBoundStream,
	type StopFacts,
	settleBound,
} from "../modules/streaming/authority-stop.ts";

// An admission recovery after a Stop missed its release bound reads the engine
// again. Only the original instance's own release record proves the stream it
// was asked to stop ended; a successor's Idle hands admission back and says
// nothing about the original sender. Made-up instances and stream ids.

const INSTANCE_A = "instance-a";
const INSTANCE_B = "instance-b";
const STREAM_X = "11111111-1111-4111-8111-111111111111";

type Status = Extract<EventParams, { type: "status" }>;

function peer(instance: string, frame: Omit<Status, "type" | "seq">) {
	return {
		hello: { instance_id: instance },
		getCapabilities: async () => ({
			features: [LIFECYCLE_AUTHORITY_FEATURE],
		}),
		stop: async () => {
			throw new Error("an admission recovery writes no Stop");
		},
		subscribeEvents: async (
			_params: unknown,
			onEvent: (event: Status) => void,
		) => {
			queueMicrotask(() =>
				onEvent({ type: "status", seq: 1, snapshot: true, ...frame }),
			);
			return { close: () => {} };
		},
		close: async () => {},
	} as unknown as CerastreamClient;
}

function io(
	instance: string,
	frame: Omit<Status, "type" | "seq">,
): AuthorityIo {
	return {
		connect: async () => peer(instance, frame),
		ownsTarget: () => false,
		schedule: (callback, ms) => setTimeout(callback, Math.min(ms, 1_000)),
		cancel: (timer) => clearTimeout(timer),
		warn: () => {},
		showsNoSession: async () => false,
	};
}

async function recover(instance: string, frame: Omit<Status, "type" | "seq">) {
	const facts: StopFacts = {
		authority: true,
		cause: "engine_loss",
		target: newBoundStream(INSTANCE_A, STREAM_X, true),
	};
	const swept: boolean[] = [];
	let handback = false;
	const flight = settleBound(
		io(instance, frame),
		facts,
		true,
		async (released) => {
			swept.push(released);
		},
		{
			requireRelease: true,
			recoverAdmission: true,
			noteAdmissionHandback: () => {
				handback = true;
			},
		},
	);
	await flight.settled;
	return { swept, handback };
}

test("successor Idle after release timeout sweeps without stamping", async () => {
	const { swept, handback } = await recover(INSTANCE_B, {
		state: "idle",
		streaming: false,
		vacant: true,
	});

	expect(swept).toEqual([false]);
	expect(handback).toBe(true);
});

test("the original instance's release record in admission recovery sweeps with stamping", async () => {
	const { swept, handback } = await recover(INSTANCE_A, {
		state: "idle",
		streaming: false,
		vacant: true,
		last_end: {
			stream_id: STREAM_X,
			outcome: "released",
			cause: "engine",
			live_ms: 1_000,
		},
	});

	expect(swept).toEqual([true]);
	expect(handback).toBe(false);
});
