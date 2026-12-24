import { expect, test } from "bun:test";
import { observedWifiAdapterMode } from "../modules/wifi/wifi-adapter-mode.ts";
import { readHotspotProfilePins } from "../modules/wifi/wifi-hotspot-profile-operation.ts";
import { wifiRadioIdentity } from "../modules/wifi/wifi-radio-identity.ts";
import {
	autoconnectFixture,
	MAC,
	PROFILE,
} from "./helpers/wifi-autoconnect-fixture.ts";

// A USB 3 adapter in one socket of a ROCK 5B+. The kernel hands out the
// `xhci-hcd.N.auto` number at probe time, so the same socket reads differently
// after an ordinary reboot.
const FIRST_BOOT = "platform-xhci-hcd.5.auto-usb-0:1:1.0";
const NEXT_BOOT = "platform-xhci-hcd.9.auto-usb-0:1:1.0";

const f = autoconnectFixture("wlxusb0");

const profile = () => {
	const value = f.profiles.get(PROFILE);
	if (!value) throw new Error("Missing fixture profile");
	return value;
};

function plugged(path: string, ifindex: number): void {
	f.witnesses.set(f.ifname, {
		ifindex,
		phy: `/sys/devices/policy/phy${ifindex}`,
		mac: MAC,
		path,
	});
}

async function startOnFirstBoot(): Promise<void> {
	plugged(FIRST_BOOT, 3);
	f.persistMode(MAC, "hotspot");
	await f.start({ readProfilePins: readHotspotProfilePins });
	expect(f.activations).toEqual([PROFILE]);
	await f.discover();
	expect(profile()["connection.autoconnect"]).toBe("yes");
	expect(profile()["match.path"]).toBe(FIRST_BOOT);
}

async function reboot(path: string): Promise<void> {
	f.activations.length = 0;
	f.row().conn = null;
	f.row().activeConn = null;
	await wifiRadioIdentity.discover([]);
	plugged(path, 4);
	f.list([`${f.ifname}:wifi:disconnected:`]);
	await f.discover();
	await f.restore();
}

test.each([
	["the same controller number", FIRST_BOOT],
	["another controller number", NEXT_BOOT],
])(
	"a hotspot on a USB adapter comes back after a reboot with %s",
	async (_name, path) => {
		await startOnFirstBoot();

		await reboot(path);

		expect(f.activations).toEqual([PROFILE]);
		expect(observedWifiAdapterMode(f.row())).toBe("hotspot");
	},
);
