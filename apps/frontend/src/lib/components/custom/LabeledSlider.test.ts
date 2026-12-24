// @vitest-environment jsdom
/**
 * LabeledSlider — the one slider the Live screen and the Encoder dialog use.
 *
 *   • the accessible name, description and value text sit on the thumb, the
 *     element with `role="slider"` that takes focus, never on the root;
 *   • it runs with the reading direction: in Arabic the minimum is on the right;
 *   • it reports what somebody does with it, and nothing on its own;
 *   • a finger sets it by tapping or by sliding sideways. One that scrolls the
 *     page, or only stops it rolling, changes nothing: the browser cancels the
 *     first and sends no click after the second.
 */
import { setLocale } from "@ceraui/i18n/svelte";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import LabeledSlider from "./LabeledSlider.svelte";

beforeAll(() => {
	// bits-ui's Slider installs a ResizeObserver, absent in jsdom.
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
	}
});

afterEach(() => {
	cleanup();
	setLocale("en");
});

function renderSlider(extra: Record<string, unknown> = {}) {
	return render(LabeledSlider, {
		props: {
			label: "Gain for Mic",
			max: 12,
			min: -60,
			step: 1,
			value: -60,
			...extra,
		},
	});
}

describe("LabeledSlider", () => {
	it("names the thumb, not the root", () => {
		const { container } = renderSlider();

		const thumb = screen.getByRole("slider", { name: "Gain for Mic" });
		expect(thumb.getAttribute("data-slot")).toBe("slider-thumb");
		expect(
			container
				.querySelector('[data-slot="slider"]')
				?.hasAttribute("aria-label"),
		).toBe(false);
	});

	it("describes the thumb and reads its value as text", () => {
		renderSlider({ describedBy: "mix-note", valueText: "-60 dB" });

		const thumb = screen.getByRole("slider");
		expect(thumb.getAttribute("aria-describedby")).toBe("mix-note");
		expect(thumb.getAttribute("aria-valuetext")).toBe("-60 dB");
	});

	it("puts the minimum on the left in English and on the right in Arabic", () => {
		renderSlider();
		expect(screen.getByRole("slider").style.left).toBe("0%");
		cleanup();

		setLocale("ar");
		renderSlider();
		const thumb = screen.getByRole("slider");
		expect(thumb.style.right).toBe("0%");
		expect(thumb.style.left).toBe("");
	});

	const BITRATE = { min: 2000, max: 12000, step: 250 };

	it.each([
		["below its range", 1500, "2000"],
		["above its range", 20000, "12000"],
		["between two steps", 3300, "3250"],
	])("reports no change for a value %s", async (_, value, thumbAt) => {
		const onValueChange = vi.fn();
		const { rerender } = renderSlider({ ...BITRATE, value, onValueChange });
		await tick();
		expect(screen.getByRole("slider").getAttribute("aria-valuenow")).toBe(
			thumbAt,
		);

		await rerender({ value: 6000 });
		await rerender({ value });
		await tick();
		expect(screen.getByRole("slider").getAttribute("aria-valuenow")).toBe(
			thumbAt,
		);
		expect(onValueChange).not.toHaveBeenCalled();
	});

	it("reports no change for any of its own steps, whole or decimal", async () => {
		const onValueChange = vi.fn();
		const { rerender } = renderSlider({
			min: 0,
			max: 1,
			step: 0.05,
			value: 0,
			onValueChange,
		});
		for (let i = 0; i <= 20; i++) {
			await rerender({ value: i * 0.05 });
			await rerender({ value: Number((i * 0.05).toFixed(2)) });
		}
		await rerender({ min: -60, max: 12, step: 1, value: -60 });
		for (let gain = -60; gain <= 12; gain++) await rerender({ value: gain });
		await tick();
		expect(onValueChange).not.toHaveBeenCalled();
	});

	it("moves from the nearest step when a key is pressed", async () => {
		const onValueChange = vi.fn();
		renderSlider({ ...BITRATE, value: 3300, onValueChange });
		await tick();
		await fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
		expect(onValueChange.mock.calls).toEqual([[3500]]);
	});
});

describe("LabeledSlider under a finger", () => {
	function touchable() {
		const onValueChange = vi.fn();
		const onValueCommit = vi.fn();
		const { container } = renderSlider({
			min: 0,
			max: 100,
			value: 80,
			onValueChange,
			onValueCommit,
		});
		const track = container.querySelector<HTMLElement>('[data-slot="slider"]');
		if (track === null) throw new Error("slider not rendered");
		// jsdom lays nothing out: a track of 100 px, so the value is x.
		track.getBoundingClientRect = () => new DOMRect(0, 0, 100, 24);
		return { onValueChange, onValueCommit, track };
	}

	const finger = (clientX: number, clientY = 12) => ({
		button: 0,
		clientX,
		clientY,
		pointerId: 7,
		pointerType: "touch",
	});

	it("keeps its value when the finger scrolls the page", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, finger(30));
		await fireEvent.pointerMove(track, finger(31, 6));
		await fireEvent.pointerCancel(track, finger(0, 0));
		await fireEvent.pointerLeave(document, finger(0, 0));
		// The next finger, anywhere else on the page.
		await fireEvent.pointerMove(document, finger(90, 300));
		await fireEvent.pointerUp(document, finger(90, 300));

		expect(onValueChange).not.toHaveBeenCalled();
		expect(onValueCommit).not.toHaveBeenCalled();
	});

	it("keeps its value when the finger only stops a rolling page", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, finger(30));
		await fireEvent.pointerUp(track, finger(30));
		await fireEvent.pointerDown(document, finger(90, 300));
		await fireEvent.pointerMove(document, finger(20, 300));
		await fireEvent.pointerUp(document, finger(20, 300));

		expect(onValueChange).not.toHaveBeenCalled();
		expect(onValueCommit).not.toHaveBeenCalled();
	});

	it("goes to a tapped place, once", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, finger(30));
		await fireEvent.pointerUp(track, finger(30));
		await fireEvent.click(track);

		expect(onValueChange).toHaveBeenLastCalledWith(30);
		expect(onValueCommit.mock.calls).toEqual([[30]]);
	});

	it("follows a finger that slides sideways and commits when it lifts", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, finger(30));
		await fireEvent.pointerMove(track, finger(34, 13));
		expect(onValueChange).not.toHaveBeenCalled();
		await fireEvent.pointerMove(track, finger(45, 14));
		expect(onValueChange).toHaveBeenLastCalledWith(45);
		await fireEvent.pointerMove(document, finger(60, 40));
		expect(onValueChange).toHaveBeenLastCalledWith(60);
		expect(onValueCommit).not.toHaveBeenCalled();

		await fireEvent.pointerUp(document, finger(60, 40));
		await fireEvent.click(track);
		expect(onValueCommit.mock.calls).toEqual([[60]]);
	});

	it("ends a slide that the browser takes away", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, finger(30));
		await fireEvent.pointerMove(track, finger(45, 14));
		await fireEvent.pointerCancel(track, finger(0, 0));
		expect(onValueCommit.mock.calls).toEqual([[45]]);
		// The next finger, anywhere else on the page.
		await fireEvent.pointerMove(document, finger(90, 300));
		await fireEvent.pointerUp(document, finger(90, 300));

		expect(onValueChange).toHaveBeenLastCalledWith(45);
		expect(onValueCommit).toHaveBeenCalledTimes(1);
	});

	it("still goes to where a mouse is pressed, at once", async () => {
		const { onValueChange, onValueCommit, track } = touchable();

		await fireEvent.pointerDown(track, { ...finger(30), pointerType: "mouse" });
		expect(onValueChange).toHaveBeenLastCalledWith(30);
		await fireEvent.pointerUp(document, {
			...finger(30),
			pointerType: "mouse",
		});
		expect(onValueCommit.mock.calls).toEqual([[30]]);
	});
});
