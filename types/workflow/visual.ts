/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract types.
 * This re-export keeps host imports of `@/types/workflow/visual` working.
 *
 * The host's operational workflow settings and run fields live in
 * `./host-fields`, never here: this file is part of the plugin SDK's
 * declaration graph, and a `declare module` block in it would ship to plugin
 * authors as a host path.
 */
export * from "@cognia/plugin-contract/types/workflow/visual"
