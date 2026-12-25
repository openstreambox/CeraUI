/*
 * What somebody on the network reaches without signing in.
 */
import { afterEach, expect, test } from "bun:test";
import { Procedure } from "@orpc/server";

import {
	createServerWebSocketHandler,
	createWebSocketHandler,
	MAX_FRAME_BYTES,
} from "../rpc/adapter.ts";
import { removeClient } from "../rpc/context.ts";
import { setPasswordHash } from "../rpc/procedures/auth.procedure.ts";
import { appRouter } from "../rpc/router.ts";
import { upgradeTcpRequest } from "../rpc/server.ts";
import type { AppWebSocket, ServerSocketData } from "../rpc/types.ts";
import {
	UNSIGNED_FRAME_CHARS,
	UNSIGNED_FRAMES,
} from "../rpc/unsigned-frames.ts";

const opened: AppWebSocket[] = [];
afterEach(() => {
	for (const ws of opened.splice(0)) removeClient(ws);
	setPasswordHash(undefined);
});

function visitor() {
	const handler = createWebSocketHandler();
	const frames: Record<string, unknown>[] = [];
	const closed: number[] = [];
	const ws = {
		data: { isAuthenticated: false, lastActive: 0 },
		remoteAddress: "192.0.2.66",
		send: (frame: string) => frames.push(JSON.parse(frame)),
		close: (code: number) => closed.push(code),
	} as unknown as AppWebSocket;
	handler.open?.(ws);
	opened.push(ws);
	return {
		ws,
		frames,
		closed,
		send: (frame: object | string) =>
			handler.message(
				ws,
				typeof frame === "string" ? frame : JSON.stringify(frame),
			) as Promise<void> | undefined,
	};
}

function procedures(node: unknown, path: string[] = []): string[][] {
	if (node instanceof Procedure) return [path];
	if (typeof node !== "object" || node === null) return [];
	return Object.entries(node).flatMap(([key, child]) =>
		procedures(child, [...path, key]),
	);
}

async function call(path: string[], input?: unknown) {
	const { frames, send } = visitor();
	await send({ id: 1, path, input });
	return frames[0] as { result?: unknown; error?: { message: string } };
}

test("a visitor reaches the sign-in and nothing else", async () => {
	setPasswordHash("hash");
	const paths = procedures(appRouter);
	expect(paths.length).toBeGreaterThan(150);
	const reached: string[] = [];
	for (const path of paths) {
		const { error } = await call(path);
		if (!/^(Authentication required|Unauthorized)$/.test(error?.message ?? ""))
			reached.push(path.join("."));
	}
	// The three device calls take a visitor's call to answer "not signed in".
	expect(reached.sort()).toEqual([
		"auth.login",
		"auth.logout",
		"auth.revokeToken",
		"auth.setPassword",
		"devices.helperOffer",
		"devices.retryPort",
		"devices.usb2",
	]);
	const token = `1.${crypto.randomUUID()}`;
	const refused = { ok: false, refusal: "not_helper" };
	expect(await call(["devices", "helperOffer"])).toMatchObject({
		result: { ...refused, tokens: [] },
	});
	for (const [name, input] of [
		["retryPort", { confirmed: true }],
		["usb2", { confirmed: true, key: "port", token }],
	] as const)
		expect((await call(["devices", name], input)).result).toEqual(refused);
	expect(
		(await call(["auth", "setPassword"], { password: "a-new-password" }))
			.result,
	).toEqual({ success: false });
	expect(
		(await call(["auth", "revokeToken"], { scope: "all" })).result,
	).toEqual({ success: false, revoked: 0 });
});

test("a page's own traffic before the sign-in is never cut off", async () => {
	setPasswordHash("hash");
	const page = visitor();
	for (let i = 0; i < 40; i++) {
		await page.send({ keepalive: null });
		await page.send({ pong: true });
	}
	expect(page.closed).toEqual([]);
});

test("a visitor who sends without end is closed and no longer answered", async () => {
	setPasswordHash("hash");
	const { frames, closed, send } = visitor();
	for (let i = 0; i < UNSIGNED_FRAMES + 50; i++)
		await send({ id: i, path: ["system", "reboot"] });
	expect(closed).toEqual([1008]);
	expect(frames.length).toBe(UNSIGNED_FRAMES);
});

test("a frame no page sends closes the socket without being read", async () => {
	setPasswordHash("hash");
	const { frames, closed, send } = visitor();
	const input = { token: "x".repeat(UNSIGNED_FRAME_CHARS) };
	await send({ id: 1, path: ["auth", "login"], input });
	await send({ id: 2, path: ["auth", "login"], input: { token: "x" } });
	expect(closed).toEqual([1009]);
	expect(frames).toEqual([]);
});

test("the server collects no frame larger than any call", async () => {
	const server = Bun.serve<ServerSocketData>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, self) => upgradeTcpRequest(request, self),
		// Whoever sends it: the smaller limit before the sign-in is not asked.
		websocket: {
			...createServerWebSocketHandler(),
			message: (ws, frame) => void ws.send(JSON.stringify(frame.length)),
		},
	});
	try {
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
		await new Promise((resolve) => {
			ws.onopen = resolve;
		});
		const answers: number[] = [];
		const ended = new Promise((resolve) => {
			ws.onclose = resolve;
			ws.onmessage = ({ data }) => {
				const answer: unknown = JSON.parse(String(data));
				if (typeof answer !== "number") return;
				answers.push(answer);
				if (answer > MAX_FRAME_BYTES) resolve(undefined);
				else ws.send("x".repeat(MAX_FRAME_BYTES + 1));
			};
		});
		ws.send("x".repeat(MAX_FRAME_BYTES));
		await ended;
		expect(answers).toEqual([MAX_FRAME_BYTES]);
	} finally {
		await server.stop(true);
	}
});
