/*
	CeraUI - Extra hotspot names mock provider

	No mock image answers extra Wi-Fi names unless asked: set
	MOCK_HOTSPOT_EXTRA_NAMES=wpa2 (WPA2 hotspots only) or =sae (WPA2 and WPA3)
	to show the form's extra names part in development. Read on every call, so a
	test can flip it.
*/

export function mockHotspotExtraNamesCapabilities(): {
	supported: boolean;
	wpa3: boolean;
} {
	const value = process.env.MOCK_HOTSPOT_EXTRA_NAMES;
	return {
		supported: value === "wpa2" || value === "sae",
		wpa3: value === "sae",
	};
}
