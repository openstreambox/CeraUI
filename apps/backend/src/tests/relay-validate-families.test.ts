import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as dns from "node:dns/promises";

import { call } from "@orpc/server";
import * as slots from "../modules/remote-control/ingest-slots.ts";
import * as probes from "../modules/streaming/transport/validate.ts";
import { relayValidateProcedure } from "../rpc/procedures/relay.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const V4 = { address: "127.0.0.1", family: 4 };
const V6 = { address: "::1", family: 6 };

const spies: Array<{ mockRestore(): void }> = [];
/** The receiver is a managed one unless a test says otherwise. */
let managedPort: number | undefined;
beforeEach(() => {
	managedPort = 9000;
	track(
		spyOn(slots, "getManagedIngestAccounts").mockImplementation(
			() => [{ host: "relay.invalid", port: managedPort }] as never,
		),
	);
});
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});
function track<T extends { mockRestore(): void }>(spy: T): T {
	spies.push(spy);
	return spy;
}

function answer(addresses: Array<{ address: string; family: number }>) {
	return track(
		spyOn(dns, "lookup").mockImplementation((async (
			_name: string,
			{ family }: { family: number },
		) => addresses.filter((entry) => entry.family === family)) as never),
	);
}

function validate(port = 9000) {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	const context: RPCContext = {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
	return call(
		relayValidateProcedure,
		{ addr: "relay.invalid", port },
		{ context },
	);
}

it("finds a receiver that only has an IPv6 address", async () => {
	const server = await Bun.udpSocket({
		hostname: "::1",
		socket: {
			data(socket, _buf, port, addr) {
				// "No such group", which is how a receiver refuses an unknown sender.
				socket.send(new Uint8Array([0x92, 0x11]), port, addr);
			},
		},
	});
	answer([V6]);
	managedPort = server.port;
	try {
		expect(await validate(server.port)).toEqual({
			valid: true,
			stage: "probe",
		});
		// Start would not find an address for any other receiver of that name.
		managedPort = undefined;
		expect(await validate(server.port)).toMatchObject({
			valid: false,
			stage: "dns",
		});
	} finally {
		server.close();
	}
});

for (const addresses of [
	[V6, V4],
	[V4, V6],
]) {
	for (const reason of ["refused", "timeout"] as const) {
		it(`tries the next address after ${reason}, first ${addresses[0]?.address}`, async () => {
			const lookup = answer(addresses);
			const probe = track(
				spyOn(probes, "probeReachability")
					.mockResolvedValueOnce({ reachable: false, reason })
					.mockResolvedValueOnce({ reachable: true }),
			);
			expect(await validate()).toEqual({ valid: true, stage: "probe" });
			expect(lookup).toHaveBeenCalledWith("relay.invalid", {
				all: true,
				family: 4,
			});
			expect(probe.mock.calls.map((args) => args[0])).toEqual([
				"127.0.0.1",
				"::1",
			]);
		});
	}
}

it("reports a failed check only after all addresses failed", async () => {
	answer([V6, V4]);
	const probe = track(
		spyOn(probes, "probeReachability").mockResolvedValue({
			reachable: false,
			reason: "refused",
		}),
	);
	expect(await validate()).toEqual({
		valid: false,
		stage: "probe",
		reason: "refused",
	});
	expect(probe).toHaveBeenCalledTimes(2);
});

it("alternates the address families, IPv4 first", async () => {
	answer([
		V6,
		{ address: "::2", family: 6 },
		V4,
		{ address: "127.0.0.2", family: 4 },
	]);
	const probe = track(
		spyOn(probes, "probeReachability").mockResolvedValue({
			reachable: false,
			reason: "refused",
		}),
	);
	await validate();
	expect(probe.mock.calls.map((args) => args[0])).toEqual([
		"127.0.0.1",
		"::1",
		"127.0.0.2",
		"::2",
	]);
});

// A monotonic test clock advances only when the simulated network consumes time.
it("spends at most nine seconds on many silent addresses, DNS included", async () => {
	let now = 0;
	track(spyOn(performance, "now").mockImplementation(() => now));
	track(
		spyOn(dns, "lookup").mockImplementation((async (
			_name: string,
			{ family }: { family: number },
		) => {
			if (family === 6) return [];
			now += 1000;
			return Array.from({ length: 10 }, (_, i) => ({
				address: `127.0.0.${i + 1}`,
				family: 4,
			}));
		}) as never),
	);
	const probe = track(
		spyOn(probes, "probeReachability").mockImplementation(
			async (_ip, _port, timeout = 3000) => {
				now += timeout;
				return { reachable: false, reason: "timeout" };
			},
		),
	);
	expect(await validate()).toEqual({
		valid: false,
		stage: "probe",
		reason: "timeout",
	});
	expect(now).toBe(9000);
	expect(probe.mock.calls.map((args) => args[2])).toEqual([3000, 3000, 2000]);
});

it("does not check an answer that DNS delivers after the deadline", async () => {
	let deliver!: (value: never) => void;
	track(
		spyOn(dns, "lookup").mockImplementation(
			() =>
				new Promise((resolve) => {
					deliver = resolve;
				}) as never,
		),
	);
	const probe = track(spyOn(probes, "probeReachability"));
	const original = globalThis.setTimeout;
	track(
		spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: () => void,
			delay: number,
		) => original(callback, delay === 9000 ? 0 : delay)) as typeof setTimeout),
	);
	expect(await validate()).toEqual({
		valid: false,
		stage: "dns",
		reason: "Cannot resolve host",
	});
	deliver([V4] as never);
	await Promise.resolve();
	expect(probe).not.toHaveBeenCalled();
});

it("goes on after an unexpected error and reports it only if nothing answers", async () => {
	answer([V4, V6]);
	const probe = track(
		spyOn(probes, "probeReachability")
			.mockRejectedValueOnce(new Error("unexpected setup"))
			.mockResolvedValueOnce({ reachable: true })
			.mockRejectedValueOnce(new Error("unexpected setup"))
			.mockResolvedValueOnce({ reachable: false, reason: "refused" }),
	);
	expect(await validate()).toEqual({ valid: true, stage: "probe" });
	await expect(validate()).rejects.toThrow("unexpected setup");
	expect(probe).toHaveBeenCalledTimes(4);
});
