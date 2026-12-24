import { afterEach, describe, expect, it, vi } from "vitest";

import { NotSentError, RpcError } from "$lib/rpc/rpc-error";

import { checkLogViewer, isMissingProcedure } from "./viewer-availability";

// The backend adapter's reply for a path its router does not have
// (apps/backend/src/rpc/adapter.ts): an older backend that predates logs.*.
const missingProcedure = () =>
	new RpcError({
		message: "Unknown procedure path: logs.getStorage",
		code: "INTERNAL_ERROR",
	});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("isMissingProcedure", () => {
	it("recognises the backend's unknown-procedure reply", () => {
		expect(isMissingProcedure(missingProcedure())).toBe(true);
	});

	it("recognises a client without the logs procedures (rpc.logs undefined)", () => {
		const probe = () =>
			(({}) as { logs: { getStorage: () => unknown } }).logs.getStorage();
		let thrown: unknown;
		try {
			probe();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		expect(isMissingProcedure(thrown)).toBe(true);
	});

	it.each([
		["a timeout", new Error("Request timeout: logs.getStorage")],
		["a closed socket", new NotSentError()],
		[
			"another backend failure",
			new RpcError({ message: "journal read failed", code: "INTERNAL_ERROR" }),
		],
		[
			"the prefix inside, not at the start",
			new RpcError({
				message: "wrapped: Unknown procedure path: logs.getStorage",
				code: "INTERNAL_ERROR",
			}),
		],
		[
			"the prefix on a non-RPC error",
			new Error("Unknown procedure path: logs.getStorage"),
		],
		[
			"an empty RPC message",
			new RpcError({ message: "", code: "INTERNAL_ERROR" }),
		],
		["a string", "Unknown procedure path: logs.getStorage"],
		["undefined", undefined],
		["null", null],
	])("does not treat %s as a missing procedure", (_label, error) => {
		expect(isMissingProcedure(error)).toBe(false);
	});
});

describe("checkLogViewer", () => {
	it("is ready when the probe answers", async () => {
		const error = vi.spyOn(console, "error");
		const probe = vi.fn(() => Promise.resolve({ journalBytes: null }));

		await expect(checkLogViewer(probe)).resolves.toBe("ready");
		expect(probe).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledTimes(0);
	});

	it("is unavailable, without an error report, when the backend lacks the procedure", async () => {
		const error = vi.spyOn(console, "error");
		await expect(
			checkLogViewer(() => Promise.reject(missingProcedure())),
		).resolves.toBe("unavailable");
		expect(error).toHaveBeenCalledTimes(0);
	});

	it("is unavailable when the probe throws synchronously because the logs client is absent", async () => {
		const rpc = {} as { logs: { getStorage: () => Promise<unknown> } };
		await expect(checkLogViewer(() => rpc.logs.getStorage())).resolves.toBe(
			"unavailable",
		);
	});

	it("fails and reports any other probe failure", async () => {
		const failure = new Error("Request timeout: logs.getStorage");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(checkLogViewer(() => Promise.reject(failure))).resolves.toBe(
			"failed",
		);
		expect(error).toHaveBeenCalledExactlyOnceWith(
			"System Logs availability check failed:",
			failure,
		);
	});
});
