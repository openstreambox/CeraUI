import {expect,test} from "bun:test";
import {POWER_COPY,localizePowerText,powerText} from "../src/power-copy.ts";
import { CATALOG_LOCALES, readMergedCatalog } from "../scripts/catalog-overlay.js";
test("all catalogs cover every power sentence and parameter", () => {
 for (const locale of CATALOG_LOCALES) {
  const catalog = readMergedCatalog(locale);
  for (const [key,text] of Object.entries(POWER_COPY)) {
   const pattern = catalog[`notifications.power.${key}`];
   if (typeof pattern !== "string") throw new Error(`${locale}: missing power copy for ${key}`);
   expect(pattern.match(/\{\w+\}/g) ?? []).toEqual(text.match(/\{\w+\}/g) ?? []);
  }
 }
});
test("composed bank and feed copy localizes each part once with parameters",()=> {
 const seen:unknown[]=[];
 expect(localizePowerText(`${powerText("restingHot",{bank:"A"})} ${powerText("peer",{bank:"B"})}`, (key,params)=>{seen.push([key,params]); return params.bank === "A" ? "A descansa." : "B alimenta.";})).toBe("A descansa. B alimenta.");
 expect(seen).toEqual([["notifications.power.restingHot",{bank:"A"}],["notifications.power.peer",{bank:"B"}]]);
});
