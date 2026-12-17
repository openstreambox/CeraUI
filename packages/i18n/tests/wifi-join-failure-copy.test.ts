import { describe, expect, it } from "bun:test";
import { ALL_LOCALES, readCatalog } from "./helpers/catalog.js";

// A failed Wi-Fi join has its own copy for a rejected password
// (`wifiSelector.error.authFailed*`). The generic failure covers everything
// else, including a saved network that NetworkManager would not activate on the
// chosen radio, where no password was entered at all. Telling the operator to
// check the password there sends them after the wrong problem.
describe("generic Wi-Fi join failure does not blame the password", () => {
	for (const locale of ALL_LOCALES) {
		it(`${locale} leaves the password to the auth failure copy`, () => {
			const catalog = readCatalog(locale);
			const password = (catalog["auth.password"] as string).toLowerCase();
			const generic = (
				catalog["wifiSelector.error.connectionFailedDescription"] as string
			).toLowerCase();
			expect(generic).not.toContain(password);
		});
	}
});
