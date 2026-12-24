import { registerAllNamespaces } from "../generated/eager.js";

/**
 * Register the message catalog before any gate renders through it.
 *
 * The app loads one file per language at startup (`initLocale()`). Nothing here
 * runs that startup, and the gates render every language side by side, so they
 * take the statically registered catalog instead. Without it every
 * `m["ns.key"]()` would return its own dotted key and the render gates would
 * diff a key against the oracle.
 */
registerAllNamespaces();
