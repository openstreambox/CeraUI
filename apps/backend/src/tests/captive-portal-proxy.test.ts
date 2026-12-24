import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSignInProxy } from "../modules/wifi/captive-portal-proxy.ts";

const settings = {
	via: "eth0",
	listen: "192.168.50.1",
	peer: "192.168.50.10",
	wan: "venue0",
	address: "198.51.100.1",
	dns: "198.51.100.2",
	token: "abcdefghij",
	seconds: 600,
};
/** A shell in the helper's place: it needs no root and no second radio. */
const start = (script: string) => {
	let argv: string[] = [];
	return {
		argv: () => argv,
		proxy: startSignInProxy("/opt/helper.py", settings, (args) => {
			argv = args;
			return Bun.spawn(["sh", "-c", script], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
		}),
	};
};
const eventually = async (holds: () => boolean) => {
	for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10);
	expect(holds()).toBe(true);
};

test("the settings go over stdin, and the helper stays until it is ended", async () => {
	const dir = await mkdtemp(join(tmpdir(), "portal-proxy-"));
	try {
		const seen = join(dir, "seen");
		const { argv, proxy } = start(
			`read -r line; printf %s "$line" > '${seen}'; echo '{"port": 4321}'; exec cat`,
		);
		const running = await proxy;
		expect(running.port).toBe(4321);
		expect(running.running()).toBe(true);
		expect(JSON.parse(await readFile(seen, "utf8"))).toEqual(settings);
		expect(argv()).toEqual(["python3", "-I", "/opt/helper.py", "proxy"]);
		await running.end();
		expect(running.running()).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a helper that ends by itself is noticed", async () => {
	const { proxy } = start(`read -r line; echo '{"port": 4321}'; sleep 0.1`);
	const running = await proxy;
	await eventually(() => !running.running());
	await running.end();
});

test("a helper that never listens is a failure, not a proxy", async () => {
	for (const script of [
		"read -r line; exit 1",
		"read -r line; echo no; exec cat",
	])
		await expect(start(script).proxy).rejects.toThrow();
});
