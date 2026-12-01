// @vitest-environment jsdom

import type { WifiInterface } from "@ceraui/rpc/schemas";
import { fireEvent, render, within } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import HotspotSection from "./HotspotSection.svelte";

const onboard: WifiInterface = {
	ifname: "wlan0",
	incarnation: "onboard-1",
	hw: "Internal",
	conn: "station",
	saved: {},
	supports_hotspot: true,
};
const usb: WifiInterface = {
	ifname: "wlan1",
	incarnation: "usb-1",
	hw: "02:00:00:00:00:01",
	conn: "",
	saved: {},
	supports_hotspot: true,
};

async function openRadioMenu(view: ReturnType<typeof render>) {
	const trigger = view.getByTestId("open-hotspot-dialog");
	await fireEvent.keyDown(trigger, { key: "Enter" });
	return vi.waitFor(() => view.getByRole("menu"));
}

it("asks for the radio in Set up, by row id, and opens the setup for it", async () => {
	const select = vi.fn();
	const setup = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: ["0", onboard],
		radios: [
			["0", onboard],
			["1", usb],
		],
		onSelect: select,
		onSetup: setup,
	});
	// The card itself carries no radio control; Set up asks.
	expect(view.container.querySelector("select")).toBeNull();
	const menu = await openRadioMenu(view);
	const items = within(menu).getAllByRole("menuitem");
	// The current target is the checked one.
	expect(items[0]?.getAttribute("aria-current")).toBe("true");
	expect(items).toHaveLength(2);
	expect(items[1]?.textContent).toContain("wlan1");
	// The label never prints a hardware address.
	expect(menu.textContent).not.toMatch(/([0-9a-f]{2}:){5}[0-9a-f]{2}/i);
	await fireEvent.click(view.getByTestId("hotspot-radio-1"));
	expect(select).toHaveBeenCalledWith("1");
	expect(setup).toHaveBeenCalledOnce();
});

it("names a radio's AP in the menu with the card's words", async () => {
	const ap = {
		name: "ap",
		password: "password",
		channel: "auto",
		available_channels: { auto: { name: "Automatic" } },
	};
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		radios: [
			[
				"0",
				{ ...onboard, mode: "hotspot", hotspot: ap, transition: "activating" },
			],
			["1", { ...usb, mode: "hotspot", hotspot: ap }],
		],
		onSelect: vi.fn(),
		onSetup: vi.fn(),
	});
	await openRadioMenu(view);
	expect(view.getByTestId("hotspot-radio-0").textContent).toContain(
		"Steering pending",
	);
	expect(view.getByTestId("hotspot-radio-0").textContent).not.toContain(
		"Active",
	);
	expect(view.getByTestId("hotspot-radio-1").textContent).toContain("Active");
});

it("names the menu and picks with the keyboard", async () => {
	const select = vi.fn();
	const setup = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		radios: [
			["0", onboard],
			["1", usb],
		],
		onSelect: select,
		onSetup: setup,
	});
	const menu = await openRadioMenu(view);
	expect(menu.getAttribute("aria-label")).toBe("Hotspot radio");
	await fireEvent.keyDown(view.getByTestId("hotspot-radio-1"), {
		key: "Enter",
	});
	expect(select).toHaveBeenCalledWith("1");
	expect(setup).toHaveBeenCalledOnce();
});

it("lists a radio without an incarnation but does not let it be picked", async () => {
	const select = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		radios: [
			["0", onboard],
			["1", { ...usb, incarnation: undefined }],
		],
		onSelect: select,
		onSetup: vi.fn(),
	});
	await openRadioMenu(view);
	const item = view.getByTestId("hotspot-radio-1");
	expect(item.getAttribute("aria-disabled")).toBe("true");
	await fireEvent.click(item);
	expect(select).not.toHaveBeenCalled();
});

it("opens the setup directly for a single radio", async () => {
	const setup = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: ["0", onboard],
		radios: [["0", onboard]],
		onSelect: vi.fn(),
		onSetup: setup,
	});
	await fireEvent.click(view.getByTestId("open-hotspot-dialog"));
	expect(setup).toHaveBeenCalledOnce();
	expect(view.queryByRole("menu")).toBeNull();
});

it("names an expired pick and asks again, even with one radio left", async () => {
	const select = vi.fn();
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		radios: [["0", onboard]],
		selectionLost: true,
		onSelect: select,
		onSetup: vi.fn(),
	});
	expect(view.getByTestId("hotspot-radio-lost")).toBeTruthy();
	await openRadioMenu(view);
	await fireEvent.click(view.getByTestId("hotspot-radio-0"));
	expect(select).toHaveBeenCalledWith("0");
});

it("keeps Set up disabled while no radio can be targeted", () => {
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: undefined,
		radios: [["0", { ...onboard, incarnation: undefined }]],
		onSelect: vi.fn(),
		onSetup: vi.fn(),
	});
	expect(
		(view.getByTestId("open-hotspot-dialog") as HTMLButtonElement).disabled,
	).toBe(true);
});

it("states the off hotspot as a status row and explains it behind a ?", () => {
	const view = render(HotspotSection, {
		hotspotInterfaces: [],
		hotspotTarget: ["0", onboard],
		radios: [["0", onboard]],
		onSetup: vi.fn(),
	});
	const off = view.getByTestId("hotspot-off");
	expect(off.textContent).toContain("Hotspot is off");
	expect(off.textContent).not.toContain("Share this device");
	expect(
		view.getByTestId("hotspot-off-info").getAttribute("aria-label"),
	).toBeTruthy();
});

it("shows steering pending instead of active until activation finishes", () => {
	const view = render(HotspotSection, {
		hotspotInterfaces: [
			[
				"93",
				{
					ifname: "wlan93",
					hw: "Test",
					conn: "ap",
					saved: {},
					mode: "hotspot",
					transition: "activating",
					hotspot: { name: "Test AP", available_channels: {} },
				},
			],
		],
		hotspotTarget: undefined,
		radios: [],
		onSelect: vi.fn(),
		onSetup: vi.fn(),
	});
	expect(view.getByText(/Steering pending/)).toBeTruthy();
	expect(view.queryByText(/^Active/)).toBeNull();
});
