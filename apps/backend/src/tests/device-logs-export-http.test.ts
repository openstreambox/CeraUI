import { expect, test } from "bun:test";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

test("the log export HTTP routes run with a fresh server port configuration", async () => {
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/device-logs-export-http.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});
