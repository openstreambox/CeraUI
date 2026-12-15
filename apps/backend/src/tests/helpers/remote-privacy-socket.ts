import { afterEach, beforeEach, mock, spyOn } from "bun:test";
import * as outbound from "../../helpers/outbound-websocket.ts";
import * as mockService from "../../mocks/mock-service.ts";
import * as dns from "../../modules/network/dns.ts";
import * as gateways from "../../modules/network/gateways.ts";
import { getRemoteWebSocket, initRemote } from "../../modules/remote/remote.ts";
import * as ssh from "../../modules/system/ssh.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { StubRemoteSocket } from "./status-client.ts";

type SocketFactory = (url: string | URL) => StubRemoteSocket;

function trackTimers(
	name: "setTimeout" | "setInterval",
	cancel: (handle: ReturnType<typeof setTimeout>) => void,
): () => void {
	const handles = new Set<ReturnType<typeof setTimeout>>();
	// Retain the handles even if the calling suite restores all mocks first.
	const schedule = new Proxy(globalThis[name], {
		apply(timer, receiver, args) {
			const handle: ReturnType<typeof setTimeout> = Reflect.apply(
				timer,
				receiver,
				args,
			);
			handles.add(handle);
			return handle;
		},
	});
	const spy = spyOn(globalThis, name).mockImplementation(schedule);
	return () => {
		for (const handle of handles) cancel(handle);
		spy.mockRestore();
	};
}

export function stubRemoteSocket(
	create: SocketFactory = () => new StubRemoteSocket(),
): () => void {
	const sockets = new Set<StubRemoteSocket>();
	const dial = spyOn(outbound, "openOutboundWebSocket").mockImplementation(
		(url) => {
			const socket = create(url);
			sockets.add(socket);
			return socket.asWebSocket();
		},
	);
	const clearTimeouts = trackTimers("setTimeout", clearTimeout);
	const clearIntervals = trackTimers("setInterval", clearInterval);
	return () => {
		clearTimeouts();
		clearIntervals();
		const current = getRemoteWebSocket();
		const clearCloseTimeouts = trackTimers("setTimeout", clearTimeout);
		const queue = spyOn(gateways, "queueUpdateGw").mockImplementation(
			() => undefined,
		);
		try {
			for (const socket of sockets) {
				// A stale close event would clear the current peer.
				if (socket.asWebSocket() === current) socket.terminate();
				socket.removeAllListeners();
			}
		} finally {
			clearCloseTimeouts();
			queue.mockRestore();
			dial.mockRestore();
		}
	};
}

export function useStubRemoteSocket(create?: SocketFactory): void {
	let close: () => void;
	beforeEach(() => {
		close = stubRemoteSocket(create);
	});
	afterEach(() => {
		close();
	});
}

const keepalives: ReturnType<typeof setInterval>[] = [];

export function useRemotePrivacySocket(): void {
	useStubRemoteSocket();
	beforeEach(() => {
		spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
		spyOn(dns, "dnsCacheResolve").mockResolvedValue({
			addrs: ["127.0.0.1"],
			fromCache: false,
		});
		spyOn(ssh, "getSshStatus").mockResolvedValue(undefined);
	});
	afterEach(() => {
		disconnectRemote();
		mock.restore();
	});
}

/**
 * Drop the stub connection the way a closed socket does, so a later file does
 * not inherit it, and cancel the reconnect and gateway election that queues.
 * Its keepalive stops, and the config its login snapshot recorded as told is
 * forgotten, or a later save re-broadcasts the keys a test's restore removed.
 */
export function disconnectRemote(): void {
	const retry = spyOn(globalThis, "setTimeout");
	const election = spyOn(gateways, "queueUpdateGw").mockReturnValue(undefined);
	getRemoteWebSocket()?.emit("close");
	for (const result of retry.mock.results)
		if (result.type === "return") clearTimeout(result.value);
	retry.mockRestore();
	election.mockRestore();
	for (const keepalive of keepalives.splice(0)) clearInterval(keepalive);
	broadcastConfig({});
}

/** Connect the stub; {@link disconnectRemote} stops the keepalive this starts. */
export async function connectRemote(): Promise<StubRemoteSocket> {
	// Not spyOn: it hands back a caller's own setInterval spy, then restores it.
	const schedule = globalThis.setInterval;
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
		const keepalive = schedule(...args);
		keepalives.push(keepalive);
		return keepalive;
	}) as typeof setInterval;
	try {
		await initRemote();
	} finally {
		globalThis.setInterval = schedule;
	}
	const socket = getRemoteWebSocket();
	if (!(socket instanceof StubRemoteSocket)) throw new Error("missing remote");
	return socket;
}

export async function authenticateRemote(): Promise<StubRemoteSocket> {
	const socket = await connectRemote();
	socket.emit("message", Buffer.from('{"remote":{"auth/encoder":true}}'));
	return socket;
}
