import type { LendingModem, MoblinkLending } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import { lendingHeadline, lendingHints, SILENT_AFTER_S } from "./modem-lending";

const modem = (
	state: LendingModem["state"],
	rest: Partial<LendingModem> = {},
): LendingModem => ({
	name: "3-1.1",
	port: "3-1.1",
	interface: "usb0",
	label: null,
	absent: state === "absent",
	...(state ? { state } : {}),
	...rest,
});

const report = (rest: Partial<MoblinkLending>): MoblinkLending => ({
	installed: true,
	settings: {
		enabled: true,
		password_set: true,
		streams: "auto",
		modems: "all",
	},
	state: "lending",
	modems: [],
	streams: [],
	...rest,
});

describe("lendingHeadline", () => {
	it.each([
		["carrying", "lending"],
		["standby", "ready"],
		["no-reply", "no-reply"],
		["connected", "connected"],
		["wrong-password", "wrong-password"],
		["connecting", "waiting"],
		["unknown", "unknown"],
		["absent", "no-modem"],
		["no-address", "no-modem"],
		["no-route", "no-modem"],
	] as const)("a modem that is %s reads as %s", (state, headline) => {
		expect(lendingHeadline(report({ modems: [modem(state)] }))).toBe(headline);
	});

	it("never calls a login alone lending", () => {
		const modems = [modem("connected"), modem("connected", { name: "3-1.2" })];
		expect(lendingHeadline(report({ state: "lending", modems }))).toBe(
			"connected",
		);
	});

	it("goes by the best modem", () => {
		const modems = [
			modem("absent"),
			modem("no-reply", { name: "3-1.2" }),
			modem("carrying", { name: "3-1.3" }),
		];
		expect(lendingHeadline(report({ modems }))).toBe("lending");
	});

	it.each(["off", "error", "paused", "not-reporting"] as const)(
		"keeps the service's own %s",
		(state) => {
			expect(
				lendingHeadline(report({ state, modems: [modem("carrying")] })),
			).toBe(state);
		},
	);

	it("tells a missing modem from a missing stream", () => {
		const waiting = (...modems: LendingModem[]) =>
			lendingHeadline(report({ state: "waiting", modems }));
		expect(waiting()).toBe("no-modem");
		expect(waiting(modem("connecting"))).toBe("waiting");
		// Plugged in, but not lent: a phone that "all" leaves out.
		expect(waiting(modem(undefined, { uncertain: true }))).toBe("no-modem");
	});
});

describe("lendingHints", () => {
	const kinds = (rest: Partial<MoblinkLending>) =>
		lendingHints(report(rest)).map((hint) => hint.kind);
	const stream = { address: "192.168.1.20:7777", no_local_route: false };

	it("names a likely cause only after a minute without data", () => {
		const silent = (silent_seconds: number) =>
			kinds({
				modems: [modem("connected", { silent_seconds })],
				streams: [{ ...stream, state: "connected" }],
			});
		expect(silent(SILENT_AFTER_S - 1)).toEqual([]);
		expect(silent(SILENT_AFTER_S)).toEqual(["silent"]);
	});

	it("points at the network when nothing comes back", () => {
		expect(
			kinds({
				modems: [modem("no-reply")],
				streams: [{ ...stream, state: "no-reply" }],
			}),
		).toEqual(["no-reply"]);
	});

	it("names the stream that refused the password, didn't answer or can't be reached", () => {
		expect(
			lendingHints(
				report({
					modems: [modem("connecting")],
					streams: [
						{ ...stream, state: "wrong-password" },
						{ address: "192.168.1.21:7777", no_local_route: false },
						{
							address: "10.0.0.5:7777",
							no_local_route: true,
							state: "connecting",
						},
					],
				}),
			),
		).toEqual([
			{ kind: "wrong-password", address: "192.168.1.20:7777" },
			{ kind: "no-answer", address: "192.168.1.21:7777" },
			{ kind: "no-local-route", address: "10.0.0.5:7777" },
		]);
	});

	it("doesn't blame a stream while there is no modem to lend", () => {
		expect(
			kinds({
				state: "waiting",
				modems: [modem("absent")],
				streams: [stream],
			}),
		).toEqual([]);
	});

	it.each(["off", "error", "paused", "lending"] as const)(
		"says that a change isn't in effect yet while %s",
		(state) => {
			expect(
				kinds({
					state,
					not_applied: true,
					modems: [modem("carrying")],
					streams: [{ ...stream, state: "carrying" }],
				}),
			).toEqual(["not-applied"]);
		},
	);

	it("explains what automatic can find", () => {
		expect(kinds({ state: "waiting", modems: [modem("connecting")] })).toEqual([
			"none-found",
		]);
	});

	it.each(["off", "error", "paused", "not-reporting"] as const)(
		"says nothing about modems while %s",
		(state) => {
			expect(kinds({ state, modems: [modem("no-reply")] })).toEqual([]);
		},
	);
});
