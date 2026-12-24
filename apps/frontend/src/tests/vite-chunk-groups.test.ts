import { describe, expect, it } from "vitest";

import { chunkGroups } from "../../vite.config";
import { chunkFileName, MESSAGE_RUNTIME_CHUNK } from "../../vite.i18n";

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
		expect(chunkOf(`${i18n}/generated/locales/compiled/registry.js`)).toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
		const first = chunkGroups[0]?.name;
		if (typeof first !== "function") throw new TypeError("expected a function");
		expect(first(`${i18n}/src/paraglide/runtime.js`)).toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
	});

	it("leaves a language file to the bundler, which gives it a chunk of its own", () => {
		expect(chunkOf(`${i18n}/generated/locales/de.js`)).toBeNull();
	});

	it("keeps the registry, which names every language file, out of that chunk", () => {
		expect(chunkOf(`${i18n}/generated/registry.js`)).not.toBe(
			MESSAGE_RUNTIME_CHUNK,
		);
	});

	it.each([
		["jsqr/dist/jsQR.js", "vendor-qr-reader"],
		["gsap/index.js", "vendor-motion"],
	])(
		"keeps %s out of the vendor chunks the page starts with",
		(file, chunk) => {
			expect(chunkOf(`/repo/node_modules/${file}`)).toBe(chunk);
		},
	);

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

describe("chunk file names", () => {
	it("mark a language file, which the service worker's rules look for", () => {
		expect(
			chunkFileName({ facadeModuleId: `${i18n}/generated/locales/pt-BR.js` }),
		).toBe("assets/language-[name]-[hash].js");
	});

	it.each([
		undefined,
		null,
		`${i18n}/generated/registry.js`,
		`${i18n}/generated/locales/compiled/messages/pt-BR.js`,
		"/repo/apps/frontend/src/main/de.js",
	])("leave %s its own name", (facadeModuleId) => {
		expect(chunkFileName({ facadeModuleId })).toBe("assets/[name]-[hash].js");
	});
});
