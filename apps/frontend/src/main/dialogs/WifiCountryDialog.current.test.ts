// @vitest-environment jsdom
/**
 * The Wi-Fi Country dialog states the confirmed setting first, in normal text:
 * "Current setting · United States (US)", above the search, never as a muted
 * footnote under the Apply button.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { osCommand } from "$lib/rpc/async-operation.svelte";

import WifiCountryDialog from "./WifiCountryDialog.svelte";

const feed = vi.hoisted(() => ({
	config: { country: "US" } as { country?: string } | undefined,
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => feed.config,
}));

vi.mock("$lib/rpc/client", () => ({
	rpc: { wifi: { setCountry: vi.fn(async () => ({ success: true })) } },
}));

vi.mock("$lib/rpc/async-operation.svelte", () => ({
	osCommand: vi.fn(),
	getOperationPhase: () => "idle",
}));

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
});

afterEach(() => {
	cleanup();
	feed.config = { country: "US" };
});

describe("WifiCountryDialog: the current setting", () => {
	it("leads with the saved country and its code in normal text", () => {
		render(WifiCountryDialog, { open: true });
		const current = screen.getByTestId("wifi-country-current");
		expect(current.textContent).toContain("Current setting");
		const saved = screen.getByTestId("wifi-country-saved");
		expect(saved.textContent?.trim()).toBe("United States (US)");
		expect(saved.className).not.toContain("text-muted-foreground");
		expect(saved.className).not.toContain("text-xs");
		// It comes before the search, not after the Apply button.
		const search = screen.getByTestId("wifi-country-search");
		expect(
			current.compareDocumentPosition(search) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("names the world domain without its 00 code", () => {
		feed.config = {};
		render(WifiCountryDialog, { open: true });
		expect(screen.getByTestId("wifi-country-saved").textContent?.trim()).toBe(
			"Worldwide (most restrictive)",
		);
	});
});

describe("WifiCountryDialog: a change the radio did not take", () => {
	it("shows the domain mismatch alone, not a second generic failure", async () => {
		vi.mocked(osCommand).mockResolvedValueOnce({
			success: false,
			applied: "ES",
			effective: "00",
			error: "apply_failed",
		});
		render(WifiCountryDialog, { open: true });
		await fireEvent.click(screen.getByTestId("wifi-country-option-ES"));
		await fireEvent.click(screen.getByTestId("wifi-country-apply"));
		expect(await screen.findByTestId("wifi-country-mismatch")).toBeTruthy();
		expect(screen.queryByTestId("wifi-country-failed")).toBeNull();
		expect(screen.getByTestId("wifi-country-effective").textContent).toContain(
			"00",
		);
	});

	it("still reports a failure that came with no domain readback", async () => {
		vi.mocked(osCommand).mockResolvedValueOnce({
			success: false,
			applied: "ES",
			error: "apply_failed",
		});
		render(WifiCountryDialog, { open: true });
		await fireEvent.click(screen.getByTestId("wifi-country-option-ES"));
		await fireEvent.click(screen.getByTestId("wifi-country-apply"));
		expect(await screen.findByTestId("wifi-country-failed")).toBeTruthy();
		expect(screen.queryByTestId("wifi-country-mismatch")).toBeNull();
	});

	it("drops an earlier attempt's domain when a retry's answer is lost", async () => {
		vi.mocked(osCommand)
			.mockResolvedValueOnce({
				success: false,
				applied: "ES",
				effective: "00",
				error: "apply_failed",
			})
			.mockResolvedValueOnce(undefined);
		render(WifiCountryDialog, { open: true });
		await fireEvent.click(screen.getByTestId("wifi-country-option-ES"));
		await fireEvent.click(screen.getByTestId("wifi-country-apply"));
		expect(await screen.findByTestId("wifi-country-mismatch")).toBeTruthy();
		await fireEvent.click(screen.getByTestId("wifi-country-apply"));
		expect(await screen.findByTestId("wifi-country-failed")).toBeTruthy();
		expect(screen.queryByTestId("wifi-country-mismatch")).toBeNull();
		expect(screen.queryByTestId("wifi-country-effective")).toBeNull();
	});
});
