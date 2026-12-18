import { expect, it } from "vitest";
import { rpcCallTimeoutMs } from "./rpc-timeouts";

it("lets a modem save outlast the FM350 attach profile rewrite", () => {
	// The device ends the attach part 180 s after the save started. After it
	// come up to three 3 s reads, the dial wait (10 s) and its margin (2 s), and
	// a 3 s read of the modem's row.
	expect(rpcCallTimeoutMs("modems.configure")).toBeGreaterThanOrEqual(
		(180 + 3 * 3 + 10 + 2 + 3) * 1000,
	);
});
