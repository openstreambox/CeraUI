import { NAMESPACES } from "@ceraui/i18n/svelte";
import { describe, expect, it } from "vitest";

import { BOOT_NAMESPACES } from "$lib/i18n/namespace-activation";
import { SHARED_NAMESPACES } from "../../../../packages/i18n/scripts/generate-registry";
import { chunkGroups } from "../../vite.config";
import { MESSAGE_RUNTIME_CHUNK } from "../../vite.i18n";

/** The chunk of the first group that takes the module, as the bundler picks it. */
function chunkOf(id: string): string | null {
	for (const { name } of chunkGroups) {
		if (typeof name === "string") return null;
		const chunk = name(id);
		if (chunk !== null) return chunk;
	}
	return null;
}

const i18n = "/repo/packages/i18n";

describe("chunk groups", () => {
	it("gives what every message imports a chunk of its own, ahead of the others", () => {
		expect(chunkOf(`${i18n}/src/paraglide/runtime.js`)).toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
		expect(chunkOf("\0ceraui:plain-message")).toBe(MESSAGE_RUNTIME_CHUNK);
		const first = chunkGroups[0]?.name;
		if (typeof first !== "function") throw new TypeError("expected a function");
		expect(first(`${i18n}/src/paraglide/runtime.js`)).toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
	});

	it("keeps the registry, which names every namespace file, out of that chunk", () => {
		expect(chunkOf(`${i18n}/generated/registry.js`)).not.toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
	});

	it("takes the framework before a chunk that imports it can", () => {
		const second = chunkGroups[1]?.name;
		if (typeof second !== "function")
			throw new TypeError("expected a function");
		expect(second("/repo/node_modules/svelte/src/index-client.js")).toBe(
			"vendor-core",
		);
		expect(
			second("/repo/node_modules/@tanstack/svelte-virtual/dist/index.js"),
		).toBeNull();
	});
});

describe("namespaces that load as one module", () => {
	it("leave few files to fetch before mount", () => {
		// The bundle report counts the scripts index.html names, not these.
		const own = BOOT_NAMESPACES.filter((ns) => !SHARED_NAMESPACES.includes(ns));
		expect(own.length).toBeLessThanOrEqual(6);
	});

	it("are all awaited before mount", () => {
		const boot = new Set<string>(BOOT_NAMESPACES);
		expect(SHARED_NAMESPACES.filter((ns) => !boot.has(ns))).toEqual([]);
	});

	it("leave the large namespaces a file each, so other copy does not change them", () => {
		const own = NAMESPACES.filter((ns) => !SHARED_NAMESPACES.includes(ns));
		expect(own).toEqual(
			expect.arrayContaining(["live", "network", "notifications", "settings"]),
		);
	});
});
