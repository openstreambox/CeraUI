import { describe, expect, it } from "vitest";
import { hiddenLinkCount } from "./hud-links-overflow";

const box = (top: number, width = 30, height = 16) => ({ top, width, height });

describe("hiddenLinkCount", () => {
	it("counts the badges that wrapped below the visible row", () => {
		expect(
			hiddenLinkCount(box(10, 120), [
				box(10),
				box(10),
				box(36),
				box(36),
				box(62),
				box(62),
			]),
		).toBe(4);
	});

	it("counts nothing when every badge fits", () => {
		expect(hiddenLinkCount(box(10, 400), [box(10), box(10), box(10)])).toBe(0);
	});

	it("counts every badge when the container query hides them all", () => {
		expect(
			hiddenLinkCount(box(10, 30), [box(0, 0, 0), box(0, 0, 0), box(0, 0, 0)]),
		).toBe(3);
	});

	it("counts every badge when the links are squeezed to no width", () => {
		expect(hiddenLinkCount(box(10, 0), [box(0, 0, 0), box(0, 0, 0)])).toBe(2);
	});

	it("tolerates subpixel offsets on the visible row", () => {
		expect(hiddenLinkCount(box(10, 200), [box(10), box(10.6), box(36)])).toBe(
			1,
		);
	});

	it("counts nothing before the strip is laid out", () => {
		expect(hiddenLinkCount(box(0, 0, 0), [box(0, 0, 0), box(0, 0, 0)])).toBe(0);
	});
});
