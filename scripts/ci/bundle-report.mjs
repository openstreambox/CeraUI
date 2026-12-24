#!/usr/bin/env bun
// Bundle-delta gate for the built SPA and the federation bundles.
//
// Every budget is RELATIVE to a measured baseline. Initial-route and
// single-chunk budgets retain the pre-migration baseline captured at commit
// 2b9051b8 (plan todo 19), archived repo-locally under
// `test-results/premigration-build/`. The aggregate baselines include the
// accepted feature footprints documented below. Absolute ceilings are a SECOND
// constraint, not a replacement: a budget is the SMALLER of the two — which is
// how a re-derived baseline stays bounded rather than reissuing its full ratio.
//
// BASELINE (gzip level 9 under Bun — Bun's zlib and Node's differ by ~0.3%, so
// the baseline is Bun's, matching CI). Reproduce with:
//   bun scripts/ci/bundle-report.mjs --dist test-results/premigration-build/public
//
// Raising a number here is NOT the default response to a breach. An accepted
// feature-footprint rebaseline must preserve the displaced measurement, cite an
// open debt entry, and retain bounded headroom so subsequent growth still fails.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { assertFederationAssetSet, discoverFederationAssets } from '../federation-assets.ts';

const KIB = 1024;

const SPA_BASELINE = {
	// ONE FILE PER LANGUAGE, measured 2026-12-24 with Bun 1.4.5: total 1,694,766 B,
	// precache 1,089,689 B. The total grew by about 61 KiB because each of the ten
	// files carries its own keys, but a page loads one of them, and the service
	// worker stores English only. The precache baseline falls by 40%. Both absolute
	// headrooms return to their original 16 KiB: the later raises paid for copy that
	// every page loaded in ten languages. `firstOpenGzip` is new and is the figure a
	// phone pays: the initial route plus the largest language file. The displaced
	// 1,608,461/1,809,184 B baselines stay below. Tracked by
	// TD-spa-i18n-catalog-size (still open for the total).
	// ACCEPTED footprint, measured 2026-11-30 on the composed train build with
	// Bun 1.4.5: total 1,608,461 B, precache 1,809,184 B, over the 2026-11-25
	// ceilings (1,585,569/1,786,257 B) by 22,892/22,927 B. The growth is this
	// train's new features (client uplink control, the calm radio health view,
	// Devices in Settings, the FM350 identity re-check, the encoder resolution
	// save, honest receiver copy, the Live page and link-row passes) and their
	// catalog keys in ten locales, on top of growth the previous headroom already
	// absorbed. The aggregate baselines move to that measurement; both 34 KiB
	// absolute headrooms, the ratio and all route/chunk/federation limits are
	// unchanged (largest chunk 295.0 KiB, initial route 494.7 KiB). The displaced
	// 1,550,753/1,751,441 B baselines stay below. Tracked by
	// TD-spa-i18n-catalog-size (still open).
	// ACCEPTED footprint, measured 2026-11-25 on the composed train build with
	// Bun 1.4.5: total 1,550,753 B, precache 1,751,441 B, over the 2026-11-21
	// ceilings (1,543,610/1,744,238 B) by 7,143/7,203 B. Growth over the
	// 2026-11-21 baselines is 41,959/42,019 B, mostly the Devices view (USB port
	// tree, about 30.5 KiB). The aggregate baselines move to that measurement;
	// both 32 KiB absolute headrooms, the ratio and all route/chunk/federation
	// limits are unchanged (largest chunk 273.5 KiB, initial route 477.3 KiB).
	// The displaced 1,508,794/1,709,422 B baselines stay below. Tracked by
	// TD-spa-i18n-catalog-size (still open).
	// ACCEPTED footprint, measured 2026-11-21 on the composed train 2 build with
	// Bun 1.4.4: total 1,508,794 B, precache 1,709,422 B, over the 2026-11-20
	// ceilings (1,500,625/1,701,271 B) by 8,169/8,151 B. Growth over the
	// 2026-11-20 baselines is 40,937/40,919 B, mostly 123 new catalog keys in ten
	// locales (power warnings, Remote access, network checkpoints). The aggregate
	// baselines move to that measurement; both 32 KiB absolute headrooms, the
	// ratio and all route/chunk/federation limits are unchanged (largest chunk
	// 263.1 KiB, initial route 456.7 KiB). The displaced 1,467,857/1,668,503 B
	// baselines stay below. Tracked by TD-spa-i18n-catalog-size (still open).
	// ACCEPTED footprint, measured 2026-11-20 on the composed train with Bun
	// 1.4.4: total 1,467,857 B, precache 1,668,503 B, over the 2026-11-16
	// ceilings (1,326,428/1,526,160 B) by 141,429/142,343 B. The aggregate
	// baselines move to that measurement; both 32 KiB absolute headrooms, the
	// ratio and all route/chunk/federation limits are unchanged (largest chunk
	// 259.3 KiB, initial route 452.1 KiB). The displaced 1,293,660/1,493,392 B
	// baselines stay below. Tracked by TD-spa-i18n-catalog-size (still open).
	// ACCEPTED footprint, measured 2026-11-10 with Bun 1.4.3: total 1,293,660 B,
	// precache 1,493,392 B, versus displaced 1,235,713/1,435,424 B. Existing
	// operator surfaces and ten-locale catalogs exceed the old ceilings by
	// 41,563/41,584 B. Lazy dialogs already split code; further lazy loading
	// cannot reduce aggregate or precache bytes. Catalog restructuring needs
	// locale/offline parity work under TD-spa-i18n-catalog-size (still open).
	// Accept this measured footprint, retaining both 16 KiB absolute headrooms
	// and all route/chunk limits rather than deleting copy or dropping locales.
	// ACCEPTED, TRACKED REGRESSION — kernel update UI, measured 2026-10-28.
	// Main 64c69d97: 1,229,723/1,429,441 B total/precache; c000188d:
	// 1,235,713/1,435,424 B (+5,990/+5,983 B). Nineteen operator keys x
	// ten locales add 4,215 B to settings; the dialog is already lazy.
	// Rebaseline to the measured footprint under TD-spa-i18n-catalog-size
	// (still open), retaining 1,213,588/1,413,236 B below. Both 16 KiB
	// headrooms, ratios, route/chunk/federation and Workbox limits stay fixed.
	// ACCEPTED, TRACKED REGRESSION — artwork-only rebaseline on 2026-10-20.
	// v2026.10.0 replaces 4,192 B of precached artwork with 62,942 B:
	// exactly +58,750 B, not the build's full precache delta. Preserve the
	// displaced 1,354,486 B measurement below and the 16 KiB absolute headroom.
	// TD-brand-assets-precache-size stays open. Total SPA, route, chunk,
	// federation and Workbox per-file ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-10-13 for the integrated
	// update-system operator surface. Ten-locale refusal/recovery copy retains
	// Paraglide's per-message x 10-locale expansion (TD-spa-i18n-catalog-size,
	// open), alongside the current-link Updates/Live evidence controls.
	// Measured lane deltas (total/precache): I18N +0.4/+0.3 KiB (rounded);
	// FRONT2 first breaches the old budgets by 2,561/2,563 B; C2 adds
	// 2,997/2,999 B, C3 120/118 B, FRONT3 369/372 B, A3 1,398/1,400 B,
	// remaining picks 977/975 B, integration -41/-44 B. A6/P4 change no SPA
	// source; F4's additive refusal key and Stop controls add 367/371 B.
	// Final measurements: 1,213,588/1,354,486 B, over the previous budgets
	// by exactly 8,748/8,754 B. The displaced 1,188,456/1,329,348 B baselines
	// remain below: +25,132/+25,138 B accepted footprint, not resolved debt.
	// Both 16 KiB absolute headrooms, initial-route, single-chunk and federation
	// ceilings are unchanged; further growth remains bounded.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-25 for the Todo 41
	// Updates dialog rebuild, app-wide orchestrator badge and Go Live refusal
	// band. The dialog remains a lazy chunk (10.5 KiB gzip, off the initial route);
	// ten-locale operator copy and the new surfaces increased total SPA gzip by
	// 42,142 B (+3.7%) and precache gzip by 42,167 B (+3.3%) over the displaced
	// 1,146,314 B / 1,287,181 B baselines. TD-spa-i18n-catalog-size stays open;
	// both displaced measurements are retained below. The 16 KiB absolute
	// headroom, initial-route and single-chunk ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-23 for the
	// capture-failover-resilience operator surface (6 notice + 21 UI keys across
	// all 10 locales). Fresh origin/main still passed; this branch exceeded the
	// existing aggregate and precache budgets by 8,925 B and 11,139 B. See
	// TD-spa-i18n-catalog-size for the measured deltas and reduction path.
	// The 2026-09-04 measurements remain in SPA_DISPLACED_BASELINES; the 16 KiB
	// absolute headroom, initial-route and single-chunk ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-04 on the media-island
	// branch, and the SAME root cause as the 2026-09-01 step it displaces. The
	// PiP/PbP composition surface adds twenty operator-facing message keys x 10
	// locales, measured at 6,688 B aggregate and 6,759 B precache — 96% of it
	// Paraglide's per-message x 10-locale expansion, not code. The tree was
	// already at 99.5% of the aggregate ceiling and 99.8% of the precache one, so
	// any feature carrying operator copy breached them; trimming this surface's
	// prose first recovered 941 B and could not close the gap.
	//
	// Authorised by TD-spa-i18n-catalog-size (open). Every displaced measurement
	// is preserved below and reported on every run; the initial-route and
	// single-chunk ceilings are NOT widened. Both aggregates now carry a SECOND,
	// absolute ceiling so a re-derivation cannot hand back a fresh 12% to spend
	// silently — precache gained one here for the reason totalGzip already had.
	totalGzip: 1_694_766,
	initialRouteGzip: 497_196,
	largestChunkGzip: 461_577,
	precacheGzip: 1_089_689,
	firstOpenGzip: 589_362,
};

// Requests, not bytes: browsers that fetch the files of a page one after the
// other pay a round trip for each, so a route within its byte budget can still
// take many seconds on a weak link. 70 files were 10 after grouping
// (`chunkGroups` in apps/frontend/vite.config.ts); the limit leaves room for a
// few more named chunks, not for the small shared ones to come back.
// Only scripts named in index.html are counted; one language file comes on top.
const INITIAL_ROUTE_FILES = 16;

// The aggregate's binding constraint. A ratio applied to a freshly re-derived
// baseline would release ~118 KiB of unearned headroom — 27x the growth that
// forced the re-derivation — so the total is capped absolutely instead. Sized
// from the measured ~500 B gzip that one operator-facing message key costs
// across 10 locales: roughly 32 further keys, comfortably clear of the 43 B of
// build nondeterminism observed between this measurement and CI's own, and far
// too small to absorb another feature-scale surface.
// Additional accepted aggregate debt, 2026-11-16: 16 KiB per ceiling.
// Original 16 KiB sizing stays recorded above; baselines and route/chunk limits
// are unchanged. Track reduction in TD-spa-i18n-catalog-size. #662 adds an
// approved 2 KiB to both absolute ceilings (TD-spa-i18n-catalog-size); #784
// adds 2 more, #806 1 more, #424/#425 10 more, and #453 with #433, #440 and
// #373 27 more. Back to 16 KiB on 2026-12-24, when the catalog became one file per
// language and both baselines were measured again.
const SPA_TOTAL_ABSOLUTE_HEADROOM = 16 * KIB;

// The precache aggregate's binding constraint, added 2026-09-04 for exactly the
// reason the total has one: re-deriving it under the 1.12 ratio alone would
// release ~135 KiB of unearned headroom, 20x the growth that forced the
// re-derivation. Same sizing as the total — roughly 32 further message keys,
// plus #662's approved 2 KiB, #784's 2 KiB, #806's 1 KiB, #424/#425's 10 KiB and
// 27 KiB for #453 with #433, #440 and #373. Back to 16 KiB together with the total.
const SPA_PRECACHE_ABSOLUTE_HEADROOM = 16 * KIB;

// What a first visit downloads before anything shows, in the largest language.
const SPA_FIRST_OPEN_ABSOLUTE_HEADROOM = 32 * KIB;

// The baselines a tracked, accepted regression displaced, newest last. Kept so a
// budget above can never read as "the size it has always been", and re-stated on
// every run so each accepted step stays visible instead of living in a comment.
const SPA_DISPLACED_BASELINES = {
	totalGzip: [
		{ bytes: 762_410, label: 'pre-Phase-C', debt: 'TD-modem-phase-c-spa-size' },
		{ bytes: 982_392, label: 'Phase-C', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_103_680, label: 'pre-composition', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_121_005, label: 'pre-capture-failover', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_146_314, label: 'pre-update-orchestrator', debt: 'TD-spa-i18n-catalog-size' },
		{
			bytes: 1_188_456,
			label: 'pre-integrated-update-system',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_213_588,
			label: 'pre-kernel-update-ui',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{ bytes: 1_235_713, label: 'kernel-update-ui', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_293_660, label: 'footprint-2026-11-10', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_467_857, label: 'footprint-2026-11-20', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_508_794, label: 'footprint-2026-11-21', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_550_753, label: 'footprint-2026-11-25', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_608_461, label: 'footprint-2026-11-30', debt: 'TD-spa-i18n-catalog-size' },
	],
	precacheGzip: [
		{ bytes: 903_286, label: 'pre-Phase-C', debt: 'TD-modem-phase-c-spa-size' },
		{
			bytes: 1_123_271,
			label: 'pre-composition / pre-experience-stability',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_261_883,
			label: 'parallel media-island measurement',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_259_658,
			label: 'pre-capture-failover',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_287_181,
			label: 'pre-update-orchestrator',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_329_348,
			label: 'pre-integrated-update-system',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_354_486,
			label: 'pre-brand-assets-v2026.10.0',
			debt: 'TD-brand-assets-precache-size',
		},
		{
			bytes: 1_413_236,
			label: 'pre-kernel-update-ui',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{ bytes: 1_435_424, label: 'kernel-update-ui', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_493_392, label: 'footprint-2026-11-10', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_668_503, label: 'footprint-2026-11-20', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_709_422, label: 'footprint-2026-11-21', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_751_441, label: 'footprint-2026-11-25', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_809_184, label: 'footprint-2026-11-30', debt: 'TD-spa-i18n-catalog-size' },
	],
};

// Per-file, keyed on the emitted federation filename. Entry names are stable;
// shared chunks are hashed, so they are matched on the pre-hash stem. Captured by
// building `bun run build:federation` in a worktree at the baseline commit.
//
// `toast-host.js` carries the static catalog for all three dialogs. Federation
// uses isolated locale-modules plus full output minification. No catalog bytes
// are moved into extra chunks to evade a per-file cap.
const FEDERATION_BASELINE = {
	// Re-measured 2026-11-28 on the composed f3411dfc build with Bun 1.4.5:
	// toast-host 229,983 B (386 keys; 799,524 B on the same tree without the
	// key-scoped catalog) and frontend.css 26,924 B (identical with and without
	// it). The growth since 2026-11-21 is dialog copy and styles merged since then,
	// not a catalog regression. Both baselines move to those measurements with
	// their allowances unchanged (8 KiB and 10%); the displaced 212,698 B and
	// 24,087 B stay in the report under TD-federation-dialog-footprint. These
	// budgets bound what a host downloads and parses for the hosted dialogs. They
	// are not a device storage limit; package and image size are checked elsewhere.
	//
	// Measured 2026-11-21 on 4b042965 with Bun 1.4.4 once the federation
	// build ships only the message keys its bundles name or declare for computed
	// lookups, plus producer wire keys in the families they read
	// (`apps/frontend/vite.federation-catalog.ts`): 324 of the 2,696 keys in the
	// registered namespaces, all ten locales. The
	// same tree measured 719,011 B before, 30,468 B over the 688,543 B ceiling.
	// The 8 KiB headroom stays, so roughly 20 further keys fit before it fails.
	// The displaced 680,351 B baseline (85d2b20a, 2026-11-09) is kept below.
	'toast-host.js': 229_983,
	'server.js': 26_645,
	'frontend.css': 26_924,
	'encoder.js': 22_713,
	'audio.js': 7_753,
	'InfoPopover.js': 6_104,
	'input.js': 3_845,
	// Shared by Audio and Encoder since before main 0e16840e; not a catalog split.
	// Measured with the compact federation output (all other ceilings unchanged).
	'sources-view-model.js': 603,
};

const FEDERATION_ABSOLUTE_HEADROOM = {
	'toast-host.js': 8 * KIB,
	'audio.js': 128,
};

// The baselines a tracked, approved debt retired. Kept so the budget above can
// never read as "the size it has always been", and reported on every run so the
// accepted regression stays visible instead of living only in a comment.
// Displaced toast-host baseline (2026-08-15): 613,463 B gzip.

const FEDERATION_PREMIGRATION_BASELINE = {
	'toast-host.js': {
		bytes: 223_579,
		label: 'pre-migration',
		debt: 'TD-federation-i18n-catalog-size',
	},
};

// e3f17c2a's measurements and their 10% ceilings were exceeded before this
// dependency refresh. Keep both visible after enabling the publication gate.
// The 2026-11-09 toast-host baseline is displaced by the key-scoped catalog,
// and the 2026-11-21 toast-host and frontend.css baselines by the 2026-11-28
// measurement.
const FEDERATION_DISPLACED_BASELINES = {
	'toast-host.js': [
		{
			bytes: 613_463,
			label: '2026-08-15',
			debt: 'TD-federation-i18n-catalog-size',
		},
		{
			bytes: 680_351,
			label: '2026-11-09 full-namespace catalog',
			debt: 'TD-federation-i18n-catalog-size',
		},
		{
			bytes: 212_698,
			label: '2026-11-21 key-scoped catalog',
			debt: 'TD-federation-dialog-footprint',
		},
	],
	'frontend.css': [
		{
			bytes: 24_087,
			label: '2026-11-21',
			debt: 'TD-federation-dialog-footprint',
		},
	],
	'audio.js': [
		{
			bytes: 7_009,
			label: '2026-08-15',
			debt: 'TD-federation-i18n-catalog-size',
		},
	],
};

const budget = (baseline, ratio, absolute) =>
	Math.floor(
		absolute === undefined ? baseline * ratio : Math.min(baseline * ratio, baseline + absolute),
	);

const kib = (bytes) => `${(bytes / KIB).toFixed(1)} KiB`;

const gzipBytes = (dir, relativePath) =>
	gzipSync(readFileSync(join(dir, relativePath)), { level: 9 }).length;

/** Every url in the service worker's injected `precacheAndRoute([...])` manifest. */
function precacheUrls(dist) {
	const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
	const callIndex = sw.indexOf('precacheAndRoute(');
	const arrayStart = sw.indexOf('[', callIndex);
	if (callIndex === -1 || arrayStart === -1) {
		throw new Error('sw.js carries no precacheAndRoute(...) manifest');
	}
	let depth = 0;
	let arrayEnd = -1;
	for (let i = arrayStart; i < sw.length; i += 1) {
		if (sw[i] === '[') depth += 1;
		else if (sw[i] === ']' && --depth === 0) {
			arrayEnd = i;
			break;
		}
	}
	if (arrayEnd === -1) throw new Error('sw.js precache manifest array is unterminated');
	return [
		...sw.slice(arrayStart, arrayEnd + 1).matchAll(/["']?url["']?\s*:\s*["']([^"']+)["']/g),
	].map((match) => match[1].replace(/^\.?\//, ''));
}

function measureSpa(dist) {
	const html = readFileSync(join(dist, 'index.html'), 'utf8');
	const initialSet = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map(
		([, ref]) => ref,
	);
	if (initialSet.length === 0) {
		throw new Error(
			`no JS references in ${dist}/index.html — run \`bun run build:frontend\` first`,
		);
	}
	const rows = readdirSync(join(dist, 'assets'))
		.filter((name) => name.endsWith('.js') || name.endsWith('.css'))
		.map((name) => ({
			ref: `assets/${name}`,
			gzip: gzipBytes(dist, `assets/${name}`),
			initial: initialSet.includes(`assets/${name}`),
		}))
		.sort((left, right) => right.gzip - left.gzip);

	const initialRouteGzip = initialSet.reduce((total, ref) => total + gzipBytes(dist, ref), 0);
	const largestLanguage = rows.find((row) => row.ref.startsWith('assets/language-'));

	return {
		rows,
		totalGzip: rows.reduce((total, row) => total + row.gzip, 0),
		initialRouteFiles: initialSet.length,
		initialRouteGzip,
		firstOpenGzip: initialRouteGzip + (largestLanguage?.gzip ?? 0),
		largestChunkGzip: rows[0].gzip,
		precacheGzip: precacheUrls(dist)
			.filter((url) => existsSync(join(dist, url)))
			.reduce((total, url) => total + gzipBytes(dist, url), 0),
	};
}

// Rolldown's default hash has eight base64url characters, including "-" and "_".
// Fixing the length preserves hyphenated names while accepting hyphens in hashes.
export function federationStem(filename) {
	return filename.replace(/-[A-Za-z0-9_-]{8}(?=\.[a-z]+$)/, '');
}

function measureFederation(dir) {
	return readdirSync(dir)
		.filter((name) => name.endsWith('.js') || name.endsWith('.css'))
		.map((name) => ({ name, stem: federationStem(name), gzip: gzipBytes(dir, name) }))
		.sort((left, right) => right.gzip - left.gzip);
}

const failures = [];

function check(label, actual, allowed, baseline) {
	const delta =
		baseline === undefined
			? ''
			: ` (baseline ${kib(baseline)}, ${((actual / baseline - 1) * 100).toFixed(1)}%)`;
	const verdict = actual > allowed ? 'FAIL' : 'ok';
	process.stdout.write(
		`${verdict.padEnd(5)} ${label.padEnd(34)} ${kib(actual).padStart(11)} of ${kib(allowed).padStart(11)}${delta}\n`,
	);
	if (process.argv.includes('--exact'))
		process.stdout.write(`bytes ${label}: ${actual} / ${allowed}\n`);
	if (actual > allowed) {
		failures.push(`${label}: ${actual} B exceeds the ${allowed} B budget by ${actual - allowed} B`);
	}
}

const distArg = process.argv.indexOf('--dist');
const DIST = distArg === -1 ? 'dist/public' : process.argv[distArg + 1];
const federationOnly = process.argv.includes('--federation-only');
if (!federationOnly) {
	const spa = measureSpa(DIST);

	const report = ['chunk                                          gzip      initial-route'];
	for (const row of spa.rows) {
		report.push(`${row.ref.padEnd(46)} ${kib(row.gzip).padStart(10)}  ${row.initial ? 'yes' : ''}`);
	}
	process.stdout.write(`${report.join('\n')}\n\n`);

	check(
		'total SPA JS+CSS gzip',
		spa.totalGzip,
		budget(SPA_BASELINE.totalGzip, 1.12, SPA_TOTAL_ABSOLUTE_HEADROOM),
		SPA_BASELINE.totalGzip,
	);
	check(
		'service-worker precache gzip',
		spa.precacheGzip,
		budget(SPA_BASELINE.precacheGzip, 1.12, SPA_PRECACHE_ABSOLUTE_HEADROOM),
		SPA_BASELINE.precacheGzip,
	);
	check(
		'largest single chunk gzip',
		spa.largestChunkGzip,
		budget(SPA_BASELINE.largestChunkGzip, 1.15),
		SPA_BASELINE.largestChunkGzip,
	);
	check(
		'initial-route JS gzip',
		spa.initialRouteGzip,
		budget(SPA_BASELINE.initialRouteGzip, 1.1, 200 * KIB),
		SPA_BASELINE.initialRouteGzip,
	);
	check(
		'first open JS gzip, one language',
		spa.firstOpenGzip,
		SPA_BASELINE.firstOpenGzip + SPA_FIRST_OPEN_ABSOLUTE_HEADROOM,
		SPA_BASELINE.firstOpenGzip,
	);
	const filesVerdict = spa.initialRouteFiles > INITIAL_ROUTE_FILES ? 'FAIL' : 'ok';
	process.stdout.write(
		`${filesVerdict.padEnd(5)} ${'initial-route JS files'.padEnd(34)} ${String(spa.initialRouteFiles).padStart(11)} of ${String(INITIAL_ROUTE_FILES).padStart(11)}\n`,
	);
	if (spa.initialRouteFiles > INITIAL_ROUTE_FILES) {
		failures.push(
			`initial-route JS files: ${spa.initialRouteFiles} exceeds the limit of ${INITIAL_ROUTE_FILES}`,
		);
	}

	for (const [metric, displaced] of Object.entries(SPA_DISPLACED_BASELINES)) {
		const actual = spa[metric];
		for (const retired of displaced) {
			const growth = ((actual / retired.bytes - 1) * 100).toFixed(1);
			process.stdout.write(
				`      ^ tracked debt ${retired.debt} (docs/TECHNICAL_DEBT.md): ` +
					`${retired.label} ${metric} baseline ${kib(retired.bytes)}, now ${growth.startsWith('-') ? '' : '+'}${growth}%\n`,
			);
		}
	}
}

// Federation is built by a SEPARATE command, so its absence is not a failure —
// except in the publish job's --federation-only gate, which requires the graph.
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const federationDir = join('dist', 'federation', version);
if (existsSync(federationDir)) {
	if (federationOnly) {
		assertFederationAssetSet(discoverFederationAssets(federationDir));
	}
	process.stdout.write(`\nfederation ${federationDir}\n`);
	for (const asset of measureFederation(federationDir)) {
		const baseline = FEDERATION_BASELINE[asset.stem];
		if (baseline === undefined) {
			failures.push(`federation ${asset.name}: no baseline for stem ${asset.stem}`);
			process.stdout.write(
				`FAIL  ${asset.name.padEnd(34)} ${kib(asset.gzip).padStart(11)} — unbaselined asset\n`,
			);
			continue;
		}
		check(
			`federation ${asset.stem}`,
			asset.gzip,
			budget(baseline, 1.1, FEDERATION_ABSOLUTE_HEADROOM[asset.stem] ?? 150 * KIB),
			baseline,
		);

		for (const retired of [
			FEDERATION_PREMIGRATION_BASELINE[asset.stem],
			...(FEDERATION_DISPLACED_BASELINES[asset.stem] ?? []),
		].filter(Boolean)) {
			const growth = ((asset.gzip / retired.bytes - 1) * 100).toFixed(1);
			process.stdout.write(
				`      ^ tracked debt ${retired.debt} (docs/TECHNICAL_DEBT.md): ` +
					`${retired.label} baseline ${kib(retired.bytes)}, now ${growth.startsWith('-') ? '' : '+'}${growth}%\n`,
			);
		}
	}
} else {
	if (federationOnly) failures.push(`federation output missing: ${federationDir}`);
	else process.stdout.write(`\nfederation: ${federationDir} absent — skipped\n`);
}

if (failures.length > 0) {
	for (const failure of failures) console.error(`::error::${failure}`);
	process.exit(1);
}
