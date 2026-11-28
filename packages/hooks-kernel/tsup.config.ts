import { defineConfig } from "tsup"

// @cognia/hooks-kernel is source-first for the app and the CLI: tsconfig
// `paths`, Jest's moduleNameMapper and the CLI bundlers resolve it to `src/`.
//
// This build exists for the Claude sidecar, which runs under plain Node and
// links the package (`link:` in sidecar/package.json). Tauri stages the
// sidecar's `node_modules` by dereferencing that link, so the shipped copy is
// real files under `node_modules`, where Node refuses to strip types
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). The `node` export condition
// therefore points at this compiled output. Keep it current with
// `node scripts/build/build-sidecar-linked-packages.mjs`.
//
// The outbound gate's `@cognia/redact` is inlined so the staged sidecar needs
// no transitive workspace symlink (the same edge content-safety bundles).
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  noExternal: ["@cognia/redact"],
  dts: false,
  sourcemap: true,
  clean: true,
  target: "es2022",
  platform: "node",
})
