import { expect, test } from "bun:test";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

test("the software update restart hold is reported in a fresh backend process", async () => {
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/software-updates-restart-hold.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});
