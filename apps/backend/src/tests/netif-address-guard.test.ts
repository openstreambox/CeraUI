/*
 * The stale-address guard on `network.configure` compares the address the
 * dialog saw with the one the device holds now. An interface with no IPv4 has
 * no address on either side, and the RPC layer echoes that as an empty string,
 * so the guard must read "none" and "" as the same observation. Before this,
 * every bond toggle on an address-less link (a USB adapter waiting for DHCP, a
 * cellular data function with only an IPv6 link-local) was refused with
 * "address changed while the dialog was open", although nothing had changed.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type WebSocket from "ws";

import {
	resetClatTranslationStateForTest,
	setClatTranslationsForTest,
} from "../modules/network/clat-translation.ts";
import {
	getNetworkInterfaces,
	handleNetif,
	type NetworkInterface,
	resetBondOptOut,
} from "../modules/network/network-interfaces.ts";

const NAMES = ["enx0a0b0c0d0e0f", "eth9", "wwan9", "clat9"] as const;
const sent: string[] = [];
const conn = {
	send: (message: string) => sent.push(message),
} as unknown as WebSocket;

function seed(name: string, changes: Partial<NetworkInterface> = {}): void {
	getNetworkInterfaces()[name] = {
		enabled: true,
		error: 0,
		tp: 0,
		txb: 0,
		rxb: 0,
		...changes,
	};
}

beforeEach(() => {
	sent.length = 0;
	// A second, addressed uplink keeps the last-link vetoes out of the way.
	seed("eth9", { ip: "192.0.2.9", netmask: "255.255.255.0" });
});

afterEach(() => {
	for (const name of NAMES) delete getNetworkInterfaces()[name];
	resetBondOptOut();
	resetClatTranslationStateForTest();
});

test("an address-less interface is not refused as stale when the echo carries no address", () => {
	seed("enx0a0b0c0d0e0f", { enabled: false });
	// Exactly what `configureNetworkInterfaceProcedure` passes for a dialog
	// that saw no IPv4: `observedIp ?? ""`.
	const outcome = handleNetif(conn, {
		name: "enx0a0b0c0d0e0f",
		ip: "",
		enabled: true,
	});
	expect(outcome).not.toEqual({ ok: false, reason: "stale_address" });
	expect(outcome.ok).toBe(true);
});

test("an address that really changed under the dialog is still refused", () => {
	seed("enx0a0b0c0d0e0f", { ip: "192.0.2.50", netmask: "255.255.255.0" });
	expect(
		handleNetif(conn, {
			name: "enx0a0b0c0d0e0f",
			ip: "192.0.2.51",
			enabled: false,
		}),
	).toEqual({ ok: false, reason: "stale_address" });
});

test("an interface that gained an address after the dialog opened is refused", () => {
	seed("enx0a0b0c0d0e0f", { ip: "192.0.2.50", netmask: "255.255.255.0" });
	expect(
		handleNetif(conn, { name: "enx0a0b0c0d0e0f", ip: "", enabled: false }),
	).toEqual({ ok: false, reason: "stale_address" });
});

test("an IPv6-only modem echoes its translated IPv4, which is what the dialog was shown", () => {
	// The wire projection puts the translator's IPv4 on the modem's own row
	// (`netIfBuildMsg`), so that is the address its dialog echoes back.
	seed("wwan9", { ipv6: "2001:db8::9", usb: true });
	seed("clat9", { ip: "192.0.0.2" });
	setClatTranslationsForTest(
		new Map([["clat9", { parent: "wwan9", tun: "clat9", ipv4: "192.0.0.2" }]]),
	);
	const outcome = handleNetif(conn, {
		name: "wwan9",
		ip: "192.0.0.2",
		enabled: false,
	});
	expect(outcome).not.toEqual({ ok: false, reason: "stale_address" });
});
