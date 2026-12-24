# Production notification coverage [EXISTS]

Run `bun scripts/ci/notification-bundle.ts` after a production SPA build. An
optional argument selects another **trusted** built assets directory. The guard
executes emitted JavaScript; do not point it at an untrusted bundle.

The TypeScript parser collects complete `notifications.*` literals from backend
production source, including constants and event/reason tables. It also covers
the listed out-of-namespace notifications `network.os.deviceBusy` and
`live.startFailure.class.receiver_unreachable` (`OUT_OF_NAMESPACE_KEYS`). Tests and
mocks do not define the production requirement. Computed notification template
or concatenation families are refused: enumerate their complete keys instead.
New non-notification-namespace emissions need an explicit scanner extension.

For every locale in the inlang settings, the guard imports the real emitted
language file and renders each required message with distinct placeholder values.
It compares the result with the corresponding JSON catalog pattern. Missing
messages, wrong copy and wrong interpolation fail. It never imports the generated
source registry, eager test registration or sourcemaps. An empty scan or a
missing or ambiguous language file also fails rather than passing vacuously.

A language file is found by its complete name, `language-<locale>-[hash].js`,
with Vite's default eight-character hash (including `-` and `_`). It must export
the message table and nothing else.

The chunk naming/export contract is intentional: a bundler-layout change must
update the guard, not silently fall back to source translations. Notification
patterns are currently strings; a future plural/select pattern needs explicit
variant coverage before the guard can accept it.

`scripts/ci/tsconfig.json` type-checks the TypeScript guards using the existing
root Node and backend Bun type packages; it introduces no dependency. The
release-package contract suite runs that check alongside the guard tests.

This is build-artifact coverage, not browser-cache, deployed-package provenance
or installed-board qualification. The frontend unit test separately drives the
real facade and notification resolver in every locale. No label or translation
is changed; English and es-419 user documentation is unaffected.
