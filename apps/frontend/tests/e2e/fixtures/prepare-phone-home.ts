import { compile } from "@inlang/paraglide-js";
import { stageCatalogs } from "../../../../../packages/i18n/scripts/stage-catalogs.js";
import { PARAGLIDE_OUTDIR, PARAGLIDE_STRATEGY } from "../../../vite.i18n.js";

// Run once before servers/workers, never from a worker fixture.
await compile({
	project: stageCatalogs(),
	outdir: PARAGLIDE_OUTDIR,
	outputStructure: "message-modules",
	strategy: [...PARAGLIDE_STRATEGY],
});
