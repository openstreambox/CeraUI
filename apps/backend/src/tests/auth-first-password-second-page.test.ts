/*
 * Two phones open the page of a new device. Both are offered to create the
 * first password; only one can. The other has to be asked for that password at
 * once: the device refuses its own, so its form can never succeed.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";

import { loadConfig, setConfigFilePath } from "../modules/config.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { createContext, removeClient } from "../rpc/context.ts";
import {
	getPasswordHash,
	setPasswordHash,
	setPasswordProcedure,
} from "../rpc/procedures/auth.procedure.ts";
import type { AppWebSocket } from "../rpc/types.ts";

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "auth-first-password-"));
const opened: AppWebSocket[] = [];

beforeAll(async () => {
	process.chdir(root);
	writeFileSync("config.json", "{}");
	setConfigFilePath(join(root, "config.json"));
	await loadConfig();
	setPasswordHash(undefined);
});

afterAll(() => {
	for (const ws of opened) removeClient(ws);
	setPasswordHash(undefined);
	setConfigFilePath("config.json");
	process.chdir(cwd);
	rmSync(root, { recursive: true, force: true });
});

/** A page that just connected, with the first-password offers it was sent. */
function page() {
	const offers: unknown[] = [];
	const ws = {
		data: { isAuthenticated: false, lastActive: Date.now() },
		remoteAddress: "test",
		send: (frame: string) => {
			const offer = JSON.parse(frame).status?.set_password;
			if (offer !== undefined) offers.push(offer);
		},
		close: () => {},
	} as unknown as AppWebSocket;
	createWebSocketHandler().open?.(ws);
	opened.push(ws);
	return { ws, offers };
}

test("the page that came second is asked for the password as soon as the first one set it", async () => {
	const first = page();
	const second = page();
	expect([first.offers, second.offers]).toEqual([[true], [true]]);

	expect(
		await call(
			setPasswordProcedure,
			{ password: "first-phone-password" },
			{ context: createContext(first.ws) },
		),
	).toEqual({ success: true });

	expect(second.offers).toEqual([true, false]);
	// The page that set it signs in by itself; the frame would clear its fields.
	expect(first.offers).toEqual([true]);
	expect(
		await call(
			setPasswordProcedure,
			{ password: "second-phone-password" },
			{ context: createContext(second.ws) },
		),
	).toEqual({ success: false });
});

test("two first passwords sent at the same moment: one wins, the other is refused", async () => {
	setPasswordHash(undefined);
	const pages = [page(), page()];
	const results = await Promise.all(
		pages.map(({ ws }, index) =>
			call(
				setPasswordProcedure,
				{ password: `password-of-phone-${index}` },
				{ context: createContext(ws) },
			),
		),
	);
	expect(results).toEqual([{ success: true }, { success: false }]);
	// The phone that won stays signed in, and its password is the one that counts.
	expect(pages.map(({ ws }) => ws.data.isAuthenticated)).toEqual([true, false]);
	const hash = getPasswordHash() ?? "";
	expect(Bun.password.verifySync("password-of-phone-0", hash)).toBe(true);
	expect(pages[1]?.offers).toEqual([true, false]);
});
