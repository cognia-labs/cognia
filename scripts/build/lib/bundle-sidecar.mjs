/**
 * The sidecar as a self-contained directory: its entry points bundled, and the
 * files the bundled host opens or spawns by path beside itself. A package that
 * lacks one of them still starts, then fails the first time a tool needs it.
 */
import fs from "node:fs"
import path from "node:path"

import * as esbuild from "esbuild"

import { grammarAssets } from "../../../sidecar/src/services/code-graph/languages/index.ts"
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

/**
 * Tells bundled code where `stageCodeIndex` put the index's worker and
 * grammars, relative to the bundle (`src/services/code-graph/resources.ts`).
 * Without it a bundle would start its writer from its own file, the whole host.
 */
export const CODE_INDEX_DEFINE = { __COGNIA_CODE_INDEX_DIR__: JSON.stringify("./code-index/") }

function bundleOptions({ root, external }) {
  return {
    define: { ...sidecarVersionDefines(root), ...CODE_INDEX_DEFINE },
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

/** The grammars the index loads: what `copy-codegraph-grammars.mjs` staged, else the installed package. */
function grammarFiles(root) {
  const dirs = [
    path.join(root, "sidecar/src/services/code-graph/grammars"),
    path.join(root, "sidecar/node_modules/tree-sitter-wasms/out"),
  ]
  return grammarAssets().map((file) => {
    const found = dirs.map((dir) => path.join(dir, file)).find((candidate) => fs.existsSync(candidate))
    if (!found) throw new Error(`missing grammar ${file}, run node scripts/build/copy-codegraph-grammars.mjs`)
    return found
  })
}

/**
 * The code index beside the bundled host, in `<outDir>/code-index/`:
 * - `index.mjs`, which the CLI and the headless Host search with in-process;
 * - `worker.mjs`, the writer's thread, for that entry and for the host bundles;
 * - `grammars/`, which are read by path.
 * `web-tree-sitter` stays an import, so `outDir` needs it in its node_modules.
 */
export async function stageCodeIndex({ root, outDir, external }) {
  const source = path.join(root, "sidecar/src/services/code-graph")
  const target = path.join(outDir, "code-index")
  fs.rmSync(target, { recursive: true, force: true })
  fs.mkdirSync(path.join(target, "grammars"), { recursive: true })
  await esbuild.build({
    ...bundleOptions({ root, external }),
    define: { ...sidecarVersionDefines(root), __COGNIA_CODE_INDEX_DIR__: JSON.stringify("./") },
    entryPoints: {
      index: path.join(source, "index.ts"),
      worker: path.join(source, "index-writer-worker.ts"),
    },
    outdir: target,
    outExtension: { ".js": ".mjs" },
    // Both entries hold the writer; the shared code lands in a chunk beside them.
    splitting: true,
  })
  for (const file of grammarFiles(root)) {
    fs.copyFileSync(file, path.join(target, "grammars", path.basename(file)))
  }
  return target
}
