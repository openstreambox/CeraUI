import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const safety = new URL("../../../../scripts/test-safety.ts", import.meta.url);
const installGuard = `
	const { installProcessSafetyGuard } = await import(${JSON.stringify(safety.href)});
	installProcessSafetyGuard();
	const stubDir = process.env.PATH.split(${JSON.stringify(delimiter)})[0];
`;

function startWorker(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
	const { promise: ready, resolve, reject } = Promise.withResolvers<string>();
	const child = Bun.spawn([process.execPath, ...args], {
		cwd,
		env,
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
	});
	return { child, ready };
}

function startGuardedWorker(root: string, path = process.env.PATH) {
	return startWorker(
		[
			"--eval",
			`${installGuard}
			process.send(stubDir);
			setTimeout(() => process.exit(1), 10_000);
		`,
		],
		{ ...process.env, PATH: path, TMPDIR: root },
	);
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
			const sentinel = join(legacyDir, "calls.log");
			writeFileSync(sentinel, "keep this file");
			const link = `${killedDir.slice(0, -1)}${killedDir.endsWith("a") ? "b" : "a"}`;
			symlinkSync(legacyDir, link);

			const normalDir = runGuard(root);
			expect(normalDir).toStartWith(join(root, "ceraui-test-stubs-"));
			expect(existsSync(normalDir)).toBe(false);
			expect(existsSync(killedDir)).toBe(false);
			expect(existsSync(join(liveDir, "calls.log"))).toBe(true);
			expect(readFileSync(sentinel, "utf8")).toBe("keep this file");
			expect(readlinkSync(link)).toBe(legacyDir);

			const differentStart = liveDir.replace(
				/-(\d+)-([A-Za-z0-9]{6})$/,
				(_suffix, start: string, nonce: string) =>
					`-${BigInt(start) + 1n}-${nonce}`,
			);
			expect(differentStart).not.toBe(liveDir);
			mkdirSync(differentStart, { mode: 0o700 });
			runGuard(root);
			expect(existsSync(differentStart)).toBe(false);
			expect(existsSync(join(liveDir, "calls.log"))).toBe(true);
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
			const alias = join(root, "alias");
			symlinkSync(root, alias);
			runGuard(alias);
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

test.skipIf(process.platform !== "linux")(
	"the backend test preload shares a stub root across killed and replacement workers",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "ceraui-backend-stub-cleanup-"));
		const fixture = join(root, "worker.test.ts");
		writeFileSync(
			fixture,
			`
			import { test } from "bun:test";
			import { delimiter } from "node:path";
			test("worker readiness", async () => {
				if (process.send) {
					process.send(process.env.PATH.split(delimiter)[0]);
					await Bun.sleep(10_000);
				}
			}, 15_000);
		`,
		);
		const preload = new URL("./test-preload.ts", import.meta.url).pathname;
		const args = ["test", "--preload", preload, fixture];
		const env = {
			...process.env,
			// The production logger uses stdout instead of opening a file in cwd.
			NODE_ENV: "production",
			TMPDIR: root,
			CERAUI_TEST_TEMP_PARENT: "",
			CERAUI_TEST_TEMP_ROOT: "",
			CERAUI_TEST_TEMP_TREE: "",
		};
		const worker = startWorker(args, env, root);
		try {
			const dir = await worker.ready;
			expect(existsSync(join(dir, "calls.log"))).toBe(true);
			worker.child.kill("SIGKILL");
			await worker.child.exited;
			expect(worker.child.signalCode).toBe("SIGKILL");
			const next = Bun.spawnSync([process.execPath, ...args], {
				cwd: root,
				env,
				stderr: "inherit",
			});
			expect(next.exitCode).toBe(0);
			expect(existsSync(dir)).toBe(false);
			expect(
				readdirSync(root).filter((name) =>
					name.startsWith("ceraui-test-stubs-"),
				),
			).toEqual([]);
		} finally {
			worker.child.kill("SIGKILL");
			await worker.child.exited;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"cleanup waits for a stable process list when a child could inherit the stubs",
	() => {
		const root = mkdtempSync(join(tmpdir(), "ceraui-test-stub-churn-"));
		try {
			const stale = runGuard(root);
			mkdirSync(stale, { mode: 0o700 });
			const fixture = join(root, "proc-churn.test.ts");
			writeFileSync(
				fixture,
				`
				import { mock, test } from "bun:test";
				import * as fs from "node:fs";
				const readdir = fs.readdirSync;
				const readFile = fs.readFileSync;
				const fakePids = [];
				const addPid = () => fakePids.push(String(2147483600 + fakePids.length));
				let listings = 0;
				mock.module("node:fs", () => ({
					...fs,
					readdirSync(path, options) {
						const names = readdir(path, options);
						if (path !== "/proc") return names;
						// Simulate a process appearing after each pass reads the environments.
						if (process.env.STUB_TEST_CHURN === "continuous" && listings++) addPid();
						return [...names, ...fakePids];
					},
					readFileSync(path, options) {
						// A second full scan would see another PID appear and defer again.
						if (process.env.STUB_TEST_CHURN === "per-scan" && path === "/proc/" + process.pid + "/environ") addPid();
						return readFile(path, options);
					},
				}));
				test("install with process churn", async () => { ${installGuard} });
			`,
			);
			const scan = (churn: string) =>
				Bun.spawnSync([process.execPath, "test", fixture], {
					cwd: root,
					env: { ...process.env, TMPDIR: root, STUB_TEST_CHURN: churn },
					stderr: "inherit",
				});
			expect(scan("continuous").exitCode).toBe(0);
			expect(existsSync(stale)).toBe(true);

			expect(scan("per-scan").exitCode).toBe(0);
			expect(existsSync(stale)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
