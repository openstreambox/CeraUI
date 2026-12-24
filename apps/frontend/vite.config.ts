import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { persistPlugin } from "svelte-persistent-runes/plugins";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

import { BUILD_BRAND } from "./brand.config.ts";
import { generateUniqueVersion, pwaConfig } from "./pwa.config.ts";
import {
	catalogOverlayPlugin,
	localeFilesPlugin,
	STAGED_PARAGLIDE_PROJECT,
} from "./vite.catalog-overlay.ts";
import {
	chunkFileName,
	devOnlyI18nNamespacePlugin,
	isMessageRuntime,
	MESSAGE_RUNTIME_CHUNK,
	PARAGLIDE_OUTDIR,
	PARAGLIDE_STRATEGY,
} from "./vite.i18n.ts";
import { languagePreloadPlugin } from "./vite.language-preload.ts";
import { PERSIST_RUNTIME_ALIAS } from "./vite.persist.ts";
import {
	SPA_SOURCEMAP_OUT_DIR,
	spaSourcemapRelocationPlugin,
} from "./vite.sourcemaps.ts";
import { VARIANTS_ALIAS } from "./vite.variants.ts";
import {
	buildDevicePreview,
	buildDeviceProxy,
	previewUpgradeGuard,
} from "./vite-preview-routing.ts";

export {
	applyPreviewWebSocketRoute,
	DEVICE_WS_PROXY_CONTEXT,
	resolvePreviewWebSocketRoute,
} from "./vite-preview-routing.ts";

// Get __dirname equivalent for ES modules
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The packaged SPA tree, and the NON-packaged sibling its sourcemaps are moved to.
const SPA_OUT_DIR = path.resolve(__dirname, "../../dist/public");
const SPA_MAP_DIR = path.resolve(
	__dirname,
	"../../dist",
	SPA_SOURCEMAP_OUT_DIR,
);

function buildDeviceServer(env: Record<string, string>) {
	const proxy = buildDeviceProxy(env, false);
	if (!env.VITE_DEVICE_HOST) return { proxy };
	return {
		host: "0.0.0.0",
		hmr: {
			protocol: "ws",
			host: "localhost",
			port: 24678,
			clientPort: 24678,
		},
		proxy,
	};
}

/** Chunk name for modules with a fixed home; `null` leaves the module to the next group. */
export function namedChunk(id: string): string | null {
	if (isMessageRuntime(id)) return MESSAGE_RUNTIME_CHUNK;

	if (id.endsWith("/packages/rpc/src/schemas/logs.schema.ts")) {
		return "device-log-contract";
	}

	// Vendor chunks for external dependencies
	if (id.includes("node_modules")) {
		// The eSIM image decoder is requested only after choosing a QR image.
		// Keep it out of the vendor group loaded during startup.
		if (id.includes("/jsqr/")) return "vendor-qr-reader";

		// The bond animation starts with a stream, so its library waits until then.
		if (id.includes("/gsap/")) return "vendor-motion";

		// Only the lazy Raw logs list uses the virtualizer; matching "svelte" below would put it on the initial route.
		if (
			/\/node_modules\/@tanstack\/(?:svelte-virtual|virtual-core)\//.test(id)
		) {
			return "raw-logs-virtualizer";
		}

		// Core Svelte framework (largest)
		if (id.includes("svelte") || id.includes("@internationalized/date")) {
			return "vendor-core";
		}

		// UI component libraries
		if (
			id.includes("bits-ui") ||
			id.includes("svelte-sonner") ||
			id.includes("vaul-svelte") ||
			id.includes("mode-watcher")
		) {
			return "vendor-ui";
		}

		// Utility libraries
		if (
			id.includes("clsx") ||
			id.includes("tailwind-merge") ||
			id.includes("tailwind-variants") ||
			id.includes("qrcode") ||
			id.includes("svelte-persistent-runes")
		) {
			return "vendor-utils";
		}

		// Image and file processing
		if (id.includes("html-to-image") || id.includes("@zip.js/zip.js")) {
			return "vendor-media";
		}

		// Other vendor dependencies
		return "vendor-misc";
	}

	// Feature-based chunks for our code
	if (id.includes("/components/streaming/")) {
		return "streaming";
	}

	// Dev-only components are already pruned by import.meta.env.DEV.
	// Naming a manual chunk for them also captures their shared
	// dependencies, fusing production views into one large chunk.
	// Keep natural boundaries for the remaining application code.

	// TEMPORARILY DISABLED: Testing if this causes the "Cannot access 'ye' before initialization" error
	// if (id.includes('/components/ui/')) {
	// 	return 'ui-components';
	// }

	// Default: the `app` group below, or natural chunk boundaries
	return null;
}

const onlyChunk = (chunk: string) => (id: string) =>
	namedChunk(id) === chunk ? chunk : null;

/**
 * The first matching group takes a module together with everything it imports,
 * so what many chunks share comes first. Behind another group it would end up
 * inside that chunk, and every chunk importing it would get a new file name
 * whenever unrelated code in there changes.
 *
 * `app` collects what the entry reaches and at least one lazy dialog or view
 * imports as well. Without it each such set of importers gets a chunk of its
 * own, about 60 files of a few kB. A browser that fetches them one after the
 * other needs a round trip for each, which on a weak link takes far longer than
 * the bytes.
 */
export const chunkGroups = [
	{ name: onlyChunk(MESSAGE_RUNTIME_CHUNK) },
	{ name: onlyChunk("vendor-core") },
	{ name: namedChunk },
	{ name: "app", tags: ["$initial" as const], minShareCount: 2 },
];

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
	// Power-user device-proxy env (VITE_DEVICE_*). Read from the frontend app
	// dir to match .env.local.example; also picks up shell-exported VITE_* vars.
	const deviceEnv = loadEnv(mode, __dirname, "VITE_");
	const deviceServer = buildDeviceServer(deviceEnv);
	const devicePreview = buildDevicePreview(
		deviceEnv,
		process.env.CI === "true",
	);
	// One build identity for the page and its backend: the package build derives
	// CERAUI_BUILD_ID from its source and stamps it beside this bundle, and dev
	// and the e2e stack pass one to both processes. Without it a build stays unique.
	const VERSION =
		loadEnv(mode, path.resolve(__dirname, "../.."), "CERAUI_BUILD_ID")
			.CERAUI_BUILD_ID || generateUniqueVersion();

	return {
		// Load .env from monorepo root for unified configuration
		envDir: path.resolve(__dirname, "../.."),
		plugins: [
			previewUpgradeGuard(),
			catalogOverlayPlugin(),
			localeFilesPlugin(),
			// `cleanOutdir: false` because `bun run generate:i18n` is the
			// authoritative compile and runs first in every script chain; a plugin
			// instance that wiped the outdir could race the federation build.
			paraglideVitePlugin({
				project: STAGED_PARAGLIDE_PROJECT,
				outdir: PARAGLIDE_OUTDIR,
				outputStructure: "message-modules",
				cleanOutdir: false,
				strategy: [...PARAGLIDE_STRATEGY],
			}),
			devOnlyI18nNamespacePlugin(mode === "production"),
			persistPlugin(),
			tailwindcss(),
			svelte({
				compilerOptions: {
					hmr: mode !== "production",
					// Enhanced debugging options for Svelte 5
					dev: mode !== "production",
				},
				inspector: {
					showToggleButton: "always",
					toggleButtonPos: "bottom-right",
					// Enhanced inspector settings for better debugging
					holdMode: true,
				},
			}),
			languagePreloadPlugin(),
			VitePWA(pwaConfig),
			spaSourcemapRelocationPlugin({
				outDir: SPA_OUT_DIR,
				mapDir: SPA_MAP_DIR,
				enabled: mode === "production",
			}),
		],
		define: {
			__DEVICE_AUDIO_DELAY__: "true",
			__APP_VERSION__: JSON.stringify(VERSION),
			__BRAND_CONFIG__: JSON.stringify({
				siteName: BUILD_BRAND.siteName,
				description: BUILD_BRAND.description,
				deviceName: BUILD_BRAND.deviceName,
			}),
		},
		publicDir: "./src/assets",
		build: {
			// Build frontend to root dist/public/ folder using absolute path
			outDir: SPA_OUT_DIR,
			emptyOutDir: true,
			// Production maps are `hidden` (emitted, no sourceMappingURL comment) and
			// relocated out of the packaged tree by the plugin above; dev stays inline.
			sourcemap: mode === "production" ? "hidden" : "inline",
			// Bundle splitting optimization to reduce main chunk size
			rollupOptions: {
				output: {
					chunkFileNames: chunkFileName,
					codeSplitting: {
						groups: chunkGroups,
					},
				},
			},
			// Vite's raw-size notice fails the build: scripts/ci/build-warnings-gate.mjs
			// rejects "chunks are larger" output. The gzip initial-route,
			// largest-chunk, precache, and aggregate budgets are enforced by
			// scripts/ci/bundle-report.mjs. The largest raw chunk is `app`, about
			// 721 kB on 2026-12-24; the largest language file is 587 kB.
			chunkSizeWarningLimit: 800,
		},
		resolve: {
			// Array form, not the object map: object aliases are PREFIX matches, and
			// the persist entry has to be exact (see `vite.persist.ts`).
			alias: [
				PERSIST_RUNTIME_ALIAS,
				VARIANTS_ALIAS,
				{ find: "$lib", replacement: path.resolve("./src/lib") },
				{ find: "$main", replacement: path.resolve("./src/main") },
			],
		},
		// Enhanced development server configuration
		server: {
			port: Number(process.env.E2E_PORT ?? 6173),
			// An explicit device enables the WebSocket proxy and remote HMR setup.
			...deviceServer,
			// Configure source map ignore list for better debugging
			sourcemapIgnoreList(sourcePath) {
				return (
					sourcePath.includes("node_modules") &&
					!sourcePath.includes("@sveltejs")
				);
			},
		},
		preview: {
			...devicePreview,
		},
		// Enhanced CSS development source maps (experimental feature)
		css: {
			devSourcemap: true,
		},
		// Development-specific optimizations
		...(mode !== "production" && {
			// Enhanced dependency optimization for debugging
			optimizeDeps: {
				include: [
					// Pre-bundle these for consistent debugging experience
					// Add any frequently used dependencies here
				],
				exclude: [
					// Keep these as separate modules for better debugging
					"@sveltejs/vite-plugin-svelte",
				],
			},
		}),
	};
});
