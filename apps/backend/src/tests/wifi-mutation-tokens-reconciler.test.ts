/*
  The hotspot reconciler takes a Wi-Fi mutation token only for the profile
  actions it actually performs. A discovery pass that reads and finds nothing
  to change takes none, so it cannot make Wi-Fi look busy on every pass.
*/

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import * as nm from "../modules/network/network-manager.ts";
import { rememberHotspotCredentials } from "../modules/wifi/hotspot-credentials.ts";
import * as profileOperations from "../modules/wifi/wifi-hotspot-profile-operation.ts";
import {
	resetWifiMutationTokensForTests,
	type WifiMutationSource,
	wifiMutationSnapshot,
} from "../modules/wifi/wifi-mutation-tokens.ts";
import {
	autoconnectFixture,
	MAC,
	PORT,
	PROFILE,
} from "./helpers/wifi-autoconnect-fixture.ts";

// Not the image's setup radio, which the reconciler never arms.
const f = autoconnectFixture("wl0");

beforeEach(() => resetWifiMutationTokensForTests());
afterEach(() => resetWifiMutationTokensForTests());

test("a reconcile pass that disarms an AP holds a token for that write, and a pass with nothing to do takes none", async () => {
	const profile = f.profiles.get(PROFILE);
	if (!profile) throw new Error("Missing fixture profile");
	profile["match.path"] = PORT;
	f.profiles.set("current-ap", { ...profile });
	rememberHotspotCredentials(MAC, {
		ssid: "Policy AP",
		password: "fixture-password",
		conn: "current-ap",
	});
	f.persistMode(MAC, "station");

	const write = nm.nmConnSetFields;
	const writes: [string, WifiMutationSource[]][] = [];
	spyOn(nm, "nmConnSetFields").mockImplementation((uuid, fields, permit) => {
		if (fields["connection.autoconnect"] === "no")
			writes.push([
				uuid,
				wifiMutationSnapshot().outstanding.map((token) => token.source),
			]);
		return write(uuid, fields, permit);
	});

	await f.discover();
	expect(f.profiles.get("current-ap")?.["connection.autoconnect"]).toBe("no");
	expect(writes.length).toBeGreaterThan(0);
	for (const [, open] of writes) expect(open).toContain("hotspot-reconcile");
	expect(wifiMutationSnapshot().outstanding).toEqual([]);

	// Converged: the next pass reads and changes nothing.
	const converged = wifiMutationSnapshot().generation;
	writes.length = 0;
	await f.discover();
	expect(writes).toEqual([]);
	expect(wifiMutationSnapshot().generation).toBe(converged);
	await f.restore();
});

test("a disarm whose write permit refuses counts nothing", async () => {
	const profile = f.profiles.get(PROFILE);
	if (!profile) throw new Error("Missing fixture profile");
	profile["match.path"] = PORT;
	f.profiles.set("current-ap", { ...profile });
	rememberHotspotCredentials(MAC, {
		ssid: "Policy AP",
		password: "fixture-password",
		conn: "current-ap",
	});
	f.persistMode(MAC, "station");
	// The live pins cannot be read back: the permit refuses the write.
	const pins = spyOn(
		profileOperations,
		"readHotspotProfilePins",
	).mockResolvedValue(undefined);
	try {
		await f.discover();
		expect(f.profiles.get("current-ap")?.["connection.autoconnect"]).toBe(
			"yes",
		);
		expect(wifiMutationSnapshot().generation).toBe(0);
	} finally {
		pins.mockRestore();
		await f.restore();
	}
});

test("a reconcile pass that takes a station radio's AP down holds a token for the Down", async () => {
	const profile = f.profiles.get(PROFILE);
	if (!profile) throw new Error("Missing fixture profile");
	profile["match.path"] = PORT;
	f.persistMode(MAC, "station");
	f.list([`wl0:wifi:connected:${PROFILE}`]);
	const downs: WifiMutationSource[][] = [];
	const down = spyOn(nm, "nmDisconnect").mockImplementation(async () => {
		await Promise.resolve();
		downs.push(wifiMutationSnapshot().outstanding.map((token) => token.source));
		f.list(["wl0:wifi:disconnected:"]);
		return true;
	});
	try {
		await f.discover();
		expect(downs.length).toBeGreaterThan(0);
		for (const open of downs) expect(open).toContain("hotspot-reconcile");
		expect(wifiMutationSnapshot().outstanding).toEqual([]);
	} finally {
		down.mockRestore();
		await f.restore();
	}
});
