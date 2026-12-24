import { expect, test } from "bun:test";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

test("the captive portal runtime scenarios pass in a fresh backend process", async () => {
	// This fixture replaces shared modules before the portal runtime is loaded.
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/captive-portal-runtime.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
}, 15_000);
