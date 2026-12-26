/**
 * The canonical WASM plugin WIT contract and every copy of it that this
 * repository ships. A plugin under `plugins/` is not one: it is mirrored from
 * its own repository and names the contract version it was built against, which
 * may be any earlier 0.2 patch.
 *
 * Shared by `scripts/gates/check-plugin-sdk-wit.mjs` (the gate) and
 * `scripts/sync/sync-plugin-sdk-wit.mjs` (the writer) so the two can never
 * disagree about what is mirrored.
 *
 * All paths are repo-relative. Both consumers compare CONTENT, never filenames,
 * which is why the guest copy can be called `world.wit` — `cargo
 * component` reads `<crate>/wit/` by directory convention and does not care
 * about the filename.
 */

export const CANONICAL = "src-tauri/wit/cognia-plugin.wit"

export const MIRRORS = [
  // Published SDK copies. Shipped in the npm package's `files[]`.
  "plugin-sdk/wit/cognia-plugin.wit",
  "packages/plugin-sdk/wit/cognia-plugin.wit",

  // `include_str!`-embedded into the shipped CLI, so every scaffolded plugin
  // starts from it.
  "crates/cognia-plugin-template/wit/world.wit",
]
