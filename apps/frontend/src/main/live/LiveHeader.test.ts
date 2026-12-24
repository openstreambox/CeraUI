// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import LiveHeader from "./LiveHeader.svelte";

describe("LiveHeader — demoted to title + live-state chip (T12)", () => {
	it("renders the not-streaming chip + title when idle, with NO server chip", () => {
		const { container, getByText } = render(LiveHeader, {
			props: { isStreaming: false },
		});
		expect(getByText(m["live.notStreaming"]())).toBeTruthy();
		expect(getByText(m["live.title"]())).toBeTruthy();
		// The server-edit chip was removed — destination now lives in the
		// GoLiveCard traffic-light row (T10/T12).
		expect(
			container.querySelector('[data-testid="live-server-chip"]'),
		).toBeNull();
	});

	it("keeps the subtitle for screen readers while phones show only chip + title", () => {
		const { getByText } = render(LiveHeader, { props: { isStreaming: false } });
		const subtitle = getByText(m["live.description"]());
		expect(subtitle.classList.contains("sr-only")).toBe(true);
		expect(subtitle.classList.contains("sm:not-sr-only")).toBe(true);
	});

	it("never lets the state chip wrap or shrink", () => {
		for (const props of [
			{ isStreaming: false },
			{ isStreaming: true },
			{ isStreaming: false, restarting: true },
			{ isStreaming: false, unconfirmed: true, lastKnownLive: true },
		]) {
			const { container, unmount } = render(LiveHeader, { props });
			const chip = container.querySelector("header > span");
			expect(chip?.classList.contains("whitespace-nowrap")).toBe(true);
			expect(chip?.classList.contains("shrink-0")).toBe(true);
			unmount();
		}
	});

	it("renders the active streaming chip when live", () => {
		const { getByText } = render(LiveHeader, { props: { isStreaming: true } });
		expect(getByText(m["live.streamingActive"]())).toBeTruthy();
	});

	it("names a stream the page lost sight of as the last known state, not as live or ended", () => {
		const { container, getByText } = render(LiveHeader, {
			props: { isStreaming: false, unconfirmed: true, lastKnownLive: true },
		});
		const chip = container.querySelector("header > span");
		expect(chip?.textContent?.trim()).toBe(m["live.lastKnownLive"]());
		expect(chip?.outerHTML).not.toContain("--status-live");
		expect(chip?.querySelector("svg")).not.toBeNull();
		// On a phone the chip stands for the whole header, as it does while live.
		expect(getByText(m["live.title"]()).className).toContain("sr-only");
		expect(getByText(m["live.description"]()).className).toContain("sr-only");
	});
});

describe("LiveView empty state — destination-first copy contract (T12)", () => {
	it("uses destination-first English copy keys", () => {
		// LiveView's empty state renders these two keys; asserted via the app's
		// en-backed message registry (LiveView itself is too dep-heavy to mount in a unit).
		expect(m["live.chooseDestination"]()).toBe("Choose a destination");
		expect(m["settings.destinationCustomHint"]()).toBe(
			"Enter your own receiver address and port.",
		);
	});
});
