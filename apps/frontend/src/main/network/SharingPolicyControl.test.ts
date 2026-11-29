// @vitest-environment jsdom
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeEach, expect, it, vi } from "vitest";

import SharingPolicyControl from "./SharingPolicyControl.svelte";

const shared = {
	mode: "automatic",
	priorities: { wired: 0, cellular: 0, wifi: 0 },
	administrativelyDown: [] as string[],
};
const { get, set } = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("$lib/rpc/client", () => ({
	rpc: { network: { getSharingPolicy: get, setSharingPolicy: set } },
}));

beforeEach(() => {
	get.mockReset();
	set.mockReset();
	set.mockImplementation(async (value) => value);
});

async function mount(policy: object, interfaces = ["eth0", "wwan0"]) {
	get.mockResolvedValue(structuredClone(policy));
	const view = render(SharingPolicyControl, { interfaces });
	await waitFor(() =>
		expect(view.container.querySelector("form")).not.toBeNull(),
	);
	return view;
}

const summary = (view: Awaited<ReturnType<typeof mount>>) =>
	view.getByTestId("sharing-policy-summary").textContent?.trim();

const order = (view: Awaited<ReturnType<typeof mount>>) =>
	[
		...view.container.querySelectorAll(
			"[data-testid=sharing-policy-order] li[data-kind]",
		),
	].map((li) => li.getAttribute("data-kind"));

it("shows one closed line and no number inputs", async () => {
	const view = await mount(shared);
	expect(summary(view)).toBe("Automatic · all working links");
	const policy = view.getByTestId("sharing-policy");
	expect(policy.tagName).toBe("DETAILS");
	expect(policy.hasAttribute("open")).toBe(false);
	expect(view.container.querySelectorAll('input[type="number"]')).toHaveLength(
		0,
	);
	expect(view.container.querySelectorAll("select")).toHaveLength(0);
});

it("submits a forced mode and a link switched off for clients", async () => {
	const view = await mount(shared);
	const apply = view.getByRole("button", { name: "Apply" });
	expect((apply as HTMLButtonElement).disabled).toBe(true);

	await fireEvent.click(view.getByLabelText("Cellular only"));
	await fireEvent.click(view.getByLabelText("eth0"));
	expect((apply as HTMLButtonElement).disabled).toBe(false);
	// The closed line speaks for what is applied, not for the unsaved edit.
	expect(summary(view)).toBe("Automatic · all working links");

	await fireEvent.click(apply);
	await waitFor(() =>
		expect(set).toHaveBeenCalledWith({
			...shared,
			mode: "cellular-only",
			administrativelyDown: ["eth0"],
		}),
	);
	await waitFor(() => expect(summary(view)).toBe("Cellular only · eth0 off"));
	expect(view.getByRole("status").textContent).toContain("Applied");
});

it("reorders with the arrow buttons and writes the order as numbers", async () => {
	const view = await mount({
		...shared,
		priorities: { wired: 0, wifi: 10, cellular: 20 },
	});
	expect(order(view)).toEqual(["wired", "wifi", "cellular"]);
	expect(summary(view)).toBe("Automatic · Ethernet first");
	expect(
		(
			view.getByRole("button", {
				name: "Move Ethernet up",
			}) as HTMLButtonElement
		).disabled,
	).toBe(true);

	await fireEvent.click(view.getByRole("button", { name: "Move Cellular up" }));
	await fireEvent.click(view.getByRole("button", { name: "Move Cellular up" }));
	expect(order(view)).toEqual(["cellular", "wired", "wifi"]);
	expect(view.container.querySelector("[aria-live=polite]")?.textContent).toBe(
		"Cellular is now in Used first.",
	);

	await fireEvent.click(view.getByRole("button", { name: "Apply" }));
	await waitFor(() =>
		expect(set).toHaveBeenCalledWith({
			...shared,
			priorities: { cellular: 0, wired: 10, wifi: 20 },
		}),
	);
	await waitFor(() => expect(summary(view)).toBe("Automatic · Cellular first"));
});

it("moves a row with the arrow keys on its drag handle", async () => {
	const view = await mount({
		...shared,
		priorities: { wired: 0, wifi: 10, cellular: 20 },
	});
	// A row that changes group is drawn anew; focus follows it to the new handle.
	const handle = () => view.getByRole("button", { name: "Reorder Wi-Fi" });
	const press = async (key: string) => {
		await fireEvent.keyDown(handle(), { key });
		await waitFor(() => expect(document.activeElement).toBe(handle()));
	};
	await press("ArrowDown");
	expect(order(view)).toEqual(["wired", "cellular", "wifi"]);
	await press("ArrowUp");
	await press("ArrowUp");
	expect(order(view)).toEqual(["wifi", "wired", "cellular"]);
});

it("shows groups, splits one into first and backup, and joins them again", async () => {
	const view = await mount(shared);
	const groupNames = () =>
		[
			...view.container.querySelectorAll(
				"[data-testid^=sharing-policy-tier-] h4",
			),
		].map((h) => h.textContent?.trim());
	expect(groupNames()).toEqual(["Used together"]);
	expect(
		view.getByText("New connections are spread across these."),
	).toBeTruthy();

	await fireEvent.click(
		view.getByRole("button", { name: "Split before Cellular" }),
	);
	expect(groupNames()).toEqual(["Used first", "Backup"]);
	expect(view.getByTestId("sharing-policy-tier-1").textContent).toContain(
		"Cellular",
	);

	await fireEvent.click(view.getByRole("button", { name: "Apply" }));
	await waitFor(() =>
		expect(set).toHaveBeenCalledWith({
			...shared,
			priorities: { wired: 0, wifi: 0, cellular: 10 },
		}),
	);
	await waitFor(() =>
		expect(summary(view)).toBe("Automatic · Ethernet and Wi-Fi first"),
	);

	await fireEvent.click(
		view.getByRole("button", {
			name: "Use together: merge Backup into Used first",
		}),
	);
	expect(groupNames()).toEqual(["Used together"]);
});

it("moves a link into the group above with the arrow button", async () => {
	const view = await mount({
		...shared,
		priorities: { wired: 0, wifi: 0, cellular: 10 },
	});
	await fireEvent.click(view.getByRole("button", { name: "Move Cellular up" }));
	expect(view.getByTestId("sharing-policy-tier-0").textContent).toContain(
		"Cellular",
	);
	expect(view.getByTestId("sharing-policy-tier-1").textContent).toContain(
		"Wi-Fi",
	);
	expect(view.container.querySelector("[aria-live=polite]")?.textContent).toBe(
		"Cellular is now in Used first.",
	);
});

it("discards an edit back to the applied policy", async () => {
	const view = await mount(shared);
	await fireEvent.click(view.getByLabelText("Ethernet only"));
	await fireEvent.click(view.getByRole("button", { name: "Discard" }));
	expect(view.queryByRole("button", { name: "Discard" })).toBeNull();
	expect((view.getByLabelText("Automatic") as HTMLInputElement).checked).toBe(
		true,
	);
	expect(set).not.toHaveBeenCalled();
});

it("disables the order outside Automatic", async () => {
	const view = await mount({ ...shared, mode: "wired-only" });
	expect(view.getByText("The order applies only in Automatic.")).toBeTruthy();
	const fieldset = view.getByTestId("sharing-policy-order").closest("fieldset");
	expect(fieldset?.disabled).toBe(true);
});

it("keeps a switched-off link listed after it is gone, so it can be switched back on", async () => {
	const view = await mount({ ...shared, administrativelyDown: ["wwan9"] }, [
		"eth0",
	]);
	expect(summary(view)).toBe("Automatic · all working links · wwan9 off");
	const toggle = view.getByLabelText("wwan9");
	expect(toggle.getAttribute("aria-checked")).toBe("false");
	await fireEvent.click(toggle);
	await fireEvent.click(view.getByRole("button", { name: "Apply" }));
	await waitFor(() => expect(set).toHaveBeenCalledWith(shared));
});

it("names links as the rest of the app does, with the kernel name below", async () => {
	get.mockResolvedValue({ ...shared, administrativelyDown: ["wwan0"] });
	const view = render(SharingPolicyControl, {
		interfaces: ["wwan0", "wlan0"],
		linkName: (iface: string) =>
			({ wwan0: "T-Mobile · RM520N", wlan0: "Wi-Fi · Venue" })[iface] ?? iface,
	});
	await waitFor(() =>
		expect(view.container.querySelector("form")).not.toBeNull(),
	);
	expect(summary(view)).toBe(
		"Automatic · all working links · T-Mobile · RM520N off",
	);
	const label = view.container.querySelector('label[for$="-link-wwan0"]');
	expect(label?.textContent).toContain("T-Mobile · RM520N");
	expect(label?.querySelector(".font-mono")?.textContent).toBe("wwan0");
	expect(
		view.getByTestId("sharing-policy-link-wwan0").getAttribute("aria-checked"),
	).toBe("false");
});

it("reports a failed apply and keeps the edit", async () => {
	const view = await mount(shared);
	set.mockRejectedValueOnce(new Error("offline"));
	await fireEvent.click(view.getByLabelText("Ethernet only"));
	await fireEvent.click(view.getByRole("button", { name: "Apply" }));
	await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
	expect(
		(view.getByLabelText("Ethernet only") as HTMLInputElement).checked,
	).toBe(true);
	expect(summary(view)).toBe("Automatic · all working links");
});

it("reloads the applied policy on request", async () => {
	const view = await mount(shared);
	get.mockResolvedValue({ ...shared, mode: "wired-only" });
	await fireEvent.click(view.getByRole("button", { name: "Reload" }));
	await waitFor(() => expect(summary(view)).toBe("Ethernet only"));
});

it("reports a failed read without inventing automatic state", async () => {
	get.mockRejectedValue(new Error("offline"));
	const view = render(SharingPolicyControl);
	await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
	expect(view.container.querySelector("form")).toBeNull();
	expect(summary(view)).toBe("Setting not read");
	expect(view.getByRole("button", { name: "Reload" })).toBeTruthy();
});
