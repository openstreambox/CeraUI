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
	// Sample the open tokens at the moment the write is really dispatched.
	spyOn(nm, "nmConnSetFields").mockImplementation(
		(uuid, fields, permit, onDispatch) =>
			write(uuid, fields, permit, () => {
				onDispatch?.();
				if (fields["connection.autoconnect"] === "no")
					writes.push([
						uuid,
						wifiMutationSnapshot().outstanding.map((token) => token.source),
					]);
			}),
	);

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

// The writer checks the permit once before it starts and again right before
// nmcli runs; a refusal at either check leaves nothing counted.
test.each([
	["first", 0],
	["second", 1],
] as const)(
	"a disarm whose write permit refuses at the %s pin read counts nothing",
	async (_read, allowed) => {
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
		// After `allowed` good reads the live pins cannot be read back.
		const read = profileOperations.readHotspotProfilePins;
		let reads = 0;
		const pins = spyOn(
			profileOperations,
			"readHotspotProfilePins",
		).mockImplementation((uuid) =>
			reads++ < allowed ? read(uuid) : Promise.resolve(undefined),
		);
		try {
			await f.discover();
			expect(reads).toBeGreaterThan(allowed);
			expect(f.profiles.get("current-ap")?.["connection.autoconnect"]).toBe(
				"yes",
			);
			expect(wifiMutationSnapshot().generation).toBe(0);
		} finally {
			pins.mockRestore();
			await f.restore();
		}
	},
);

test("a reconcile pass that takes a station radio's AP down holds a token for the Down", async () => {
	const profile = f.profiles.get(PROFILE);
	if (!profile) throw new Error("Missing fixture profile");
	profile["match.path"] = PORT;
	f.persistMode(MAC, "station");
	f.list([`wl0:wifi:connected:${PROFILE}`]);
	const downs: WifiMutationSource[][] = [];
	const down = spyOn(nm, "nmDisconnect").mockImplementation(
		async (_uuid, _path, _runId, _ifname, _current, options) => {
			options?.onDispatch?.();
			await Promise.resolve();
			downs.push(
				wifiMutationSnapshot().outstanding.map((token) => token.source),
			);
			f.list(["wl0:wifi:disconnected:"]);
			return true;
		},
	);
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

test("a Down that has no activation receipt is never sent and counts nothing", async () => {
	const profile = f.profiles.get(PROFILE);
	if (!profile) throw new Error("Missing fixture profile");
	profile["match.path"] = PORT;
	f.persistMode(MAC, "station");
	f.list([`wl0:wifi:connected:${PROFILE}`]);
	// The inventory lists the AP, but the device cannot attest the activation.
	const activation = spyOn(nm, "readNmDeviceActivation").mockResolvedValue(
		undefined,
	);
	const down = spyOn(nm, "nmDisconnect");
	try {
		await f.discover();
		expect(activation).toHaveBeenCalled();
		expect(down).not.toHaveBeenCalled();
		expect(wifiMutationSnapshot().generation).toBe(0);
	} finally {
		activation.mockRestore();
		down.mockRestore();
		await f.restore();
	}
});
