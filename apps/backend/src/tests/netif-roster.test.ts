import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as mockNetwork from "../mocks/providers/network.ts";
import {
	getNetworkInterfaces,
	handleNetifMonitorEvent,
	resetNetifSnapshotForTest,
	updateNetif,
} from "../modules/network/network-interfaces.ts";
import { resetUsbNetMarkers } from "../modules/network/router-cellular-scan.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	firstSightIfconfig,
	firstSightScan,
} from "./helpers/bond-first-sight-fixture.ts";

const counter = "roam-counter";
const uplink = "roam-counter2";

beforeEach(() => {
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
});

afterEach(() => {
	resetNetifSnapshotForTest();
	resetUsbNetMarkers();
	setNetifState({});
	mock.restore();
});

test("NetworkManager events omit the roaming counter from the netif roster", () => {
	for (const device of [counter, uplink]) {
		handleNetifMonitorEvent({
			type: "device-state",
			device,
			state: "connected",
		});
	}

	const roster = getNetworkInterfaces();
	expect(roster[counter]).toBeUndefined();
	expect(roster[uplink]?.enabled).toBe(true);
});

test("OS polls omit the roaming counter from the netif roster", async () => {
	spyOn(mockNetwork, "shouldMockNetwork").mockReturnValue(false);
	const output = [
		firstSightIfconfig(counter, "192.0.2.1"),
		firstSightIfconfig(uplink, "192.0.2.2"),
	].join("\n\n");
	firstSightScan(output, {
		blocked: [],
		buses: { [counter]: "platform", [uplink]: "platform" },
		indexed: true,
	});

	await updateNetif();

	const roster = getNetworkInterfaces();
	expect(roster[counter]).toBeUndefined();
	expect(roster[uplink]?.ip).toBe("192.0.2.2");
});
