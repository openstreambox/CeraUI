import { expect, spyOn, test } from "bun:test";
import { carryingTracker } from "../../modules/system/carrying.ts";
import { initCarrying } from "../../modules/system/carrying-runtime.ts";

test("only a restart starts the carrying hold", () => {
	const start = spyOn(carryingTracker, "start");
	initCarrying(true);
	expect(start).not.toHaveBeenCalled();
	initCarrying(false);
	expect(start).toHaveBeenCalledTimes(1);
});
