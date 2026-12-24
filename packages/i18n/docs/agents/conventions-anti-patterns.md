<!-- Moved verbatim from AGENTS.md on 2026-10-05 by lean-rules-docs-landing-latam -->

## CONVENTIONS + ANTI-PATTERNS

- Start new keys in the English catalog and add the same keys to each locale.
  See the [catalog overlay](../../README.md#openstreambox-catalog-overlay) for
  fork-only additions and tests. The parity gate checks the merged key set.
- Reword an upstream text only through
  [`messages-osb/replacements.json`](../../README.md#replacing-an-upstream-text).
- The count governs the **whole localized phrase**, including modifiers, verbs
  and accessible names. Pass the numeric count to one message; do not join it to
  a fixed noun or pick English singular/Many keys in the UI. Cover every CLDR
  category the locale selects (Arabic: `zero`, `one`, `two`, `few`, `many`,
  `other`), plus a final fallback for selectors. Use a single classifier phrase
  where no inflection is needed. For a ratio, label the measured quantity and
  keep both numbers in one message without making the total govern the usable
  subset. Keep real empty and unreported states distinct.
- The existing translation-quality gate covers every key and non-English
  locale. Current locale-scoped exceptions and the separate shrinking debt baseline
  are documented in [the package README](../../README.md#translation-quality-ratchet).
- Catalog assertions read the merged catalogs and frozen fixtures. Shared
  readers live in `tests/helpers/catalog.ts`.
- **Nothing may write `tests/fixtures/*.rendered.json`.** It is the immutable
  pre-migration oracle; the generator that captured it retired with the runtime it
  rendered through, and regenerating it from paraglide would overwrite the oracle
  with the very thing it exists to falsify. A deliberate copy change re-freezes it
  in its own separately-reviewed PR. The #666/#668 follow-up is deliberate
  copy work: review only the added, changed and retired count-message entries
  and their parameters. Do not regenerate the oracle.
- `branding.ts` holds brand names that don't get translated — import from there.
- Svelte 5 store uses runes — don't convert to stores.
- Don't hand-edit anything under `generated/` or `src/paraglide/`.
- Namespace barrels import each compiled message by its verbatim dotted export
  name and place the function directly in the registry object. Do not spread
  module namespace objects: that forces an export-getter wrapper per message into
  the bundle. Direct bindings preserve every key, locale and message function
  while keeping the SPA and precache within their unchanged budgets.
- **The app loads one file per LANGUAGE** (`scripts/compile-locales.ts` writes them,
  `ensureLocale()` imports one). A compiled Paraglide message inlines all ten locales,
  so a chunk per namespace still delivered ten languages to show one. Do not import
  the namespace barrels, `/eager` or a second language file from app code.
- **The file is complete, and is awaited before mount and before a switch.** Nothing in
  the app gates a view on its copy. A language file that lacks a key must fail
  `tests/locale-files.test.ts`, not render the key.
- **`compile-locales.ts` writes one key per line.** `devOnlyI18nNamespacePlugin` in
  `apps/frontend/vite.i18n.ts` filters by line.
- **Don't import Paraglide's umbrella `paraglide/messages.js`** — it re-exports every
  message eagerly, which puts all ten languages into whatever chunk touches it. Import the facade.
  A test gate fails the build if anything reaches past it.
- Don't switch `<html dir>` to Paraglide's `getTextDirection()` — `RTL_LANGUAGES` is
  the direction source the e2e locale-parity spec is written against.
- Don't add locale persistence here — the app's `$persist` store owns it, under an
  unchanged key; `initLocale()` takes the saved code as an argument.
- Don't import a compiled message module directly — use `m`.
- Don't import the svelte store in backend code; `@ceraui/i18n/formatters` and the
  root locale constants are the two runtime-free surfaces that are safe there.
- **`src/svelte.svelte.ts` is a rune module under a plain `tsc` gate**, so
  `tsconfig.json` carries `"types": ["svelte"]` for the ambient `$state` declaration.
  Drop it and every rune reads as TS2304 `Cannot find name '$state'`.
