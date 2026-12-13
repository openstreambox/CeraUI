import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ALL_LOCALES } from "./catalog.js";

const packageRoot = join(import.meta.dir, "..", "..");

/** A throwaway copy of this package with one base key per locale. */
export async function withCatalogs(
	run: (root: string, compile: () => Bun.SyncSubprocess<"pipe", "pipe">) => Promise<void> | void,
) {
	const checkout = mkdtempSync(join(tmpdir(), "ceraui-catalog-overlay-"));
	const root = join(checkout, "packages", "i18n");
	try {
		cpSync(join(packageRoot, "scripts"), join(root, "scripts"), { recursive: true });
		cpSync(join(packageRoot, "project.inlang"), join(root, "project.inlang"), { recursive: true });
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		cpSync(join(packageRoot, "src", "locale-lifecycle.ts"), join(root, "src", "locale-lifecycle.ts"));
		symlinkSync(join(packageRoot, "node_modules"), join(root, "node_modules"), "dir");
		mkdirSync(join(root, "messages"));
		mkdirSync(join(root, "messages-osb"));
		for (const locale of ALL_LOCALES) {
			writeFileSync(join(root, "messages", `${locale}.json`), '{"base.label":"Base"}');
		}
		await run(root, () =>
			Bun.spawnSync([process.execPath, "scripts/compile-messages.ts"], {
				cwd: root,
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
	} finally {
		rmSync(checkout, { recursive: true, force: true });
	}
}
