// @vitest-environment jsdom
/**
 * The hotspot radio pick is an expiring `[id, incarnation]` target, made in Set
 * up's radio menu: it clears on a backend restart or replug, several radios need
 * an explicit pick, and an open hotspot dialog keeps the radio it was opened for.
 */
import type { WifiInterface } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import { reactiveWifi } from "../tests/fixtures/reactive-wifi.svelte";

vi.mock("$lib/rpc/subscriptions.svelte", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/subscriptions.svelte")>()),
	getWifi: () => reactiveWifi.value,
	getIsConnected: () => true,
}));
vi.mock("./dialogs/HotspotDialog.svelte", async () => ({
	default: (await import("../tests/fixtures/HotspotDialogTargetStub.svelte"))
		.default,
}));
for (const section of [
	"./network/BluetoothSection.svelte",
	"./network/BondedLinksSection.svelte",
	"./network/CellularSection.svelte",
	"./network/CollisionBands.svelte",
	"./network/EthernetSection.svelte",
	"./network/SharingSection.svelte",
	"./network/UnclaimedAdaptersBand.svelte",
	"./network/WifiSection.svelte",
]) {
	vi.doMock(section, async () => ({
		default: (await import("../tests/fixtures/Noop.svelte")).default,
	}));
}

const radio = (ifname: string, incarnation: string): WifiInterface => ({
	ifname,
	incarnation,
	hw: "Adapter",
	conn: "",
	saved: {},
	supports_hotspot: true,
});

async function mount() {
	const { default: NetworkView } = await import("./NetworkView.svelte");
	render(NetworkView);
	await tick();
}

function setup(): HTMLButtonElement {
	return screen.getByTestId("open-hotspot-dialog") as HTMLButtonElement;
}

async function openMenu(): Promise<HTMLElement> {
	await fireEvent.keyDown(setup(), { key: "Enter" });
	return vi.waitFor(() => screen.getByRole("menu"));
}

/** The radio Set up's menu shows as the current target, then closes it. */
async function checkedRadio(): Promise<string | undefined> {
	const menu = await openMenu();
	const checked = within(menu)
		.queryAllByRole("menuitemradio")
		.find((item) => item.getAttribute("aria-checked") === "true");
	await fireEvent.keyDown(menu, { key: "Escape" });
	await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
	return checked?.dataset.testid?.replace("hotspot-radio-", "");
}

async function pick(id: string) {
	await openMenu();
	await fireEvent.click(screen.getByTestId(`hotspot-radio-${id}`));
}

function dialog(): HTMLElement {
	return screen.getByTestId("hotspot-dialog-stub");
}

afterEach(() => {
	reactiveWifi.reset();
});

it("asks for the radio with several radios and clears the pick on restart", async () => {
	reactiveWifi.value = {
		"0": radio("wlan0", "a-1"),
		"1": radio("wlan1", "b-1"),
	};
	await mount();
	expect(await checkedRadio()).toBeUndefined();

	await pick("1");
	await vi.waitFor(() => expect(dialog().dataset.device).toBe("1"));
	expect(await checkedRadio()).toBe("1");

	// Backend restart: same ids, new incarnations. The pick expires, nothing
	// else is chosen in its place.
	reactiveWifi.value = {
		"0": radio("wlan0", "a-2"),
		"1": radio("wlan1", "b-2"),
	};
	flushSync();
	await tick();
	expect(screen.getByTestId("hotspot-radio-lost")).toBeTruthy();
	expect(await checkedRadio()).toBeUndefined();
});

it("does not move to the remaining radio when the picked one is unplugged", async () => {
	reactiveWifi.value = {
		"0": radio("wlan0", "a-1"),
		"1": radio("wlan1", "b-1"),
	};
	await mount();
	await pick("1");

	reactiveWifi.value = { "0": radio("wlan0", "a-1") };
	flushSync();
	await tick();
	expect(screen.getByTestId("hotspot-radio-lost")).toBeTruthy();
	// One radio left, but the expired pick is asked for again, not assumed.
	expect(await checkedRadio()).toBeUndefined();

	await pick("0");
	await vi.waitFor(() => expect(dialog().dataset.device).toBe("0"));
	expect(screen.queryByTestId("hotspot-radio-lost")).toBeNull();
});

it("keeps an open dialog on the radio it was opened for", async () => {
	reactiveWifi.value = {
		"0": radio("wlan0", "a-1"),
		"1": radio("wlan1", "b-1"),
	};
	await mount();
	await pick("1");
	await vi.waitFor(() => expect(dialog().dataset.device).toBe("1"));

	// The pick expires under the open dialog; it is not retargeted to radio 0.
	reactiveWifi.value = {
		"0": radio("wlan0", "a-1"),
		"1": radio("wlan1", "b-2"),
	};
	flushSync();
	await tick();
	expect(dialog().dataset.device).toBe("1");
	// It is never handed the replacement row; the dialog then closes itself.
	expect(dialog().dataset.incarnation).toBe("");
});

it("expires the only radio's pick when its incarnation changes under the same id", async () => {
	reactiveWifi.value = { "0": radio("wlan0", "old") };
	await mount();
	// A single radio needs no menu; opening Setup confirms it as the target.
	await fireEvent.click(setup());
	expect(screen.queryByRole("menu")).toBeNull();
	await vi.waitFor(() => dialog());

	reactiveWifi.value = { "0": radio("wlan0", "new") };
	flushSync();
	await tick();
	expect(screen.getByTestId("hotspot-radio-lost")).toBeTruthy();
	expect(dialog().dataset.incarnation).toBe("");

	await pick("0");
	await vi.waitFor(() => expect(dialog().dataset.incarnation).toBe("new"));
});

it("does not offer a radio without an incarnation as the target", async () => {
	reactiveWifi.value = {
		"0": { ...radio("wlan0", "x"), incarnation: undefined },
	};
	await mount();
	expect(setup().disabled).toBe(true);
});
