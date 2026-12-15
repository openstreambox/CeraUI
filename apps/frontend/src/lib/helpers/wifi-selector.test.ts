import { describe, expect, it } from "vitest";

import { frequencyBand } from "./wifi-selector";

describe("frequencyBand", () => {
	it("names the band of a frequency in MHz", () => {
		expect(frequencyBand(2412)).toBe("2.4 GHz");
		expect(frequencyBand(2484)).toBe("2.4 GHz");
		expect(frequencyBand(5180)).toBe("5 GHz");
		expect(frequencyBand(5885)).toBe("5 GHz");
		expect(frequencyBand(5955)).toBe("6 GHz");
		expect(frequencyBand(7115)).toBe("6 GHz");
	});

	it("never shows a channel number or an unknown frequency as MHz", () => {
		for (const value of [0, 1, 6, 11, 36, 52, 149]) {
			expect(frequencyBand(value)).toBeUndefined();
		}
	});
});
