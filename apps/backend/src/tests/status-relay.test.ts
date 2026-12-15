import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { StatusSchema } from "../modules/remote-control/protocol.ts";
import {
	type ControlChannel,
	isRelayable,
	RELAYABLE_TYPES,
	relayStatusToGateway,
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import { broadcastMsg, broadcastMsgLocal } from "../rpc/compat.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";

/** A fake control channel that records every frame it is asked to send. */
function makeChannel(connected = true): ControlChannel & { frames: unknown[] } {
	const frames: unknown[] = [];
	return {
		frames,
		isConnected: () => connected,
		sendFrame: (frame: unknown) => {
			frames.push(frame);
		},
	};
}

/** A fake authenticated local client that records the raw messages it receives. */
function makeClient(sent: string[]): AppWebSocket {
	return {
		data: { isAuthenticated: true, lastActive: 0 },
		send: (msg: string) => {
			sent.push(msg);
		},
	} as unknown as AppWebSocket;
}

// Other files' broadcasts advance the per-type relay seq counters.
beforeEach(() => {
	resetStatusRelay();
});

afterEach(() => {
	resetStatusRelay();
});

describe("relayStatusToGateway", () => {
	it("emits a spec-valid kind:status frame with correct type, payload, and seq", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		broadcastMsg("status", { is_streaming: true });

		expect(channel.frames).toHaveLength(1);
		const frame = channel.frames[0];

		// The frame must parse as a spec §8 status frame.
		const parsed = StatusSchema.parse(frame);
		expect(parsed.kind).toBe("status");
		expect(parsed.type).toBe("status");
		expect(parsed.payload).toEqual({ remote_status: true, is_streaming: true });
		expect(parsed.seq).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(parsed.seq)).toBe(true);
		expect(parsed.v).toBe(1);
	});

	it("stamps an independently increasing seq per status type", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		broadcastMsg("status", { a: 1 });
		broadcastMsg("status", { a: 2 });
		broadcastMsg("config", { b: 1 });

		const first = StatusSchema.parse(channel.frames[0]);
		const second = StatusSchema.parse(channel.frames[1]);
		const configFrame = StatusSchema.parse(channel.frames[2]);

		expect(second.seq).toBe(first.seq + 1);
		// config has its own counter, independent of status
		expect(configFrame.type).toBe("config");
		expect(configFrame.seq).toBe(first.seq);
	});

	it("does NOT relay when the channel reports disconnected", () => {
		const channel = makeChannel(false);
		setControlChannel(channel);

		broadcastMsg("status", { is_streaming: true });

		expect(channel.frames).toHaveLength(0);
	});

	it("is a safe no-op when no control channel is wired (Task 13 pending)", () => {
		// No setControlChannel call → channel is null.
		expect(() => broadcastMsg("status", { is_streaming: true })).not.toThrow();
	});

	it("does NOT relay a non-relayable broadcast type", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		broadcastMsg("wifi", { ssid: "x" });
		broadcastMsg("relays", { list: [] });
		broadcastMsg("ping", { t: 1 });

		expect(channel.frames).toHaveLength(0);
	});

	it("relayStatusToGateway can be called directly with an explicit seq", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		relayStatusToGateway("netif", { eth0: { up: true } }, 7);

		const parsed = StatusSchema.parse(channel.frames[0]);
		expect(parsed.type).toBe("netif");
		expect(parsed.seq).toBe(7);
		expect(JSON.stringify(parsed.payload)).not.toContain("eth0");
		expect(Object.values(parsed.payload ?? {})).toEqual([{}]);
	});
});

describe("dual delivery (local + relay)", () => {
	it("a relayed status still reaches local clients unchanged", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		const sent: string[] = [];
		const client = makeClient(sent);
		addClient(client);
		try {
			broadcastMsg("status", { is_streaming: true });
		} finally {
			removeClient(client);
		}

		// Local delivery: the client received the same payload under the type key.
		expect(sent).toHaveLength(1);
		const localMsg = JSON.parse(sent[0] as string);
		expect(localMsg.status).toEqual({ is_streaming: true });
		expect(typeof localMsg.seq).toBe("number");

		// Relay delivery: the control channel got the kind:status frame.
		expect(channel.frames).toHaveLength(1);
		const relayed = StatusSchema.parse(channel.frames[0]);
		expect(relayed.payload).toEqual({
			remote_status: true,
			is_streaming: true,
		});
	});
});

describe("broadcastMsgLocal is local-only", () => {
	it("does NOT relay to the control channel", () => {
		const channel = makeChannel();
		setControlChannel(channel);

		const sent: string[] = [];
		const client = makeClient(sent);
		addClient(client);
		try {
			broadcastMsgLocal("status", { is_streaming: true });
		} finally {
			removeClient(client);
		}

		// Local clients still receive it...
		expect(sent).toHaveLength(1);
		// ...but nothing was relayed to the gateway.
		expect(channel.frames).toHaveLength(0);
	});
});

describe("no-secrets contract", () => {
	it("generic relay excludes the separately projected notification path", () => {
		expect([...RELAYABLE_TYPES]).toEqual([
			"telemetry",
			"status",
			"config",
			"sensors",
			"netif",
			"modems",
			"device-stats",
			"device.activeProfile",
		]);
	});

	it("carries no secret-bearing or local-only types", () => {
		const forbidden = [
			"notification",
			"notifications",
			"auth",
			"auth.login",
			"auth.setPassword",
			"token",
			"password",
			"secret",
			"paseto",
			"pin",
			"remote_key",
		];
		for (const type of forbidden) {
			expect(isRelayable(type)).toBe(false);
		}

		// Defensive: no relayable type name contains a secret-shaped substring.
		const secretLike = /auth|token|password|secret|paseto|pin|key/i;
		for (const type of RELAYABLE_TYPES) {
			expect(secretLike.test(type)).toBe(false);
		}
	});
});

it("projects actual phone broadcasts including partials and every relayable type", async () => {
	const { setup } = await import("../modules/setup.ts");
	const previous = setup.engine;
	setup.engine = "none";
	const channel = makeChannel();
	setControlChannel(channel);
	try {
		broadcastMsg("status", {
			carrying: { state: "streaming" },
			wifi: { ssid: "planted-private" },
		});
		for (const type of RELAYABLE_TYPES.filter((t) => t !== "status"))
			broadcastMsg(type, { secret: "planted-private" });
		expect(channel.frames).toHaveLength(1);
		expect((channel.frames[0] as { payload: unknown }).payload).toEqual({
			remote_status: true,
			phone_box: true,
			carrying: { state: "streaming" },
		});
		expect(JSON.stringify(channel.frames)).not.toContain("planted-private");
	} finally {
		setup.engine = previous;
	}
});
it("broadcasts runtime box health changes once", async () => {
	const { markBootDegraded, resetBootReadiness } = await import(
		"../modules/system/readiness.ts"
	);
	const { setup } = await import("../modules/setup.ts");
	const previous = setup.engine;
	resetBootReadiness();
	const channel = makeChannel();
	setControlChannel(channel);
	try {
		setup.engine = "none";
		markBootDegraded("cellular");
		markBootDegraded("cellular");
		expect(channel.frames).toHaveLength(1);
		expect((channel.frames[0] as { payload: unknown }).payload).toEqual({
			remote_status: true,
			phone_box: true,
			box_health: [{ part: "cellular", since: expect.any(Number) }],
		});
		// Encoder status keeps the closed DTO: phone fields never cross.
		setup.engine = "cerastream";
		markBootDegraded("hotspot");
		expect(JSON.stringify(channel.frames.slice(1))).not.toMatch(
			/box_health|phone_box|phone_links|carrying/,
		);
	} finally {
		setup.engine = previous;
		resetBootReadiness();
	}
});

it("phone startup poweroff never waives an aggregate unknown; restart and encoder holds stay", async () => {
	const { setup } = await import("../modules/setup.ts");
	const { getDisruptiveActionDecision } = await import(
		"../modules/system/disruptive-action-runtime.ts"
	);
	const { setStreamLivenessSourceForTest } = await import(
		"../modules/system/stream-liveness-source.ts"
	);
	const { carryingTracker } = await import("../modules/system/carrying.ts");
	const old = setup.engine;
	const startup = spyOn(carryingTracker, "startupChecking").mockReturnValue(
		true,
	);
	try {
		setup.engine = "none";

		// Only the carrying restart hold may be waived (power-admission.test.ts
		// covers that with real tracker state); an unknown from anywhere else,
		// here the whole liveness source, keeps refusing.
		setStreamLivenessSourceForTest(() => "unknown");
		expect(getDisruptiveActionDecision({ powerAction: "poweroff" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
		expect(getDisruptiveActionDecision({ powerAction: "reboot" })).toEqual({
			allowed: false,
			reason: "stream_liveness_unknown",
		});
		setup.engine = "cerastream";
		expect(
			getDisruptiveActionDecision({ powerAction: "poweroff" }).allowed,
		).toBe(false);
	} finally {
		setup.engine = old;
		setStreamLivenessSourceForTest(null);
		startup.mockRestore();
	}
});

it("startup checking expires exactly at the 120 second boundary", async () => {
	const { CarryingTracker } = await import("../modules/system/carrying.ts");
	const tracker = new CarryingTracker();
	tracker.start(0);
	expect(tracker.startupChecking(119999)).toBe(true);
	expect(tracker.startupChecking(120000)).toBe(false);
	tracker.session("srt", true, 10);
	expect(tracker.startupChecking(11)).toBe(false);
});
