/*
  The Available Networks list labels each row with its band, read from the
  row's `freq` (MHz). The scan asked nmcli for CHAN and stored the channel
  number as `freq`, so every row read "1 MHz", "6 MHz" or "52 MHz". Channel
  numbers repeat across 2.4, 5 and 6 GHz, so the band can only come from the
  frequency NetworkManager reports.
*/
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as nm from "../modules/network/network-manager.ts";
import {
	addWifiInterface,
	getWifiInterfacesByMacAddress,
	parseWifiScanRow,
	wifiUpdateScanResult,
} from "../modules/wifi/wifi-connections.ts";
import {
	isolateWifiRegistry,
	restoreWifiRegistry,
} from "./helpers/wifi-registry.ts";

let registry: ReturnType<typeof isolateWifiRegistry>;
const spies: { mockRestore(): void }[] = [];
beforeEach(() => {
	registry = isolateWifiRegistry();
	addWifiInterface("02:00:00:00:00:01", {
		id: 1,
		ifname: "wlan0",
		conn: null,
		hw: "Radio",
		available: new Map(),
		saved: {},
		savedAll: {},
	});
});
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
	restoreWifiRegistry(registry);
});

const row = (ssid: string, freq: string) =>
	` :AA\\:BB\\:CC\\:DD\\:EE\\:FF:${ssid}:Infra:${freq}:54 Mbit/s:70:____:WPA2:wlan0`;

test("the scan asks nmcli for the frequency, not the channel", async () => {
	const scan = spyOn(nm, "nmScanResults").mockResolvedValue([""]);
	spies.push(scan);
	await wifiUpdateScanResult();
	const fields = String(scan.mock.calls[0]?.[0]).split(",");
	expect(fields).toContain("FREQ");
	expect(fields).not.toContain("CHAN");
});

test("the parser reads nmcli's frequency column in MHz", () => {
	expect(parseWifiScanRow(row("Venue", "2437 MHz"))?.freq).toBe(2437);
	expect(parseWifiScanRow(row("Venue", "5260 MHz"))?.freq).toBe(5260);
});

test("a scanned row carries its frequency to the UI", async () => {
	spies.push(
		spyOn(nm, "nmScanResults").mockResolvedValue([
			row("Two", "2412 MHz"),
			row("Five", "5260 MHz"),
		]),
	);
	await wifiUpdateScanResult();
	const radio = Object.values(getWifiInterfacesByMacAddress())[0];
	expect(radio?.available.get("Two")?.freq).toBe(2412);
	expect(radio?.available.get("Five")?.freq).toBe(5260);
});
