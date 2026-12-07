import { afterEach, beforeEach, mock, spyOn } from "bun:test";
import * as outbound from "../../helpers/outbound-websocket.ts";
import * as mockService from "../../mocks/mock-service.ts";
import * as dns from "../../modules/network/dns.ts";
import * as gateways from "../../modules/network/gateways.ts";
import { getRemoteWebSocket, initRemote } from "../../modules/remote/remote.ts";
import * as ssh from "../../modules/system/ssh.ts";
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
		mock.restore();
	});
}

export async function authenticateRemote(): Promise<StubRemoteSocket> {
	await initRemote();
	const socket = getRemoteWebSocket();
	if (!(socket instanceof StubRemoteSocket)) throw new Error("missing remote");
	socket.emit("message", Buffer.from('{"remote":{"auth/encoder":true}}'));
	return socket;
}
