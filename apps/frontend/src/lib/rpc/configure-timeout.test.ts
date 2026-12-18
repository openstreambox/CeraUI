import { expect, it } from "vitest";
import { rpcCallTimeoutMs } from "./rpc-timeouts";

it("lets a modem save outlast the FM350 attach profile rewrite", () => {
	// Disable, low power, the APN and two enable attempts (15 + 15 + 20 + 2 * 30 s),
	// the registration wait (20 s), the dial wait (10 s) and the ordinary save (15 s).
	expect(rpcCallTimeoutMs("modems.configure")).toBeGreaterThanOrEqual(
		(15 + 15 + 20 + 2 * 30 + 20 + 10 + 15) * 1000,
	);
});
