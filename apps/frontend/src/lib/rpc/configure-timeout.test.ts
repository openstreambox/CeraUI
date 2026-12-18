import { expect, it } from "vitest";
import { rpcCallTimeoutMs } from "./rpc-timeouts";

it("lets a modem save outlast the FM350 attach profile write", () => {
	// The device ends the attach part 75 s after the save started. After it
	// come up to three 3 s reads, the dial wait (10 s) and its margin (2 s), a
	// module restart (10 s), the autoconnect release (3 s) and a 3 s read of
	// the modem's row.
	expect(rpcCallTimeoutMs("modems.configure")).toBeGreaterThanOrEqual(
		(75 + 3 * 3 + 10 + 2 + 10 + 3 + 3) * 1000,
	);
});
