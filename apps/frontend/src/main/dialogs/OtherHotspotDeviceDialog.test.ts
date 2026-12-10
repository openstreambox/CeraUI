// @vitest-environment jsdom
/**
 * OtherHotspotDeviceDialog: one form for a device that was set up for another
 * hotspot. The saved ingest addresses are always there; the extra Wi-Fi names
 * part exists only when the running image reports the capability, and is
 * absent (not disabled) otherwise.
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	HotspotExtraNamesStatus,
	SavedIngestStatus,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import OtherHotspotDeviceDialog from "./OtherHotspotDeviceDialog.svelte";

const network = vi.hoisted(() => ({
	getSavedIngest: vi.fn(),
	setSavedIngest: vi.fn(),
	getHotspotExtraNames: vi.fn(),
	setHotspotExtraNames: vi.fn(),
}));

vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/client")>()),
	rpc: { network },
}));

const URL_A = "rtmp://172.20.10.1:1935/live/example-key";

const ingest = (
	entries: SavedIngestStatus["entries"] = [],
	state: SavedIngestStatus["state"] = "off",
): SavedIngestStatus => ({ state, entries, zones: [] });

const names = (
	over: Partial<HotspotExtraNamesStatus> = {},
): HotspotExtraNamesStatus => ({
	supported: true,
	wpa3: false,
	state: "off",
	names: [],
	wpa3Skipped: false,
	...over,
});

const ABSENT = names({ supported: false });

beforeAll(() => {
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
	const proto = window.Element.prototype as unknown as Record<string, unknown>;
	proto.hasPointerCapture ??= vi.fn(() => false);
	proto.setPointerCapture ??= vi.fn();
	proto.releasePointerCapture ??= vi.fn();
	proto.scrollIntoView ??= vi.fn();
});

beforeEach(() => {
	vi.clearAllMocks();
	network.getSavedIngest.mockResolvedValue(
		ingest([{ url: URL_A, served: true }], "active"),
	);
	network.setSavedIngest.mockImplementation(
		async ({ urls }: { urls: string[] }) => ({
			saved: true,
			status: ingest(
				urls.map((url) => ({ url, served: true })),
				urls.length ? "active" : "off",
			),
		}),
	);
});

async function openDialog(): Promise<void> {
	render(OtherHotspotDeviceDialog, { props: { open: true } });
	await waitFor(() =>
		expect(
			(screen.getByTestId("other-hotspot-url-0") as HTMLInputElement).value,
		).toBe(URL_A),
	);
}

function save(): Promise<boolean> {
	return fireEvent.click(
		screen.getByRole("button", { name: m["dialogs.save"]() }),
	);
}

describe("capability absent", () => {
	it("shows the saved addresses and no names part at all", async () => {
		network.getHotspotExtraNames.mockResolvedValue(ABSENT);
		await openDialog();
		expect(screen.getByTestId("other-hotspot-ingest")).toBeTruthy();
		expect(screen.queryByTestId("other-hotspot-names")).toBeNull();
		expect(screen.queryByTestId("other-hotspot-add-name")).toBeNull();
		expect(
			screen.queryByText(m["network.otherHotspot.namesHeading"]()),
		).toBeNull();
	});

	it("an older backend without the names call also has no names part", async () => {
		network.getHotspotExtraNames.mockRejectedValue(new Error("not found"));
		await openDialog();
		expect(screen.queryByTestId("other-hotspot-names")).toBeNull();
		expect(screen.queryByTestId("other-hotspot-ingest-load-failed")).toBeNull();
	});

	it("Save writes the addresses only", async () => {
		network.getHotspotExtraNames.mockResolvedValue(ABSENT);
		await openDialog();
		await save();
		await waitFor(() =>
			expect(screen.getByTestId("other-hotspot-saved")).toBeTruthy(),
		);
		expect(network.setSavedIngest).toHaveBeenCalledWith({ urls: [URL_A] });
		expect(network.setHotspotExtraNames).not.toHaveBeenCalled();
	});

	it("a refused address shows its reason under the field", async () => {
		network.getHotspotExtraNames.mockResolvedValue(ABSENT);
		network.setSavedIngest.mockResolvedValue({
			saved: false,
			status: ingest([{ url: URL_A, served: false, reason: "address" }]),
		});
		await openDialog();
		await save();
		await waitFor(() =>
			expect(
				screen.getByText(m["network.otherHotspot.reason.address"]()),
			).toBeTruthy(),
		);
		expect(
			screen.getByTestId("other-hotspot-url-0").getAttribute("aria-invalid"),
		).toBe("true");
		expect(screen.queryByTestId("other-hotspot-saved")).toBeNull();
	});
});

describe("capability present", () => {
	it("lists the saved names with the password kept and never filled in", async () => {
		network.getHotspotExtraNames.mockResolvedValue(
			names({ names: ["Old hotspot"], state: "active" }),
		);
		await openDialog();
		const section = await screen.findByTestId("other-hotspot-names");
		expect(section).toBeTruthy();
		expect(
			(screen.getByTestId("other-hotspot-name-0") as HTMLInputElement).value,
		).toBe("Old hotspot");
		const password = screen.getByTestId(
			"other-hotspot-password-0",
		) as HTMLInputElement;
		expect(password.value).toBe("");
		expect(password.type).toBe("password");
		expect(password.placeholder).toBe(m["network.otherHotspot.passwordKept"]());
		expect(screen.getByTestId("other-hotspot-names-state").textContent).toBe(
			m["network.otherHotspot.state.active"](),
		);
	});

	it("Save keeps a saved password by sending none, and sends a typed one", async () => {
		network.getHotspotExtraNames.mockResolvedValue(
			names({ names: ["Old hotspot"] }),
		);
		network.setHotspotExtraNames.mockResolvedValue({
			saved: true,
			problems: [],
			status: names({ names: ["Old hotspot", "Second"], state: "active" }),
		});
		await openDialog();
		await fireEvent.click(await screen.findByTestId("other-hotspot-add-name"));
		await fireEvent.input(screen.getByTestId("other-hotspot-name-1"), {
			target: { value: "Second" },
		});
		await fireEvent.input(screen.getByTestId("other-hotspot-password-1"), {
			target: { value: "second-pass" },
		});
		await save();
		await waitFor(() =>
			expect(screen.getByTestId("other-hotspot-saved")).toBeTruthy(),
		);
		expect(network.setHotspotExtraNames).toHaveBeenCalledWith({
			entries: [
				{ name: "Old hotspot" },
				{ name: "Second", password: "second-pass" },
			],
		});
		// The typed password is gone once the device has it.
		expect(
			(screen.getByTestId("other-hotspot-password-1") as HTMLInputElement)
				.value,
		).toBe("");
	});

	it("a refused list shows each problem at its field", async () => {
		network.getHotspotExtraNames.mockResolvedValue(names());
		network.setHotspotExtraNames.mockResolvedValue({
			saved: false,
			problems: [{ index: 0, field: "password", reason: "password_length" }],
			status: names(),
		});
		await openDialog();
		await fireEvent.click(await screen.findByTestId("other-hotspot-add-name"));
		await fireEvent.input(screen.getByTestId("other-hotspot-name-0"), {
			target: { value: "Cam" },
		});
		await fireEvent.input(screen.getByTestId("other-hotspot-password-0"), {
			target: { value: "short" },
		});
		await save();
		await waitFor(() =>
			expect(
				screen.getByText(m["network.otherHotspot.problem.password_length"]()),
			).toBeTruthy(),
		);
		expect(
			screen
				.getByTestId("other-hotspot-password-0")
				.getAttribute("aria-invalid"),
		).toBe("true");
		expect(screen.queryByTestId("other-hotspot-saved")).toBeNull();
	});

	it("says so when a WPA3 hotspot was left without the names", async () => {
		network.getHotspotExtraNames.mockResolvedValue(
			names({ names: ["Cam"], state: "waiting", wpa3Skipped: true }),
		);
		await openDialog();
		expect(
			(await screen.findByTestId("other-hotspot-wpa3-skipped")).textContent,
		).toContain(m["network.otherHotspot.wpa3Skipped"]());
	});

	it("the show button reveals only what was typed", async () => {
		network.getHotspotExtraNames.mockResolvedValue(names({ names: ["Cam"] }));
		await openDialog();
		await screen.findByTestId("other-hotspot-names");
		await fireEvent.click(
			screen.getByRole("button", {
				name: m["network.otherHotspot.showPassword"](),
			}),
		);
		const password = screen.getByTestId(
			"other-hotspot-password-0",
		) as HTMLInputElement;
		expect(password.type).toBe("text");
		expect(password.value).toBe("");
	});

	it("a renamed row loses the saved-password hint", async () => {
		network.getHotspotExtraNames.mockResolvedValue(names({ names: ["Cam"] }));
		await openDialog();
		const password = (await screen.findByTestId(
			"other-hotspot-password-0",
		)) as HTMLInputElement;
		expect(password.placeholder).toBe(m["network.otherHotspot.passwordKept"]());
		await fireEvent.input(screen.getByTestId("other-hotspot-name-0"), {
			target: { value: "Other" },
		});
		expect(password.placeholder).toBe("");
		await fireEvent.input(screen.getByTestId("other-hotspot-name-0"), {
			target: { value: "Cam" },
		});
		expect(password.placeholder).toBe(m["network.otherHotspot.passwordKept"]());
	});
});

describe("one part failing", () => {
	it("addresses that could not be read are never written, names still are", async () => {
		network.getSavedIngest.mockRejectedValue(new Error("offline"));
		network.getHotspotExtraNames.mockResolvedValue(names({ names: ["Cam"] }));
		network.setHotspotExtraNames.mockResolvedValue({
			saved: true,
			problems: [],
			status: names({ names: ["Cam"], state: "active" }),
		});
		render(OtherHotspotDeviceDialog, { props: { open: true } });
		expect(
			await screen.findByTestId("other-hotspot-ingest-load-failed"),
		).toBeTruthy();
		await screen.findByTestId("other-hotspot-names");
		await save();
		await waitFor(() =>
			expect(network.setHotspotExtraNames).toHaveBeenCalled(),
		);
		expect(network.setSavedIngest).not.toHaveBeenCalled();
	});

	it("a failed address write does not stop the names write", async () => {
		network.getHotspotExtraNames.mockResolvedValue(names({ names: ["Cam"] }));
		network.setSavedIngest.mockRejectedValue(new Error("offline"));
		network.setHotspotExtraNames.mockResolvedValue({
			saved: true,
			problems: [],
			status: names({ names: ["Cam"], state: "active" }),
		});
		await openDialog();
		await screen.findByTestId("other-hotspot-names");
		await save();
		await waitFor(() =>
			expect(screen.getByTestId("other-hotspot-ingest-failed")).toBeTruthy(),
		);
		expect(network.setHotspotExtraNames).toHaveBeenCalled();
		expect(screen.queryByTestId("other-hotspot-names-failed")).toBeNull();
		expect(screen.getByTestId("other-hotspot-names-state").textContent).toBe(
			m["network.otherHotspot.state.active"](),
		);
		expect(screen.queryByTestId("other-hotspot-saved")).toBeNull();
	});

	it("a failed names write is reported in the names part", async () => {
		network.getHotspotExtraNames.mockResolvedValue(names({ names: ["Cam"] }));
		network.setHotspotExtraNames.mockRejectedValue(new Error("offline"));
		await openDialog();
		await screen.findByTestId("other-hotspot-names");
		await save();
		await waitFor(() =>
			expect(screen.getByTestId("other-hotspot-names-failed")).toBeTruthy(),
		);
		expect(network.setSavedIngest).toHaveBeenCalledWith({ urls: [URL_A] });
		expect(screen.queryByTestId("other-hotspot-ingest-failed")).toBeNull();
	});
});

describe("close and reopen", () => {
	it("a load from an earlier opening never replaces the current one", async () => {
		const URL_OLD = "rtmp://172.20.10.1:1935/live/old-key";
		let finishFirst: (status: SavedIngestStatus) => void = () => undefined;
		network.getHotspotExtraNames.mockResolvedValue(ABSENT);
		network.getSavedIngest.mockImplementationOnce(
			() =>
				new Promise<SavedIngestStatus>((resolve) => {
					finishFirst = resolve;
				}),
		);
		network.getSavedIngest.mockRejectedValueOnce(new Error("offline"));
		const { rerender } = render(OtherHotspotDeviceDialog, {
			props: { open: true },
		});
		await waitFor(() =>
			expect(network.getSavedIngest).toHaveBeenCalledTimes(1),
		);
		await rerender({ open: false });
		await rerender({ open: true });
		expect(
			await screen.findByTestId("other-hotspot-ingest-load-failed"),
		).toBeTruthy();
		finishFirst(ingest([{ url: URL_OLD, served: true }], "active"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen.getByTestId("other-hotspot-ingest-load-failed")).toBeTruthy();
		expect(screen.queryByDisplayValue(URL_OLD)).toBeNull();
		await save();
		expect(network.setSavedIngest).not.toHaveBeenCalled();
	});
});
