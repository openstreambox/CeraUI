import { expect, spyOn, test } from "bun:test";
import { carryingTracker } from "../../modules/system/carrying.ts";
import { initCarrying } from "../../modules/system/carrying-runtime.ts";

test("only a restart whose predecessor left a marker starts the carrying hold", () => {
	const start = spyOn(carryingTracker, "start");
	initCarrying(true, true);
	initCarrying(true, false);
	expect(start).not.toHaveBeenCalled();
	// The previous process left no marker: it was neither carrying, checking
	// nor streaming at its last write, so there is no lost hold to stand in for.
	initCarrying(false, false);
	expect(start).not.toHaveBeenCalled();
	initCarrying(false, true);
	expect(start).toHaveBeenCalledTimes(1);
});
