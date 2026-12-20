import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

// What the previous backend left in /run, set up before the marker owner
// loads: it records the marker's presence when its module is first imported.
const scenario = process.env.CARRYING_IDLE_PROOF_CASE ?? "";
const env = (name: string): string => {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
};
const claim = env("CERALIVE_CARRYING_BOOT_CLAIM");
const proof = env("CERALIVE_CARRYING_IDLE_PROOF");
const marker = env("CERALIVE_STREAMING_MARKER");
if (scenario !== "first-start") writeFileSync(claim, "");
if (["first-start", "proof", "proof-and-marker"].includes(scenario))
	writeFileSync(proof, "");
if (scenario === "proof-and-marker") writeFileSync(marker, "carrying\n");
if (scenario === "proof-not-a-file") mkdirSync(proof);
const expectHold = !["first-start", "proof"].includes(scenario);

test(`initCarrying() with its own defaults: ${scenario}`, async () => {
	expect(scenario).not.toBe("");
	const { carryingTracker } = await import("../../modules/system/carrying.ts");
	const { initCarrying } = await import(
		"../../modules/system/carrying-runtime.ts"
	);
	const start = spyOn(carryingTracker, "start");
	initCarrying();
	expect(start).toHaveBeenCalledTimes(expectHold ? 1 : 0);
	// Every start consumes the proof: it speaks for the process that wrote it.
	if (scenario !== "proof-not-a-file") expect(existsSync(proof)).toBe(false);
});
