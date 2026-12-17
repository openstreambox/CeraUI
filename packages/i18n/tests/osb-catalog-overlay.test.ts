import { expect, test } from "bun:test";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { ALL_LOCALES } from "./helpers/catalog.js";

const packageRoot = join(import.meta.dir, "..");

async function withCatalogs(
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

function writeOverlay(root: string, excludedLocale?: string) {
	for (const locale of ALL_LOCALES) {
		if (locale !== excludedLocale) {
			writeFileSync(
				join(root, "messages-osb", `${locale}.json`),
				JSON.stringify({ "fork.label": `Fork ${locale}` }),
			);
		}
	}
}

test("compiles both layers in every locale and registers the fork key", async () => {
	await withCatalogs(async (root, compile) => {
		writeOverlay(root);
		const result = compile();
		expect(result.stderr.toString()).not.toContain("PluginImportError");
		expect(result.exitCode).toBe(0);
		const registry = Bun.spawnSync([process.execPath, "scripts/generate-registry.ts"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(registry.exitCode).toBe(0);
		const { registerAllNamespaces } = await import(
			pathToFileURL(join(root, "generated/eager.js")).href
		);
		const { m } = await import(pathToFileURL(join(root, "generated/registry.js")).href);
		registerAllNamespaces();
		for (const locale of ALL_LOCALES) {
			expect(m["base.label"]({}, { locale })).toBe("Base");
			expect(m["fork.label"]({}, { locale })).toBe(`Fork ${locale}`);
		}
	});
});

test("rejects a fork key missing from one locale", async () => {
	await withCatalogs((root, compile) => {
		writeOverlay(root, "de");
		const result = compile();
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toMatch(/de.*missing.*fork\.label/i);
	});
});

test.each(["messages", "messages-osb"])("rejects duplicates inside %s", async (dir) => {
	await withCatalogs((root, compile) => {
		writeFileSync(
			join(root, dir, "en.json"),
			'{"test.label":[{"match":{"*":"one","\\u002a":"two"}}]}',
		);
		const result = compile();
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain(`${dir}/en.json: duplicate`);
		expect(result.stderr.toString()).toContain("test.label[0].match.*");
	});
});

test("rejects a key declared in both layers", async () => {
	await withCatalogs((root, compile) => {
		writeFileSync(join(root, "messages-osb/en.json"), '{"base.label":"Conflict"}');
		const result = compile();
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toMatch(/messages-osb\/en\.json.*base\.label.*messages\/en\.json/);
	});
});

test("a copied stage resolves the cache inside the copied checkout", async () => {
	await withCatalogs((root) => {
		const checkout = join(root, "../..");
		const copy = mkdtempSync(join(tmpdir(), "ceraui-catalog-copy-"));
		const stage = (pkg: string): string => {
			const result = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					'import { stageCatalogs } from "./scripts/stage-catalogs.ts"; console.log(stageCatalogs());',
				],
				{ cwd: pkg, stdout: "pipe", stderr: "pipe" },
			);
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			return result.stdout.toString().trim();
		};
		try {
			stage(root);
			cpSync(checkout, copy, { recursive: true, verbatimSymlinks: true });
			const copiedPackage = join(copy, "packages", "i18n");
			const stagedProject = stage(copiedPackage);
			expect(realpathSync(join(stagedProject, "cache"))).toBe(
				realpathSync(join(copiedPackage, "project.inlang", "cache")),
			);
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});
});
