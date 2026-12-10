// @vitest-environment jsdom

import { m } from "@ceraui/i18n/svelte";
import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import HotspotSection from "./HotspotSection.svelte";

it("offers the form for a device set up for another hotspot", async () => {
	const open = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		onSetup: vi.fn(),
		onOtherDevice: open,
	});
	const row = view.getByTestId("open-other-hotspot-device");
	expect(row.textContent).toContain(m["network.otherHotspot.row"]());
	await fireEvent.click(row);
	expect(open).toHaveBeenCalledOnce();
});

it("has no such row when nothing opens the form", () => {
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		onSetup: vi.fn(),
	});
	expect(view.queryByTestId("open-other-hotspot-device")).toBeNull();
});
