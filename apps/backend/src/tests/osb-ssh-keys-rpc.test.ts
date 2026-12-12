/*
 * The SSH key RPCs: authentication, strict input and the round trip to the
 * key store. Keys are synthetic (helpers/ssh-test-keys.ts).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { call } from "@orpc/server";

import {
	resetSshKeyStoreForTest,
	setSshKeyStorePathForTest,
} from "../modules/system/ssh-keys.ts";
import {
	sshKeyAddProcedure,
	sshKeyRemoveProcedure,
	sshKeysListProcedure,
} from "../rpc/procedures/system.procedure.ts";
import { appRouter } from "../rpc/router.ts";
import {
	instrumentRpcCall,
	isSensitiveProcedure,
	newCorrelationId,
	type RpcLoggingDeps,
} from "../rpc/rpc-logging.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import { ed25519Line } from "./helpers/ssh-test-keys.ts";

function makeContext(authenticated = true): RPCContext {
	const ws = {
		send: () => undefined,
		data: { isAuthenticated: authenticated, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => authenticated,
		authenticate: () => undefined,
		deauthenticate: () => undefined,
		markActive: () => undefined,
		getLastActive: () => 0,
		setSenderId: () => undefined,
		getSenderId: () => undefined,
		clearSenderId: () => undefined,
	};
}

let root = "";
let store = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ssh-keys-rpc-"));
	mkdirSync(join(root, "ssh"));
	store = join(root, "ssh", "authorized_keys");
	writeFileSync(store, "", { mode: 0o600 });
	setSshKeyStorePathForTest("user", store);
});

afterEach(() => {
	resetSshKeyStoreForTest();
	rmSync(root, { recursive: true, force: true });
});

describe("system.sshKeys* RPCs", () => {
	test("add, list and remove a key through the router", async () => {
		const context = makeContext();
		const { sshKeyAdd, sshKeyRemove, sshKeysList } = appRouter.system;
		const key = ed25519Line("rpc");
		const answer = await call(sshKeyAdd, { key }, { context });
		expect(answer.success).toBe(true);
		expect(readFileSync(store, "utf8")).toBe(`${key}\n`);

		const listed = await call(sshKeysList, undefined, { context });
		expect(listed.keys.map((k) => k.comment)).toEqual(["rpc"]);
		const fingerprint = listed.keys[0]?.fingerprint ?? "";
		// The output schema must let the saved key through, or the dialog cannot name it.
		expect(answer.added?.fingerprint).toBe(fingerprint);
		expect(answer.added?.comment).toBe("rpc");

		const removed = await call(sshKeyRemove, { fingerprint }, { context });
		expect(removed).toEqual({ success: true, keys: [], otherLines: 0 });
		expect(readFileSync(store, "utf8")).toBe("");
	});

	test("a refused key comes back as a named refusal, not an exception", async () => {
		const result = await call(
			sshKeyAddProcedure,
			{ key: `restrict ${ed25519Line()}` },
			{ context: makeContext() },
		);
		expect(result).toEqual({
			success: false,
			error: "options_not_allowed",
			keys: [],
			otherLines: 0,
		});
	});

	test("refuse an unauthenticated caller and leave the store alone", async () => {
		const context = makeContext(false);
		await expect(
			call(sshKeysListProcedure, undefined, { context }),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			call(sshKeyAddProcedure, { key: ed25519Line() }, { context }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(readFileSync(store, "utf8")).toBe("");
	});

	test("reject input outside the schema before it reaches the store", async () => {
		const context = makeContext();
		const invalid = [
			() =>
				call(
					sshKeyAddProcedure,
					{ key: ed25519Line(), user: "root" } as never,
					{ context },
				),
			() => call(sshKeyAddProcedure, { key: "x".repeat(16385) }, { context }),
			() => call(sshKeyRemoveProcedure, { fingerprint: "MD5:00" }, { context }),
			() =>
				call(
					sshKeyRemoveProcedure,
					{ fingerprint: `SHA256:${"A".repeat(43)}`, account: "root" } as never,
					{ context },
				),
		];
		for (const attempt of invalid) {
			await expect(attempt()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(readFileSync(store, "utf8")).toBe("");
	});
});

describe("the debug trace of an SSH key add", () => {
	// A synthetic marker, not a key: the trace must not keep what was pasted.
	const pasted = `-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n`;

	function capture(): {
		lines: { message: string; meta?: Record<string, unknown> }[];
		deps: RpcLoggingDeps;
	} {
		const lines: { message: string; meta?: Record<string, unknown> }[] = [];
		return {
			lines,
			deps: {
				sink: { debug: (message, meta) => lines.push({ message, meta }) },
				now: () => 0,
				genCorrelationId: newCorrelationId,
				isEnabled: () => true,
			},
		};
	}

	test("treats the add as sensitive, and only the add", () => {
		expect(isSensitiveProcedure(["system", "sshKeyAdd"])).toBe(true);
		expect(isSensitiveProcedure(["system", "sshKeysList"])).toBe(false);
		expect(isSensitiveProcedure(["system", "sshKeyRemove"])).toBe(false);
	});

	test("keeps no args on success or on error", async () => {
		const { lines, deps } = capture();
		const input = { key: pasted };
		await instrumentRpcCall(
			["system", "sshKeyAdd"],
			input,
			undefined,
			async () => ({ success: false }),
			deps,
		);
		await expect(
			instrumentRpcCall(
				["system", "sshKeyAdd"],
				input,
				undefined,
				async () => {
					throw new Error("refused");
				},
				deps,
			),
		).rejects.toThrow("refused");
		expect(lines.map((line) => line.message)).toEqual([
			"RPC system.sshKeyAdd ok",
			"RPC system.sshKeyAdd err",
		]);
		for (const line of lines) {
			expect(line.meta?.args).toBeUndefined();
			expect(JSON.stringify(line)).not.toContain("PRIVATE KEY");
			expect(JSON.stringify(line)).not.toContain("b3BlbnNzaC1rZXkt");
		}
	});
});
