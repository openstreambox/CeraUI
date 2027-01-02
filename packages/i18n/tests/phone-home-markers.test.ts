import { expect, test } from 'bun:test';
import { readMergedCatalog } from "../scripts/catalog-overlay.js";

const en = readMergedCatalog("en");
for (const locale of ["ar", "es", "hi"]) {
 const catalog = readMergedCatalog(locale);
 test(`${locale} marks untranslated phone health and checking copy`, () => {
  for (const key of ['live.phone.healthReady','live.phone.healthActive','live.phone.healthMoblin','live.phone.healthRestartParts','live.phone.carryingChecking','live.phone.carryingNotice'] as const) {
   expect(catalog[key]).not.toBe(en[key]);
  }
 });
}
