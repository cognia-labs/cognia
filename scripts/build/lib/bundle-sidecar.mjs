/**
 * The sidecar as a self-contained directory: its entry points bundled, and the
 * files the bundled host opens or spawns by path beside itself. A package that
 * lacks one of them still starts, then fails the first time a tool needs it.
 */
import fs from "node:fs"
import path from "node:path"

import * as esbuild from "esbuild"

import { sidecarVersionDefines } from "./sidecar-version-info.mjs"
import { createWebcloneBundlePlugin } from "./webclone-bundle-plugin.mjs"

// ESM output: define a real `require` so esbuild's `__require` helper delegates
// to it instead of throwing for CommonJS dependencies that require() builtins.
const CREATE_REQUIRE_BANNER =
  "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"

const ASSET_LOADERS = {
  ".ttf": "empty",
  ".css": "empty",
  ".svg": "empty",
  ".woff": "empty",
  ".woff2": "empty",
}

function bundleOptions({ root, external }) {
  return {
    define: sidecarVersionDefines(root),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    minifySyntax: true,
    minifyWhitespace: true,
    external,
    plugins: [createWebcloneBundlePlugin({ root })],
    banner: { js: CREATE_REQUIRE_BANNER },
    loader: ASSET_LOADERS,
    logLevel: "warning",
  }
}

const HOST_ENTRY_SHIM = [
  "// Thin entry shim sharing bundled agent-host-core.mjs.",
  'export * from "./agent-host-core.mjs"',
  'import { runAgentHostEntry } from "./agent-host-core.mjs"',
  "runAgentHostEntry(import.meta.url)",
  "",
].join("\n")

/**
 * Bundle the host, the tool bridge an external agent spawns and the guarded MCP
 * relay into `outDir`. Packages in `external` stay imports, so the package has
 * to depend on them.
 */
export async function bundleSidecarEntries({ root, outDir, external }) {
  const sidecar = path.join(root, "sidecar")
  const options = bundleOptions({ root, external })
  const entries = {
    "agent-host-core.mjs": "src/entry/agent-host.ts",
    "cognia-tool-bridge.mjs": "cognia-tool-bridge.mjs",
    "mcp-stdio-relay.mjs": "mcp-stdio-relay.mjs",
  }
  await Promise.all(
    Object.entries(entries).map(([output, entry]) =>
      esbuild.build({
        ...options,
        entryPoints: [path.join(sidecar, entry)],
        outfile: path.join(outDir, output),
      })
    )
  )
  // Both names start the same host, so it is not emitted twice.
  for (const name of ["agent-host.mjs", "claude-host.mjs"]) {
    fs.writeFileSync(path.join(outDir, name), HOST_ENTRY_SHIM)
  }
}

/** The child that runs a program for `run_code`, compiled: Node strips no types below node_modules. */
export async function stageSandboxChild({ root, outDir }) {
  await esbuild.build({
    ...bundleOptions({ root, external: [] }),
    entryPoints: [path.join(root, "sidecar/src/tools/builtin/run-code/sandbox-child.ts")],
    outfile: path.join(outDir, "sandbox-child.mjs"),
  })
}

/** The web-clone engine's child process in one file, with its dependencies. */
export async function stageWebcloneRunner({ root, outDir }) {
  const entry = path.join(root, "sidecar/webclone/dist/runner.js")
  if (!fs.existsSync(entry)) {
    throw new Error(`missing ${path.relative(root, entry)}, run pnpm sidecar:webclone:build`)
  }
  await esbuild.build({
    ...bundleOptions({ root, external: [] }),
    entryPoints: [entry],
    outfile: path.join(outDir, "webclone/dist/runner.js"),
  })
}

/** The code graph's schema and grammars; esbuild cannot inline what is read by path. */
export function stageCodeGraphFiles({ root, outDir }) {
  const source = path.join(root, "sidecar/src/services/code-graph")
  fs.copyFileSync(path.join(source, "schema.sql"), path.join(outDir, "schema.sql"))
  const grammars = path.join(source, "grammars")
  const files = fs.existsSync(grammars)
    ? fs.readdirSync(grammars).filter((file) => file.endsWith(".wasm"))
    : []
  fs.mkdirSync(path.join(outDir, "grammars"), { recursive: true })
  for (const file of files) {
    fs.copyFileSync(path.join(grammars, file), path.join(outDir, "grammars", file))
  }
  return files
}
