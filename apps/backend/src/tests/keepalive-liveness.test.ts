import { describe, expect, it, setSystemTime } from "bun:test";
import { getms } from "../helpers/time.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { createContext, initSocketData } from "../rpc/context.ts";
import { addClient, pruneStaleClients, removeClient } from "../rpc/events.ts";
import { HEARTBEAT_STALE_THRESHOLD_MS } from "../rpc/heartbeat.ts";
import type { AppWebSocket } from "../rpc/types.ts";

const stale = () => getms() - (HEARTBEAT_STALE_THRESHOLD_MS + 5_000);

function makeClient(lastActive: number): {
	ws: AppWebSocket;
	closed: () => boolean;
} {
	let isClosed = false;
	const ws = {
		data: { isAuthenticated: true, lastActive },
		remoteAddress: "test",
		send: () => {},
		close: () => {
			isClosed = true;
		},
	} as unknown as AppWebSocket;
	return { ws, closed: () => isClosed };
}

// Regression for the every-~15s reconnect loop: an idle authenticated client
// making no RPC calls survives only because its keepalive/pong refreshes
// lastActive; pruneStaleClients() must then spare it. A genuinely silent
// (half-open) socket has no inbound frame and is still pruned.
describe("inbound frame refreshes lastActive (reconnect-loop regression)", () => {
	const handler = createWebSocketHandler();

	it("a keepalive frame advances lastActive so prune spares a live idle client", () => {
		const t0 = stale();
		const { ws, closed } = makeClient(t0);
		handler.message?.(ws, JSON.stringify({ keepalive: null }));
		expect(ws.data.lastActive).toBeGreaterThan(t0);
		addClient(ws);
		try {
			pruneStaleClients(HEARTBEAT_STALE_THRESHOLD_MS);
		} finally {
			removeClient(ws);
		}
		expect(closed()).toBe(false);
	});

	it("a pong frame advances lastActive", () => {
		const t0 = stale();
		const { ws } = makeClient(t0);
		handler.message?.(ws, JSON.stringify({ pong: true }));
		expect(ws.data.lastActive).toBeGreaterThan(t0);
	});

	it("a silent (half-open) socket with no inbound frame is still pruned", () => {
		const { ws, closed } = makeClient(stale());
		addClient(ws);
		try {
			pruneStaleClients(HEARTBEAT_STALE_THRESHOLD_MS);
		} finally {
			removeClient(ws);
		}
		expect(closed()).toBe(true);
	});
});

// The device sets its clock from the network minutes after boot, often by weeks.
describe("a device clock step does not decide who is alive", () => {
	const handler = createWebSocketHandler();
	const DAY_MS = 86_400_000;

	it("a page that was heard a moment ago survives a step forward", () => {
		const { ws, closed } = makeClient(0);
		handler.message?.(ws, JSON.stringify({ keepalive: null }));
		addClient(ws);
		try {
			setSystemTime(new Date(Date.now() + 45 * DAY_MS));
			expect(pruneStaleClients(HEARTBEAT_STALE_THRESHOLD_MS)).toBe(0);
		} finally {
			setSystemTime();
			removeClient(ws);
		}
		expect(closed()).toBe(false);
	});

	it("so does one that only just connected or logged in", () => {
		const fresh = makeClient(0);
		fresh.ws.data = initSocketData();
		const authed = makeClient(0);
		createContext(authed.ws).authenticate();
		const marked = makeClient(0);
		createContext(marked.ws).markActive();
		const all = [fresh, authed, marked];
		for (const { ws } of all) addClient(ws);
		try {
			setSystemTime(new Date(Date.now() + 45 * DAY_MS));
			expect(pruneStaleClients(HEARTBEAT_STALE_THRESHOLD_MS)).toBe(0);
		} finally {
			setSystemTime();
			for (const { ws } of all) removeClient(ws);
		}
	});

	it("a silent socket is still pruned after a step back", () => {
		const { ws, closed } = makeClient(stale());
		addClient(ws);
		try {
			setSystemTime(new Date(Date.now() - 45 * DAY_MS));
			pruneStaleClients(HEARTBEAT_STALE_THRESHOLD_MS);
		} finally {
			setSystemTime();
			removeClient(ws);
		}
		expect(closed()).toBe(true);
	});
});
