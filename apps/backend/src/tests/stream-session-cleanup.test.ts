import { expect, test } from "bun:test";

import type { StopFacts } from "../modules/streaming/authority-stop.ts";
import { createSessionCleanup } from "../modules/streaming/stream-session-cleanup.ts";
import type { StreamSessionOrchestratorDeps } from "../modules/streaming/stream-session-orchestrator.ts";

test("a second Stop under the same facts is not released by the first one's proof", async () => {
	const answers = [
		Promise.withResolvers<void>(),
		Promise.withResolvers<void>(),
	];
	let stops = 0;
	const cleanup = createSessionCleanup(
		{
			stopRuntime: () => answers[stops++]?.promise,
		} as unknown as StreamSessionOrchestratorDeps,
		{ schedule: () => 0, cancel: () => {}, deadlineMs: 1_000 },
	);
	const facts = {} as StopFacts;

	const first = cleanup.run(1, { request: { facts } });
	answers[0]?.resolve();
	await first;
	expect(cleanup.releasedUnder(facts)).toBe(true);

	cleanup.forgetRelease(facts);
	expect(cleanup.releasedUnder(facts)).toBe(false);
	const second = cleanup.run(1, { request: { facts } });
	answers[1]?.reject(new Error("stop_timeout"));
	await expect(second).rejects.toThrow("stop_timeout");
	expect(cleanup.releasedUnder(facts)).toBe(false);
});
