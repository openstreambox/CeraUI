// @vitest-environment jsdom
/**
 * After pairing a cloud the device picks a relay itself and saves it as
 * `provider:id`. The relay list names the same relay by its plain id, so the
 * page has to hold the choice in the list's form or it reads as a server that
 * is not in the list.
 */
import { beforeEach, expect, it } from "vitest";

import {
	getConfig,
	getRelays,
	ingestPulledConfig,
	resetState,
} from "$lib/rpc/subscriptions.svelte";
import { ingest } from "../../tests/harness/device-loop";

const chosenByDevice = {
	relay_server: "ceralive:fra-1",
	relay_account: "ceralive:main",
};

beforeEach(resetState);

function expectListed(): void {
	const { relay_server = "", relay_account = "" } = getConfig() ?? {};
	expect(getRelays()?.servers[relay_server]?.name).toBe("Frankfurt");
	expect(getRelays()?.accounts[relay_account]?.name).toBe("Main");
}

it.each([
	["pushed", () => ingest("config", chosenByDevice)],
	["pulled", () => ingestPulledConfig(chosenByDevice)],
])("a relay the device chose is found in the relay list (%s)", (_, arrive) => {
	ingest("relays", {
		servers: {
			"fra-1": { name: "Frankfurt", addr: "fra.example", port: 5000 },
		},
		accounts: { main: { name: "Main" } },
	});

	arrive();

	expectListed();
});

it("leaves an id with a colon of its own as the device saved it", () => {
	const saved = {
		relay_server: "custom:eu:fra-1",
		relay_account: "custom:tenant:main",
	};

	ingest("config", saved);

	// The device drops the first part of what it gets back: "tenant:main" would
	// reach it as "main", an account it does not know.
	expect(getConfig()).toMatchObject(saved);
});
