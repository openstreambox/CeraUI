import { WORLD_REGULATORY_DOMAIN } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import { countryLabel, countryOptions } from "./countries";

const options = countryOptions("en", "Worldwide (most restrictive)");

describe("countryLabel", () => {
	it("names a country with its code", () => {
		expect(countryLabel(options, "US")).toBe("United States (US)");
		expect(countryLabel(options, "DE")).toBe("Germany (DE)");
	});

	it("names the world domain without its 00 code", () => {
		expect(countryLabel(options, WORLD_REGULATORY_DOMAIN)).toBe(
			"Worldwide (most restrictive)",
		);
	});

	it("shows a code the list does not hold as it is", () => {
		expect(countryLabel(options, "ZZ")).toBe("ZZ");
	});
});
