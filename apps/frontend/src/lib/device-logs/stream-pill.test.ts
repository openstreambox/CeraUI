import { describe, expect, it } from "vitest";

import { streamPillState } from "./stream-pill";

describe("streamPillState", () => {
	it("is idle when nothing streams and the connection is fresh", () => {
		expect(streamPillState(false, false, false)).toBe("idle");
	});

	it("is live while streaming on a fresh connection", () => {
		expect(streamPillState(true, false, false)).toBe("live");
	});

	it("is offline when the connection is stale, even while streaming", () => {
		expect(streamPillState(true, true, false)).toBe("offline");
		expect(streamPillState(false, true, false)).toBe("offline");
	});

	it("is unconfirmed, not idle, while the device cannot confirm the stream ended", () => {
		expect(streamPillState(false, false, true)).toBe("unconfirmed");
		expect(streamPillState(true, false, true)).toBe("live");
		expect(streamPillState(false, true, true)).toBe("offline");
	});
});
