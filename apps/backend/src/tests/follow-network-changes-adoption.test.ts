import { expect, spyOn, test } from "bun:test";
import * as srtla from "../modules/streaming/srtla.ts";
import {
	followNetworkChanges,
	stopFollowingNetworkChanges,
} from "../modules/streaming/streamloop/session.ts";

// Restoration follows the networks without Start's sender adoption check: the
// check's automatic restart would relaunch from the saved settings, not from
// the snapshot the stream was restored with.
test("only Start checks that the sender adopts each published link list", () => {
	const observe = spyOn(srtla, "observeSenderReload");
	try {
		followNetworkChanges("203.0.113.7", 41);
		expect(observe).not.toHaveBeenCalled();
		stopFollowingNetworkChanges(41);

		followNetworkChanges("203.0.113.7", 42, { checkAdoption: true });
		expect(observe).toHaveBeenCalledTimes(1);
		stopFollowingNetworkChanges(42);
	} finally {
		observe.mockRestore();
	}
});
