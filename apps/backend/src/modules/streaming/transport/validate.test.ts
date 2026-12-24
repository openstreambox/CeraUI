import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { permitDocumentationTargetForTest } from "../../../../../../scripts/test-safety.ts";

import { probeReachability } from "./validate.ts";

type AnyUdpSocket = Awaited<ReturnType<typeof Bun.udpSocket>>;

const open: AnyUdpSocket[] = [];

afterEach(() => {
	while (open.length > 0) {
		try {
			open.pop()?.close();
		} catch {
			// already closed
		}
	}
});

/**
 * What srtla_rec does with an unregistered address: a REG2 for a group it does
 * not know gets REG_NGP, every other packet is dropped without a reply.
 */
async function srtlaReceiver({ lost = 0 } = {}): Promise<AnyUdpSocket> {
	let received = 0;
	const receiver = await Bun.udpSocket({
		socket: {
			data(socket, packet, port, addr) {
				if (++received <= lost) return;
				if (packet.length === 258 && packet[0] === 0x92 && packet[1] === 0x01)
					socket.send(new Uint8Array([0x92, 0x11]), port, addr);
			},
		},
	});
	open.push(receiver);
	return receiver;
}

describe("probeReachability", () => {
	it.each(["ENETUNREACH", "EHOSTUNREACH"])(
		"reports refused when socket setup throws %s synchronously",
		async (code) => {
			const socketSpy = spyOn(Bun, "udpSocket").mockImplementation(() => {
				throw Object.assign(new Error(code), { code });
			});
			try {
				await expect(probeReachability("192.0.2.1", 9999)).resolves.toEqual({
					reachable: false,
					reason: "refused",
				});
			} finally {
				socketSpy.mockRestore();
			}
		},
	);

	it("rejects with the original unexpected synchronous socket setup error", async () => {
		const error = new Error("unexpected socket setup failure");
		const socketSpy = spyOn(Bun, "udpSocket").mockImplementation(() => {
			throw error;
		});
		try {
			await expect(probeReachability("192.0.2.1", 9999)).rejects.toBe(error);
		} finally {
			socketSpy.mockRestore();
		}
	});

	it("reports reachable when the peer answers", async () => {
		const server = await Bun.udpSocket({
			socket: {
				data(socket, _buf, port, addr) {
					socket.send("pong", port, addr);
				},
			},
		});
		open.push(server);

		const result = await probeReachability("127.0.0.1", server.port, 1000);
		expect(result).toEqual({ reachable: true });
	});

	it("reports reachable for an SRTLA receiver, which only answers registrations", async () => {
		const receiver = await srtlaReceiver();
		const result = await probeReachability("127.0.0.1", receiver.port, 1000);
		expect(result).toEqual({ reachable: true });
	});

	it("asks again when the first packet is lost", async () => {
		const receiver = await srtlaReceiver({ lost: 1 });
		const result = await probeReachability("127.0.0.1", receiver.port, 2500);
		expect(result).toEqual({ reachable: true });
	});

	it("reports refused when no listener is bound to the port", async () => {
		// Bind then immediately release a port so it is almost certainly closed;
		// a connected UDP probe to a dead loopback port draws ICMP unreachable.
		const placeholder = await Bun.udpSocket({});
		const deadPort = placeholder.port;
		placeholder.close();

		const result = await probeReachability("127.0.0.1", deadPort, 1000);
		expect(result).toEqual({ reachable: false, reason: "refused" });
	});

	it("reports timeout when an open port never answers", async () => {
		// A bound-but-silent listener keeps the port open (no ICMP refusal) and
		// never replies, so the probe can only resolve via its timeout bound.
		const silent = await Bun.udpSocket({ socket: { data() {} } });
		open.push(silent);

		const start = Date.now();
		const result = await probeReachability("127.0.0.1", silent.port, 150);
		expect(result).toEqual({ reachable: false, reason: "timeout" });
		expect(Date.now() - start).toBeGreaterThanOrEqual(140);
	});

	it("settles within the timeout bound even for a black-hole address", async () => {
		// TEST-NET-1 (RFC 5737) is non-routable; packets are dropped → timeout,
		// and the promise must still settle inside the bound (no event-loop wedge).
		const start = Date.now();
		// TEST-NET-1 leaves the host by design here; the guard permits only this address.
		permitDocumentationTargetForTest("192.0.2.1");
		const result = await probeReachability("192.0.2.1", 9999, 200);
		expect(result.reachable).toBe(false);
		expect(Date.now() - start).toBeLessThan(2000);
	});
});

it("socket setup can fail synchronously when a destination family has no route", async () => {
	const socket = spyOn(Bun, "udpSocket").mockImplementationOnce(() => {
		throw Object.assign(
			new Error("ENETUNREACH: network is unreachable, connect"),
			{ code: "ENETUNREACH" },
		);
	});
	try {
		await expect(probeReachability("2001:db8::1", 9000, 100)).resolves.toEqual({
			reachable: false,
			reason: "refused",
		});
	} finally {
		socket.mockRestore();
	}
});

for (const asynchronous of [false, true]) {
	it(`preserves unexpected socket setup failures (async: ${asynchronous})`, async () => {
		const error = new Error("unexpected socket setup failure");
		const socket = spyOn(Bun, "udpSocket").mockImplementationOnce(() => {
			if (asynchronous) return Promise.reject(error);
			throw error;
		});
		try {
			await expect(probeReachability("127.0.0.1", 9000, 100)).rejects.toBe(
				error,
			);
		} finally {
			socket.mockRestore();
		}
	});
	for (const code of [
		"ENETUNREACH",
		"EHOSTUNREACH",
		"EAFNOSUPPORT",
		"EADDRNOTAVAIL",
	]) {
		it(`classifies known setup failure ${code} (async: ${asynchronous})`, async () => {
			const error = Object.assign(new Error("no route"), { code });
			const socket = spyOn(Bun, "udpSocket").mockImplementationOnce(() => {
				if (asynchronous) return Promise.reject(error);
				throw error;
			});
			try {
				await expect(
					probeReachability("2001:db8::1", 9000, 100),
				).resolves.toEqual({ reachable: false, reason: "refused" });
			} finally {
				socket.mockRestore();
			}
		});
	}
}

// Check listener availability separately so a broken probe cannot become a skip.
let ipv6Available = false;
try {
	const listener = await Bun.udpSocket({ hostname: "::1" });
	listener.close();
	ipv6Available = true;
} catch (error) {
	if (
		!(error instanceof Error) ||
		!("code" in error) ||
		!["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"].includes(
			String(error.code),
		)
	)
		throw error;
}
it.skipIf(!ipv6Available)("reaches a real IPv6 loopback peer", async () => {
	const server = await Bun.udpSocket({
		hostname: "::1",
		socket: {
			data(socket, _buf, port, addr) {
				socket.send("pong", port, addr);
			},
		},
	});
	open.push(server);
	expect(await probeReachability("::1", server.port, 1000)).toEqual({
		reachable: true,
	});
});

it("does not classify message-only errors as Bun system errors", async () => {
	const error = new Error("network is unreachable");
	const socket = spyOn(Bun, "udpSocket").mockRejectedValueOnce(error);
	try {
		await expect(probeReachability("::1", 9000)).rejects.toBe(error);
	} finally {
		socket.mockRestore();
	}
});

it("times out during socket setup and closes a socket delivered late", async () => {
	let deliver!: (socket: AnyUdpSocket) => void;
	const create = spyOn(Bun, "udpSocket").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				deliver = resolve;
			}),
	);
	const close = { count: 0 };
	try {
		expect(await probeReachability("127.0.0.1", 9000, 5)).toEqual({
			reachable: false,
			reason: "timeout",
		});
		deliver({
			close: () => {
				close.count++;
			},
		} as AnyUdpSocket);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(close.count).toBe(1);
	} finally {
		create.mockRestore();
	}
});
