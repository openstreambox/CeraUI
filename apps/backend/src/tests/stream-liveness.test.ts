import { expect, test } from "bun:test";
import {
	bindStreamLiveness,
	streamLiveness,
} from "../modules/streaming/stream-liveness.ts";
import { runTestCommand } from "./helpers/run-test-command.ts";

test("the leaf accessor stays unknown before composition-root initialization", async () => {
	// Other backend suites may already have loaded the composition root.
	const leaf = new URL(
		"../modules/streaming/stream-liveness.ts",
		import.meta.url,
	);
	const { code, stdout, stderr } = await runTestCommand([
		process.execPath,
		"-e",
		`const { streamLiveness } = await import(${JSON.stringify(leaf.href)});
		console.log(streamLiveness());`,
	]);
	expect(code, stderr).toBe(0);
	// Then an uninitialized provider cannot grant idle.
	expect(stdout.trim()).toBe("unknown");
});

test("the leaf accessor follows current evidence rather than caching its first reading", () => {
	// Given an independently changing engine-evidence provider.
	let evidence: "streaming" | "idle" | "unknown" = "unknown";
	const restore = bindStreamLiveness(() => evidence);
	try {
		// When the provider receives new positive evidence and then loses authority.
		for (const delivered of ["idle", "streaming", "unknown"] as const) {
			evidence = delivered;
			// Then each consumer call reads the provider's current value.
			expect(streamLiveness()).toBe(delivered);
		}
	} finally {
		restore();
	}
});
