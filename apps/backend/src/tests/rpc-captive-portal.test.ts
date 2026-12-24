import { beforeEach, expect, mock, test } from "bun:test";
import { call } from "@orpc/server";
import { createContext } from "../rpc/context.ts";
import type { AppWebSocket } from "../rpc/types.ts";

const start = mock(
	async (
		_peer: string,
		_radio: string,
		_incarnation: string,
		_via?: string,
	) => ({
		phase: "signing_in" as const,
	}),
);
const finish = mock(async (_peer: string, _via?: string) => ({
	phase: "needs_sign_in" as const,
}));
const refresh = mock(async (_peer: string, _via?: string) => ({
	phase: "idle" as const,
}));
const { createCaptivePortalProcedure } = await import(
	"../rpc/procedures/captive-portal.procedure.ts"
);
const captivePortalProcedure = createCaptivePortalProcedure(async () => ({
	start,
	finish,
	refresh,
}));
const context = (authenticated = true) =>
	createContext({
		remoteAddress: "::ffff:10.42.0.2",
		data: { isAuthenticated: authenticated, lastActive: 0 },
	} as unknown as AppWebSocket);
beforeEach(() => {
	start.mockClear();
	finish.mockClear();
	refresh.mockClear();
});
test("anonymous and relayed callers never reach the forwarding owner", async () => {
	await expect(
		call(
			captivePortalProcedure,
			{ action: "start", radio: 2 },
			{ context: context(false) },
		),
	).rejects.toThrow("Authentication required");
	const remote = context();
	remote.setSenderId("remote-helper");
	await expect(
		call(
			captivePortalProcedure,
			{ action: "start", radio: 2 },
			{ context: remote },
		),
	).rejects.toThrow("not_on_box_wifi");
	expect(start).not.toHaveBeenCalled();
});
test("the transport peer wins over a caller's requested phone", async () => {
	const input = {
		action: "start" as const,
		radio: 2,
		incarnation: "venue-incarnation",
		phone: "10.42.0.99",
		mac: "02:00:00:00:00:99",
	};
	await call(captivePortalProcedure, input, { context: context() });
	expect(start).toHaveBeenCalledWith(
		"10.42.0.2",
		"2",
		"venue-incarnation",
		undefined,
		undefined,
		undefined,
	);
	await call(
		captivePortalProcedure,
		{ ...input, path: "proxy" },
		{ context: context() },
	);
	expect(start.mock.lastCall?.at(5)).toBe("proxy");
});

test("a start without the venue row's incarnation never reaches the owner", async () => {
	for (const input of [
		{ action: "start" as const, radio: 2 },
		{ action: "start" as const, incarnation: "venue-incarnation" },
	])
		await expect(
			call(captivePortalProcedure, input, { context: context() }),
		).rejects.toThrow("Choose Wi-Fi");
	for (const incarnation of ["", "not a token"])
		await expect(
			call(
				captivePortalProcedure,
				{ action: "start", radio: 2, incarnation },
				{ context: context() },
			),
		).rejects.toThrow();
	expect(start).not.toHaveBeenCalled();
});

const frontDoor = (holds: () => boolean) =>
	createContext({
		remoteAddress: "127.0.0.1",
		data: {
			isAuthenticated: true,
			lastActive: 0,
			ingressPath: {
				peer: "10.42.0.13",
				interface: "wlan1",
				local: "10.42.0.1",
			},
			ingressLifetime: { ifindex: 9, incarnation: 4 },
			ingressPathValid: holds,
		},
	} as unknown as AppWebSocket);
test("behind the front door the window is keyed by the phone and its AP", async () => {
	const proxied = frontDoor(() => true);
	await call(
		captivePortalProcedure,
		{ action: "start", radio: 2, incarnation: "venue-incarnation" },
		{ context: proxied },
	);
	// The arrival AP's lifetime from the socket's accepted evidence goes along.
	expect(start).toHaveBeenCalledWith(
		"10.42.0.13",
		"2",
		"venue-incarnation",
		"wlan1",
		{ ifindex: 9, incarnation: 4 },
		undefined,
	);
	await call(
		captivePortalProcedure,
		{ action: "finish" },
		{ context: proxied },
	);
	expect(finish).toHaveBeenCalledWith("10.42.0.13", "wlan1");
	await call(
		captivePortalProcedure,
		{ action: "status" },
		{ context: proxied },
	);
	expect(refresh).toHaveBeenCalledWith("10.42.0.13", "wlan1");
});
test("a front-door path that no longer holds drives nothing", async () => {
	let checks = 0;
	const stale = frontDoor(() => {
		checks++;
		return false;
	});
	for (const input of [
		{ action: "start" as const, radio: 2, incarnation: "venue-incarnation" },
		{ action: "finish" as const },
	])
		await expect(
			call(captivePortalProcedure, input, { context: stale }),
		).rejects.toThrow("not_on_box_wifi");
	expect(
		await call(
			captivePortalProcedure,
			{ action: "status" },
			{ context: stale },
		),
	).toEqual({ phase: "idle" });
	expect(checks).toBe(3);
	expect(start).not.toHaveBeenCalled();
	expect(finish).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
});
test("a dashboard away from the box drives nothing and may ask without a refusal", async () => {
	const remote = context();
	remote.setSenderId("remote-helper");
	for (const input of [
		{ action: "start" as const, radio: 2, incarnation: "venue-incarnation" },
		{ action: "finish" as const },
	])
		await expect(
			call(captivePortalProcedure, input, { context: remote }),
		).rejects.toThrow("not_on_box_wifi");
	// Its rows ask every few seconds, and every refusal is an error in the log.
	expect(
		await call(
			captivePortalProcedure,
			{ action: "status" },
			{ context: remote },
		),
	).toEqual({ phase: "idle" });
	expect(start).not.toHaveBeenCalled();
	expect(finish).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
});
