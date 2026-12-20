import { expect, spyOn, test } from "bun:test";
import { carryingTracker } from "../../modules/system/carrying.ts";
import { initCarrying } from "../../modules/system/carrying-runtime.ts";

test("only a restart without the predecessor's idle proof starts the carrying hold", () => {
	const start = spyOn(carryingTracker, "start");
	initCarrying(true, true);
	initCarrying(true, false);
	expect(start).not.toHaveBeenCalled();
	// The previous process measured its clients idle and left no marker: there
	// is no lost hold to stand in for.
	initCarrying(false, true);
	expect(start).not.toHaveBeenCalled();
	initCarrying(false, false);
	expect(start).toHaveBeenCalledTimes(1);
});
