import { esimErrorSchema } from "@ceraui/rpc/schemas";
import { expect, it } from "vitest";
import {
	CATALOG_LOCALES,
	readMergedCatalog,
} from "../../../../../packages/i18n/scripts/catalog-overlay.js";

it("every typed eSIM refusal has operator copy in every locale", () => {
	for (const locale of CATALOG_LOCALES) {
		const catalog = readMergedCatalog(locale);
		for (const error of esimErrorSchema.options) {
			expect(
				catalog[`network.esim.errors.${error}`],
				`${locale}/${error}`,
			).toBeTypeOf("string");
		}
	}
});
