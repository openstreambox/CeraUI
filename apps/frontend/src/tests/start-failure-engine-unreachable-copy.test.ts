import { describe, expect, it } from "vitest";

import {
	ENGINE_UNREACHABLE,
	startFailureMessage,
} from "../lib/streaming/start-failure-copy";

const refused = {
	class: "engine_unavailable",
	phase: "connect",
	code: ENGINE_UNREACHABLE,
	retriable: true,
} as const;

describe("a Start refused while the engine is not answering", () => {
	it.each([
		[false, true],
		[true, true],
		[false, false],
	])(
		"says the device keeps checking, with no retry claim and no button (repeated=%s, admitted=%s)",
		(repeated, admitted) => {
			expect(
				startFailureMessage(refused, repeated, admitted, "Stop it first."),
			).toEqual({
				step: undefined,
				message:
					"The streaming engine isn't answering right now. The device keeps checking it. Start again once it's back.",
			});
		},
	);

	it("leaves a launch that could not reach the engine with Try again", () => {
		expect(
			startFailureMessage({ ...refused, code: "connect_failed" }, false, true)
				.step,
		).toBe("tryAgain");
	});
});
