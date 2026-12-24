import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkCamlinkUsb2 } from "../modules/streaming/camlink.ts";
import * as notifications from "../modules/ui/notifications.ts";

const devices = mkdtempSync(join(tmpdir(), "camlink-usb2-"));
afterEach(() => rmSync(devices, { recursive: true, force: true }));

test("a Cam Link on a USB 2 port names the page's own text", async () => {
	const device = join(devices, "5-1");
	mkdirSync(device);
	writeFileSync(join(device, "idVendor"), "0fd9\n");
	writeFileSync(join(device, "idProduct"), "0067\n");
	writeFileSync(join(device, "version"), " 2.10\n");
	const broadcast = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation(() => undefined);

	try {
		await checkCamlinkUsb2(devices);

		expect(broadcast.mock.calls[0]?.[0]).toBe("camlink_usb2");
		expect(broadcast.mock.calls[0]?.[7]).toBe("notifications.camlinkUsb2");
	} finally {
		broadcast.mockRestore();
	}
});
