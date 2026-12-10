import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/** Create a fixture directory that outlives the test's afterEach hooks. */
export function createTestTempDir(prefix: string): string {
	let directory: string | undefined;
	onTestFinished(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
	});
	directory = mkdtempSync(resolve(tmpdir(), prefix));
	return directory;
}
