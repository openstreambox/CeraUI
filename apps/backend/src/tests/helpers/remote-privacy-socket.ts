import { afterEach, beforeEach, mock, spyOn } from "bun:test";
import * as outbound from "../../helpers/outbound-websocket.ts";
import * as mockService from "../../mocks/mock-service.ts";
import * as dns from "../../modules/network/dns.ts";
import { getRemoteWebSocket, initRemote } from "../../modules/remote/remote.ts";
import * as ssh from "../../modules/system/ssh.ts";
import { StubRemoteSocket } from "./status-client.ts";

type SocketFactory = (url: string | URL) => StubRemoteSocket;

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
	return () => {
		const current = getRemoteWebSocket();
		for (const socket of sockets) {
			// Close only the live peer. A stale close event would clear its successor.
			if (socket.asWebSocket() === current) socket.emit("close");
			socket.removeAllListeners();
		}
		dial.mockRestore();
	};
}

export function useStubRemoteSocket(create?: SocketFactory): void {
	let close: () => void;
	let timeouts: ReturnType<typeof spyOn<typeof globalThis, "setTimeout">>;
	let intervals: ReturnType<typeof spyOn<typeof globalThis, "setInterval">>;
	beforeEach(() => {
		close = stubRemoteSocket(create);
		intervals = spyOn(globalThis, "setInterval");
		timeouts = spyOn(globalThis, "setTimeout");
	});
	afterEach(() => {
		close();
		for (const result of intervals.mock.results)
			if (result.type === "return") clearInterval(result.value);
		for (const result of timeouts.mock.results)
			if (result.type === "return") clearTimeout(result.value);
		intervals.mockRestore();
		timeouts.mockRestore();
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
