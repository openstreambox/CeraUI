/*
 * A new device has no password yet, and its owner has another web page open.
 * That page can dial the device by its name and must not become its owner.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, setConfigFilePath } from "../modules/config.ts";
import { createServerWebSocketHandler } from "../rpc/adapter.ts";
import {
	getPasswordHash,
	setPasswordHash,
} from "../rpc/procedures/auth.procedure.ts";
import { upgradeTcpRequest } from "../rpc/server.ts";
import type { ServerSocketData } from "../rpc/types.ts";

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "first-password-foreign-"));
let server: ReturnType<typeof Bun.serve<ServerSocketData>>;

beforeAll(async () => {
	process.chdir(root);
	writeFileSync("config.json", "{}");
	setConfigFilePath(join(root, "config.json"));
	await loadConfig();
	server = Bun.serve<ServerSocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) => upgradeTcpRequest(request, self),
		websocket: createServerWebSocketHandler(),
	});
});
beforeEach(() => setPasswordHash(undefined));
afterAll(async () => {
	await server.stop(true);
	setPasswordHash(undefined);
	setConfigFilePath("config.json");
	process.chdir(cwd);
	rmSync(root, { recursive: true, force: true });
});

async function dial(headers: Record<string, string>) {
	const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers });
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = reject;
	});
	const call = (name: string, input: object) =>
		new Promise<Record<string, unknown>>((resolve) => {
			ws.onmessage = ({ data }) => {
				const message = JSON.parse(String(data));
				if (message.id === name) resolve(message.result);
			};
			ws.send(JSON.stringify({ id: name, path: ["auth", name], input }));
		});
	return { ws, call };
}

const password = "the-first-password";

test.each([
	["another site", "http://example.com", "ceralive.local"],
	["another site over https", "https://example.com", "192.0.2.10"],
	[
		"a name that looks like loopback",
		"http://127.example.com",
		"ceralive.local",
	],
	["a sandboxed frame", "null", "ceralive.local"],
	[
		"a name that only starts alike",
		"http://ceralive.local.example.com",
		"ceralive.local",
	],
])("%s cannot create the first password", async (_, Origin, Host) => {
	const { ws, call } = await dial({ Origin, Host });
	expect(await call("setPassword", { password })).toEqual({ success: false });
	expect(getPasswordHash()).toBeUndefined();
	ws.close();
});

test.each([
	["the address", "http://192.0.2.10", "192.0.2.10"],
	["an IPv6 address", "http://[2001:db8::10]", "[2001:db8::10]"],
	["the device's name", "http://ceralive.local", "ceralive.local"],
	["a name in capitals", "http://camera-2.local", "Camera-2.local"],
	[
		"a private network's name",
		"https://box.tail1234.ts.net",
		"box.tail1234.ts.net",
	],
	["TLS in front", "https://box.example.org", "box.example.org:443"],
	["a forwarded port", "http://203.0.113.5:8443", "203.0.113.5:8443"],
	["an SSH tunnel", "http://localhost:9000", "localhost:9000"],
	["the device's own screen", "http://127.0.0.1", "127.0.0.1"],
	["the development page", "http://localhost:6173", "192.0.2.10"],
	["a program without an origin", undefined, "192.0.2.10"],
])("the owner creates it through %s", async (_, Origin, Host) => {
	const { ws, call } = await dial({ ...(Origin ? { Origin } : {}), Host });
	expect(await call("setPassword", { password })).toEqual({ success: true });
	ws.close();
});

test("once there is a password, whoever knows it signs in from anywhere", async () => {
	const own = await dial({});
	await own.call("setPassword", { password });
	const other = await dial({ Origin: "http://example.com", Host: "x.local" });
	expect(await other.call("login", { password })).toMatchObject({
		success: true,
	});
	// Signed in, it changes the password like any other client.
	expect(
		await other.call("setPassword", { password: "the-second-password" }),
	).toEqual({ success: true });
	own.ws.close();
	other.ws.close();
});
