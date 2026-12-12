/**
 * Compiles the merged locale catalogs into the Paraglide runtime at `src/paraglide`.
 *
 * A COMMITTED script rather than an `npx`/`bunx` invocation: CeraUI is Bun-only
 * and an ad-hoc package runner is banned by the workspace guardrails. It is also
 * the single place the byte-parity gate and (from plan todo 21) the frontend
 * build agree on compiler options.
 *
 * `outputStructure: "message-modules"` is passed EXPLICITLY. It happens to be the
 * 2.23.2 default, but the per-message module layout is a structural dependency of
 * the later barrel/namespace generator, so it is pinned here rather than inherited.
 *
 * The outdir is GENERATED and gitignored — never hand-edit it, and never commit it.
 * Plugin modules are fetched from the pinned jsdelivr URLs in
 * `project.inlang/settings.json` and cached under the (gitignored)
 * `project.inlang/cache`, so the first run on a clean tree needs network.
 *
 * Usage:  bun run --filter @ceraui/i18n compile-messages
 */

import { compile } from "@inlang/paraglide-js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { PACKAGE_ROOT } from "./catalog-overlay.js";
import { SOURCE_PARAGLIDE_PROJECT, stageCatalogs } from "./stage-catalogs.js";

export const PARAGLIDE_OUTDIR = join(PACKAGE_ROOT, "src", "paraglide");

export async function compileMessages(): Promise<void> {
	const project = stageCatalogs();
	await compile({
		project,
		outdir: PARAGLIDE_OUTDIR,
		outputStructure: "message-modules",
	});

	// The compiler documents its input path. Point readers to the source they can edit.
	const readme = join(PARAGLIDE_OUTDIR, "README.md");
	const generated = await readFile(readme, "utf8");
	await writeFile(readme, generated.replaceAll(project, SOURCE_PARAGLIDE_PROJECT));
}

if (import.meta.main) {
	await compileMessages();
	process.stdout.write(`compiled to ${PARAGLIDE_OUTDIR}\n`);
}
