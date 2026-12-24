import { type ModemList, wifiStatusSchema } from "@ceraui/rpc/schemas";
import { render } from "@testing-library/svelte";
import { expect, it } from "vitest";
import RemoteNetworkStatus from "./RemoteNetworkStatus.svelte";

it("shows neutral labels and connection state without local management controls", () => {
	const wifi = wifiStatusSchema.parse({
		"Wi-Fi 1": {
			ifname: "Wi-Fi 1",
			hw: "Wi-Fi 1",
			conn: "Profile 1",
			saved: {},
		},
	});
	const { container, getByText } = render(RemoteNetworkStatus, {
		props: { wifi, modems: undefined, netif: undefined },
	});
	expect(getByText("Wi-Fi 1")).toBeTruthy();
	expect(getByText("Connected")).toBeTruthy();
	expect(container.querySelectorAll("button,input")).toHaveLength(0);
});

it("says no data for a connected modem whose bearer carries nothing", () => {
	const modem = {
		ifname: "wwan0",
		name: "Modem 1",
		network_type: { supported: ["4G"], active: "4G" },
		status: {
			connection: "connected",
			signal: 65,
			roaming: false,
			network_type: "4G",
		},
	};
	const row = (modems: ModemList) =>
		render(RemoteNetworkStatus, {
			props: { wifi: undefined, modems, netif: undefined },
		}).container.textContent;

	expect(row({ "0": modem } as unknown as ModemList)).toContain("Connected");
	for (const availability_reason of ["modem_no_data", "modem_carrier_page"]) {
		const lost = row({
			"0": { ...modem, availability_reason },
		} as unknown as ModemList);
		expect(lost).toContain("No data");
		expect(lost).not.toContain("Connected");
	}
});
