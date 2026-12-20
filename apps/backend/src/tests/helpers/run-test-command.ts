import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const backendTestRunner = fileURLToPath(
	new URL("../../../scripts/test-with-temp.mjs", import.meta.url),
);

export async function runBackendTestFixture(
	file: URL,
	env?: Record<string, string>,
) {
	const cwd = await mkdtemp(join(tmpdir(), "backend-test-fixture-"));
	try {
		return await runTestCommand(
			[
				process.execPath,
				backendTestRunner,
				"--preload",
				fileURLToPath(new URL("../test-preload.ts", import.meta.url)),
				fileURLToPath(file),
			],
			env ? { cwd, env } : { cwd },
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

export async function runTestCommand(
	cmd: string[],
	opts: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
	// #40078 is fixed in Bun 1.4.3; keep async spawn so tests do not block the event loop.
	await using proc = Bun.spawn(cmd, {
		...opts,
		env: { ...process.env, ...opts.env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		proc.stdout.text(),
		proc.stderr.text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}
