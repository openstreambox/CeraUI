import { expect, test } from "bun:test";
import { runBackendTestFixture } from "./helpers/run-test-command.ts";

test("a backend restart stays protected and repeated reports do not rewrite the marker", async () => {
	// A backend restart gets fresh carrying state and marker ownership.
	const { code, stderr } = await runBackendTestFixture(
		new URL("./fixtures/carrying-publication.ts", import.meta.url),
	);
	expect(code, stderr).toBe(0);
});
