/**
 * Each registration of a modem at an index is told apart on the wire.
 *
 * The settings dialog holds a modem by its index. When that modem goes and
 * another one is registered at the same index, the index and, on the same USB
 * port, even the `stable_key` stay the same. The row's `registration_id` is
 * what changes, so a dialog opened for the earlier modem can tell, and a save
 * it sends can be refused.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { buildModemsWireMessage } from "../modules/modems/modem-status.ts";
import {
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";

function row(apn: string): Modem {
	return {
		ifname: "wwan0",
		name: "RM520N-GL - 12345",
		sim_network: "21407",
		model: "RM520N-GL",
		network_type: {
			supported: { "4g": "4g" },
			active: "4g",
		},
		config: {
			conn: "nm-uuid-1",
			autoconfig: false,
			apn,
			username: "",
			password: "",
			roaming: false,
			network: "",
		},
		status: {
			connection: "connected",
			network: "Test Carrier",
			network_type: "4G",
			signal: 60,
			roaming: false,
		},
	} as unknown as Modem;
}

function registrationId(fullState?: Record<number, true>): unknown {
	const wire = buildModemsWireMessage(fullState) as Record<
		string,
		{ registration_id?: unknown }
	>;
	return wire["3"]?.registration_id;
}

describe("a modem row's registration id", () => {
	afterEach(() => {
		for (const id of getModemIds()) removeModem(id);
	});

	test("Given a registered modem, When its row is built, Then it carries a registration id", () => {
		setModem(3, row("internet"));

		expect(registrationId()).toEqual(expect.any(String));
	});

	test("Given a registered modem, When its row is updated, Then the registration id stays", () => {
		setModem(3, row("internet"));
		const before = registrationId();

		setModem(3, row("other.apn"));

		expect(registrationId()).toBe(before);
	});

	test("Given a modem that left, When another registers at its index, Then the registration id changes", () => {
		setModem(3, row("internet"));
		const before = registrationId();

		removeModem(3);
		setModem(3, row("internet"));

		expect(registrationId()).toEqual(expect.any(String));
		expect(registrationId()).not.toBe(before);
	});

	test("Given a status-only frame, When the row is built, Then it leaves the registration id out", () => {
		setModem(3, row("internet"));

		expect(registrationId({})).toBeUndefined();
	});
});
