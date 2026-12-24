# @ceraui/i18n

CeraUI's translation catalogs and runtime. Ten locales, full RTL support.

The Spanish last-checked label uses `Última comprobación: {time}` because
package checks supply a clock time while system-image checks supply a full
localized date and time.

Credential update notices use an upper-bound “within {days} days” warning and a
separate expired message in all ten locales. Threshold numbers identify a warning
window, not an exact countdown; the expired message takes no day parameter.
Before expiry, copy asks operators to keep the device online and install available
updates through their localized Settings → Software Updates path. After expiry,
it suggests checking for a system update, otherwise reflashing or contacting
CeraLive support; no renewal button or guaranteed recovery release is implied.
Arabic states the upper bound with a separate days-unit label and numeric value,
avoiding number-dependent noun agreement at 7/30/90.

**Paraglide is the sole i18n runtime.** The legacy generator, its Svelte 5
adapter, its plural resolver, and the TypeScript locale dictionaries are gone —
`messages/*.json` are now the canonical, hand-editable translation source (see
[Catalogs](#catalogs--the-operator-workflow)).

---

## Export map

| Import path | What it is |
|---|---|
| `@ceraui/i18n` | Locale constants — `LOCALES`, `RTL_LANGUAGES`, `BASE_LOCALE`, `directionFor`, `isSupportedLocale`, `resolveInitialLocale`. |
| `@ceraui/i18n/formatters` | Standalone `Intl` formatters (`formatBytes`, `formatBitrate`, …). No i18n runtime dependency at all — safe to import anywhere, backend included. |
| `@ceraui/i18n/svelte` | The Paraglide runes store and the `m` message facade. The ONE module frontend call sites import. |
| `@ceraui/i18n/eager` | `registerAllNamespaces()` — the whole catalog from static imports — plus each namespace's messages by name and `registerNamespaces()`, so a standalone build can register only what it renders. For a build that cannot fetch a sibling chunk (the federation bundles) and for test harnesses. **Never import it from app code**: it re-fuses the catalog into the entry chunk. |

There is no `/node` subpath and no legacy adapter subpath — both retired with the
generator.

Repeated `registerAllNamespaces()` calls are no-ops after the first successful
registration in the same module graph. Independent registries still initialize
independently; a failed registration can retry. This lets multiple standalone
federation entries share the catalog without rewriting it.

---

## Rendering a message

```ts
import { m } from "@ceraui/i18n/svelte";

m["live.setup.title"]();                    // "Stream setup"
m["live.setup.linksReady"]({ count: 2 });   // "2 links ready"
m["live.setup.title"](undefined, { locale: "ar" });  // render in an explicit locale
```

Keys are the **verbatim dotted keys** from the catalog — bracket access, not
property access, and never renamed. Calls are synchronous, and reading any
message inside a Svelte template subscribes that template to the active locale,
so a locale switch re-renders with no store subscription and no `await`.

When the key is only known at runtime (a backend-emitted `labelKey`):

```ts
import { resolveMessageKey } from "@ceraui/i18n/svelte";

resolveMessageKey(source.labelKey, { count });  // unknown key -> the key itself
```

An unknown key is returned **as itself**, never thrown and never rendered empty.

---

## Switching locale

```ts
import { getLocale, initLocale, isLocaleLoading, switchLocale } from "@ceraui/i18n/svelte";

await initLocale({ saved: persistedLocale?.code });  // startup, before mount
await switchLocale("ar");                            // operator switch
getLocale();                                         // reactive read
isLocaleLoading();                                   // reactive, while a file is on its way
```

- **Both load the language's file first** and reject if it does not arrive; the
  active language then stays as it was. Of overlapping switches the last one wins.
  In the app they are called through `apps/frontend/src/lib/i18n/app-language.ts`,
  which also decides what happens after a failure.
- `setLocale(code)` is the switch without the load, for a build that registered the
  catalog statically (`/eager`).

- **Startup priority** is saved preference → `navigator.language` → `en`. A saved
  value naming no shipped locale falls back with a `console.warn` rather than
  looking like a first run.
- **`setLocale` owns the DOM.** Paraglide calls its own
  `setLocale(next, { reload: false })` a "narrow escape hatch": it updates the
  runtime locale and nothing else — no re-render, no `<html lang>`, no
  `<html dir>`. This store does all three. `<html dir="rtl" lang="ar">` is a
  contract the e2e locale-parity spec asserts directly.
- **Direction comes from `RTL_LANGUAGES`**, not Paraglide's `getTextDirection()`.
  The two agree for `ar` today, but our list also carries languages CeraUI has
  not shipped yet, and swapping the source silently is not a free change.
- **Persistence lives in the app**, not here: `apps/frontend/src/lib/stores/locale.svelte.ts`
  (`$persist`, key `"locale"`). It holds nothing until somebody picks a language; a
  default there would be saved at once and hide `navigator.language`. A package
  under `packages/` may not reach into an app, so `initLocale` takes the saved code
  as an argument.

---

## Generated code

```bash
bun run --filter @ceraui/i18n generate:i18n   # compile + generate, one command
```

It runs as the first step of the frontend `check`, `test`, `build`, and
`build:federation` chains, so a clean worktree never fails on missing modules.

Two directories are generated and **gitignored — never hand-edit, never commit**:

| Path | Produced by | Contents |
|---|---|---|
| `src/paraglide/` | `scripts/compile-messages.ts` | Paraglide's compiled runtime, one module per message (`outputStructure: "message-modules"`). |
| `generated/` | `scripts/generate-registry.ts` | The registry backing `m`, and per-namespace barrels for standalone builds. |
| `generated/locales/` | `scripts/compile-locales.ts` | One file per language with every message in it; what the app loads. |

### Why the registry exists

Paraglide's umbrella `paraglide/messages.js` re-exports **every** message
eagerly, so importing it pulls the whole catalog into whatever chunk touches i18n
with all ten languages. Nothing outside the generated
barrels may import it, and a test gate fails the build if anything does.

The registry is also what makes `m["a.b.c"]` work at all: Paraglide's own exports
resolve bracket access against nothing unless every per-message module has
already been imported.

Each namespace barrel imports the compiled functions by their dotted export
names, then registers them under those same keys. This avoids materializing a
module namespace object for every message; the compiled functions, translations,
locale selection and namespace boundaries are unchanged. The production
bundle and service-worker precache remain subject to the existing size budgets.

### One file per language

`generated/locales/<locale>.js` holds every message in one language, as text or, with
parameters, as a function. `ensureLocale(locale)` imports it once and the registry
serves `m["ns.key"]()` from it synchronously. In the build each is a chunk named
`language-<locale>-<hash>.js`.

The app loads the active language and nothing else: about 80 to 100 kB gzip, in one
request. A compiled Paraglide message inlines every language, so loading by namespace
made a phone download ten languages to show one.

- **Everything is there or nothing is.** `main.ts` awaits the file before it mounts, so
  no view has to ask whether its copy has arrived, and no string can show as its key.
- **The build preloads it.** `apps/frontend/vite.language-preload.ts` puts a small script
  into `index.html` that requests the saved language along with the page's own files.
- **The service worker precaches English**, the fallback. Other languages are kept from
  the first time they are used (`languages` in `apps/frontend/pwa.config.ts`).
- **A language file imports only `i18n-runtime`.** Anything else in that chunk would
  change the name of all ten files with every build.

A message's **namespace** is its first dotted segment (`live.setup.title` → `live`). It
matters for the barrels below `generated/namespaces/`, which only standalone builds use.

The dev-only `devtools` namespace is removed from the language files of a PRODUCTION
build (`devOnlyI18nNamespacePlugin`, `apps/frontend/vite.i18n.ts`): its only consumers
sit behind `import.meta.env.DEV`.

---

## Catalogs — the operator workflow

Translations live in `messages/<locale>.json`, keyed by the verbatim dotted key:

```json
{
  "$schema": "https://inlang.com/schema/inlang-message-format",
  "live.setup.title": "Stream setup",
  "advanced.sshPassword": "Password for {sshUser}"
}
```

A message with plural variants is an **array whose `[0]` is the variant object**
(`declarations` / `selectors` / `match`) — that is the shape the inlang
message-format plugin reads.

### Add a key

1. Add fork-only keys to `messages-osb/en.json`. `messages/` holds upstream's keys.
2. Add the same key to the corresponding files for the other nine locales.
   The locale-parity gate checks the merged key set. The translation-quality
   gate rejects new values copied from English (see [the ratchet](#translation-quality-ratchet)).
3. Run `bun run --filter @ceraui/i18n generate:i18n` after adding, renaming or
   removing keys. This recompiles Paraglide and regenerates the registry.
4. Use the key through `m["your.new.key"]()`.

### Add a locale

1. Add the code to `locales` in `project.inlang/settings.json`.
2. Add it to `LOCALES` in `src/locale-lifecycle.ts` (name + flag). If it is
   right-to-left, add it to `RTL_LANGUAGES` too.
3. Create `messages/<locale>.json` for shared keys and put fork-only keys in
   `messages-osb/<locale>.json`.
4. `bun run --filter @ceraui/i18n generate:i18n`

### Catalog source of truth

The hand-edited catalogs in `messages/` and `messages-osb/` are the source of
truth. Each key belongs to one layer per locale, and
[`messages-osb/replacements.json`](#replacing-an-upstream-text) swaps the words of
an upstream key.

The only never-hand-edited i18n artifacts are the two build outputs Paraglide and
the registry generator write, `src/paraglide/` and `generated/`. Both are
gitignored and both are rebuilt by `generate:i18n`, which runs ahead of every
`check` / `test` / `build` / `build:federation`.

`tests/fixtures/*.rendered.json` is a third category again: the IMMUTABLE oracle
frozen from the pre-migration implementation. It is not generated (the generator
that captured it retired with the runtime it rendered through) and it is not
hand-editable copy either — a deliberate translation change updates it in its own
separately-reviewed PR, together with the catalog string it re-freezes.

2026-10-20 — Recorded exception (brand-assets-rollout, root AGENTS.md): the
casing-only re-freeze of notifications.ceraliveUpdateAvailable landed as a
separately reviewed commit inside that effort's single CeraUI PR; regeneration
stayed forbidden.

### Spanish terms

`es.json` is neutral Latin American Spanish (es-419) and addresses the operator as tú, never usted or vosotros. Use these terms in every Spanish message:

| English | Spanish | Notes |
|---|---|---|
| boot (noun) | arranque | «Este arranque», «Arranques», «Ranura de arranque». Restart actions still use reiniciar/reinicio. |
| logs | logs | «Logs del sistema» wording inside messages. The Settings label `settings.index.logs` stays «Registros del sistema», and text quoting «Configuración → Registros del sistema» keeps that label. «registro» is only for network registration. |
| bonding | bonding | «Emisor de bonding». Bonded links are «enlaces combinados»; «en agregación» describes a link in the bond. |
| streaming engine | motor de streaming | The same term in Live, notification and System Logs messages. |

---

## Tests

```bash
bun run --filter @ceraui/i18n test
```

That script runs `generate:i18n` first, so the suite is runnable from a clean
checkout — several gates render through the generated registry.

| File | Proves |
|---|---|
| `locale-parity-gate.test.ts` | The key set is identical across all ten locales, and every entry has a renderable shape. |
| `plural-parity-gate.test.ts` | Plural rendering matches the frozen oracle, and every variant set covers exactly its locale's CLDR categories with the catch-all last. |
| `svelte-adapter-plural.test.ts` | The store facade (`m`) renders every plural key byte-identically to the frozen oracle; retired legacy grammar stays absent from the catalogs. |
| `server-plural.test.ts` | `live.server.bondedAcross` renders the exact singular/plural English copy. |
| `translation-quality.test.ts` | Every key in every non-English locale passes the English-copy ratchet; the historical param-free keys also remain non-empty with no interpolation residue. |
| `backend-labelkey-contract.test.ts` | Every dotted key the backend can emit as data resolves in the `en` catalog. |
| `paraglide-catalog-gate.test.ts` | The catalog carries every key, with no safe-module-id collisions, and paraglide emitted exactly one module per key. |
| `paraglide-reverse-render-gate.test.ts` | Every compiled message renders byte-identically to the frozen oracle. |
| `locale-lifecycle.test.ts` | Startup priority, RTL direction, unsupported-locale fallback. |
| `locale-files.test.ts` | Each language file is complete, renders like the per-message modules, and names no other language; the registry loads one at a time. |
| `message-registry.test.ts` | The namespace map matches the emitted modules; `resolveMessageKey`'s fallback semantics. |

"Old render === new render" is proven against ONE immutable fixture set. Its OLD
side — `rendered-oracle-gate.test.ts`, which re-rendered through the pre-migration
runtime — retired with that runtime; what it asserted is preserved in the frozen
fixtures themselves, which `plural-parity-gate` and `paraglide-reverse-render-gate`
still diff every compiled message against. Shared readers for the catalogs and the
fixtures live in `tests/helpers/catalog.ts` and import no message runtime.

Frontend-side, `apps/frontend/src/tests/` adds the locale-store DOM contract, the
umbrella-import gate, and switching with one language loaded at a time. Copy-asserting frontend tests
read the catalogs through `apps/frontend/src/tests/helpers/catalog.ts`, which
re-nests the flat dotted keys so path-style assertions stay unchanged.

### Translation-quality ratchet

The existing `tests/translation-quality.test.ts` compares every base-catalog
value with every non-English locale, including parsed plural messages. A new
English-identical value fails with its locale and key.

`tests/translation-identical-exceptions.json` contains reviewed legitimate
identical values. Each entry pins its exact key, English value, and only the
locales whose catalogs currently use that identical value. Its one-line reason
identifies the brand, protocol, standard, code, unit, or placeholder involved.
Retained Spanish engineering terms cite their use in translated catalog text;
ordinary UI words requiring review belong in debt. An exception becomes stale
when its locale translates the value, its English value changes, or its key is
removed. The gate names the file entry and locale to remove. Review additions
individually; never exempt an entire locale, namespace, or pattern. The gate
also checks its actual locale coverage against catalog filenames on disk.

`tests/translation-debt-baseline.json` is **untranslated-message debt, not an
exception list**. This file is the current inventory of English-identical UI
copy requiring translation or native review, recorded separately so the guard
can protect new messages without legitimizing that copy as terminology.
It maps each debt key to the affected locales.
Do not add new debt. When a message is translated or removed, remove that locale
from its baseline entry; delete the key when no locales remain. A stale debt
entry fails and explicitly instructs its removal.

Run the checker and its fixture regressions from this checkout:

```bash
bun run --filter @ceraui/i18n generate:i18n
cd packages/i18n
bun test --timeout 30000 ./tests/translation-quality.test.ts
```

## OpenStreamBox catalog overlay

Generation and catalog tests read the union of `messages/<locale>.json` and
the optional `messages-osb/<locale>.json`. Keep the same message key set in
all ten merged catalogs. The overlay holds fork-only additions and omits the
base file's `$schema` metadata. Duplicate JSON members and keys present in
both layers fail generation.

The compiler stages the merged catalogs in the root `.build-cache/i18n-catalog/`. It shares the
plugin cache in `project.inlang/cache/` with the original project for offline
builds. To read catalog entries in a test or build script, use
`scripts/catalog-overlay.ts` or the test helper that wraps it.

### Replacing an upstream text

Do not edit an upstream text in `messages/`. List it in
`messages-osb/replacements.json` instead, once per locale, next to the upstream
text it replaces:

```json
"live.ingest.contribution": {
	"pt-BR": {
		"upstream": "Contribuição",
		"text": "Parcela"
	}
}
```

A locale that is not listed keeps upstream's text. A replacement keeps the key's
place in the catalog and changes words only. The plain or plural form, the
declarations, selectors and branches, and each placeholder as written stay as
upstream has them (except that a non-English replacement may drop an orphan
placeholder that `messages/en.json` does not use). Their order may differ: the
shipped text takes upstream's order, so the same branch is chosen as upstream's.

Generation fails, and lists every problem at once, when:

- upstream reworded the recorded text. To keep ours, replace the `upstream` line
  with the one the error prints. To take upstream's text, delete the entry.
- upstream no longer has the key. Delete the entry, or move its text to
  `messages-osb/<locale>.json` if a screen still shows it.
- upstream now has our text. Delete the entry.
- the form or the placeholders differ, or the same key is also an overlay key.

When a listed text is also in `tests/fixtures/<locale>.rendered.json`, put its
render in `tests/fixtures-osb/<locale>.rendered.json`. The catalog tests compare
it exactly, and refuse a missing or extra entry.

The check reads the files of one checkout only. A release line that is behind
upstream keeps its own catalog and its own records and stays green. A
replacement cherry-picked to such a line needs the upstream text of that line in
its `upstream` field.

Generation cannot see an edit made directly in `messages/`. To find one, compare
with the upstream commit this tree is based on:

```sh
git diff <upstream commit> -- packages/i18n/messages
```

`messages/` is an exact copy of upstream's files, so the command prints nothing.
Keep an upstream key there even when this fork no longer shows it.
