import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const safety = new URL("../../../../scripts/test-safety.ts", import.meta.url);
const installGuard = `
	const { installProcessSafetyGuard } = await import(${JSON.stringify(safety.href)});
	installProcessSafetyGuard();
	const stubDir = process.env.PATH.split(${JSON.stringify(delimiter)})[0];
`;

function startGuardedWorker(root: string, path = process.env.PATH) {
	const { promise: ready, resolve, reject } = Promise.withResolvers<string>();
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`${installGuard}
			process.send(stubDir);
			setTimeout(() => process.exit(1), 10_000);
		`,
		],
		{
			env: { ...process.env, PATH: path, TMPDIR: root },
			stdout: "ignore",
			stderr: "inherit",
			ipc(dir: string) {
				resolve(dir);
			},
			onExit(_child, code, signal, error) {
				reject(
					error ??
						new Error(`Worker exited before readiness (${code}, ${signal})`),
				);
			},
		},
	);
	return { child, ready };
}

function runGuard(root: string): string {
	const run = Bun.spawnSync(
		[process.execPath, "--eval", `${installGuard} console.log(stubDir);`],
		{ env: { ...process.env, TMPDIR: root }, stderr: "inherit" },
	);
	expect(run.exitCode).toBe(0);
	return run.stdout.toString().trim();
}

test.skipIf(process.platform !== "linux")(
	"the next guard install reaps a SIGKILLed worker's stubs and keeps live stubs",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "ceraui-test-stub-cleanup-"));
		const killed = startGuardedWorker(root);
		const live = startGuardedWorker(root);
		try {
			const [killedDir, liveDir] = await Promise.all([
				killed.ready,
				live.ready,
			]);
			expect(existsSync(join(killedDir, "calls.log"))).toBe(true);
			expect(existsSync(join(liveDir, "calls.log"))).toBe(true);

			killed.child.kill("SIGKILL");
			await killed.child.exited;
			expect(killed.child.signalCode).toBe("SIGKILL");
			const legacyDir = join(root, "ceraui-test-stubs-abc123");
			mkdirSync(legacyDir, { mode: 0o700 });
			const link = `${killedDir.slice(0, -1)}${killedDir.endsWith("a") ? "b" : "a"}`;
			symlinkSync(legacyDir, link);

			const normalDir = runGuard(root);
			expect(normalDir).toStartWith(join(root, "ceraui-test-stubs-"));
			expect(existsSync(normalDir)).toBe(false);
			expect(existsSync(killedDir)).toBe(false);
			expect(existsSync(join(liveDir, "calls.log"))).toBe(true);
			expect(existsSync(legacyDir)).toBe(true);
			expect(readlinkSync(link)).toBe(legacyDir);
		} finally {
			for (const { child } of [killed, live]) child.kill("SIGKILL");
			await Promise.all([killed.child.exited, live.child.exited]);
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a surviving process keeps inherited PATH stubs until it exits",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "ceraui-test-stub-inheritance-"));
		const owner = startGuardedWorker(root);
		let inheritor: ReturnType<typeof startGuardedWorker> | undefined;
		try {
			const dir = await owner.ready;
			inheritor = startGuardedWorker(
				root,
				`${dir}${delimiter}${process.env.PATH ?? ""}`,
			);
			const inheritorDir = await inheritor.ready;
			owner.child.kill("SIGKILL");
			await owner.child.exited;
			runGuard(root);
			expect(existsSync(join(dir, "calls.log"))).toBe(true);

			inheritor.child.kill("SIGKILL");
			await inheritor.child.exited;
			runGuard(root);
			expect(existsSync(dir)).toBe(false);
			expect(existsSync(inheritorDir)).toBe(false);
		} finally {
			owner.child.kill("SIGKILL");
			inheritor?.child.kill("SIGKILL");
			await Promise.all([owner.child.exited, inheritor?.child.exited]);
			rmSync(root, { recursive: true, force: true });
		}
	},
);
