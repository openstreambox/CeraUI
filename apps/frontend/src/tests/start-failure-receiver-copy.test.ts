import { describe, expect, it, vi } from "vitest";

vi.mock("@ceraui/i18n/svelte", () => ({
	m: {
		"live.startFailure.class.receiver_unreachable": () =>
			"The relay server or receiver didn't accept the stream.",
		"live.startFailure.class.engine_internal": () =>
			"The streaming engine hit an internal error.",
		"live.startFailure.next.tryAgain": () => "Try starting again.",
		"live.startFailure.next.restartBox": () => "Restart the box.",
	},
}));

import { startFailureMessage } from "../lib/streaming/start-failure-copy";

describe("a receiver that did not answer or refused", () => {
	it("is named as the receiver, with Try again, never Restart box", () => {
		const failure = {
			class: "receiver_unreachable",
			phase: "start-rpc",
			code: -32603,
			retriable: false,
		} as const;
		for (const repeated of [false, true]) {
			expect(startFailureMessage(failure, repeated, true)).toMatchObject({
				step: "tryAgain",
				message:
					"The relay server or receiver didn't accept the stream. Try starting again.",
			});
		}
	});
});
