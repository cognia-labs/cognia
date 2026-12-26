// One esbuild pipeline for every Node entry that reuses the app's TS graph:
// the `cognia-agent` CLI bundle (build-cli.mjs), the PTY test fixture
// (bundle-tui-fixture.mjs), and whatever entry comes next. The plugin list
// and the option set live here so the fixture is bundled EXACTLY the way the
// shipped binary is. That is the point: esbuild folds the whole graph into
// one scope, so the app files that re-export an ESM package across the CJS/ESM
// boundary (`types/agent/index.ts` re-exporting
// `@cognia/plugin-contract/types/agent/plan`, …) never reach cjs-module-lexer. Running the same
// sources through `tsx` does not fold them, which is why a from-source run can
// crash with "does not provide an export named …" while the bundle works.
// See scripts/build/dev-cli.mjs for the history.

import path from "node:path"
import { isBuiltin } from "node:module"

/** The CLI ships imports from the entire host graph, including lazy chunks. */
export function cliRuntimeDependencies(metafile) {
  const packages = new Set()
  for (const output of Object.values(metafile.outputs)) {
    for (const entry of output.imports) {
      if (!entry.external || isBuiltin(entry.path) || entry.path.startsWith(".")) continue
      const name = entry.path.startsWith("@")
        ? entry.path.split("/").slice(0, 2).join("/")
        : entry.path.split("/")[0]
      packages.add(name)
    }
  }
  return [...packages].sort()
}

/** The published CLI must provide every package left external in its output. */
export function undeclaredCliRuntimeDependencies(metafile, manifest) {
  const runtime = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  }
  return cliRuntimeDependencies(metafile).filter((name) => !Object.hasOwn(runtime, name))
}

// Stub Next.js runtime + RSC marker modules. The CLI reuses lib/claude/*, whose
// static graph incidentally reaches a few UI components that import next/image,
// next/dynamic, etc. The CLI never renders React, so those imports must merely
// RESOLVE (not execute). A CJS Proxy stub satisfies BOTH a default import and
// any named import (`import { useRouter } from "next/navigation"`) — every
// access yields a no-op, which is never called on the agent's code paths.
const STUB_PATTERN = /^(next\/|server-only$|client-only$)/
export const stubNextPlugin = {
  name: "stub-next-runtime",
  setup(build) {
    build.onResolve({ filter: STUB_PATTERN }, (args) => ({
      path: args.path,
      namespace: "cli-stub",
    }))
    build.onLoad({ filter: /.*/, namespace: "cli-stub" }, () => ({
      // `__esModule` MUST be falsy: esbuild's __toESM then sets `default` to the
      // whole (callable) proxy, so a default import like next/dynamic stays
      // callable. Any named export resolves to the same no-op.
      //
      // The `apply` trap MUST return the callable `noop`, NOT its result: a
      // module-top-level `const C = dynamic(() => import(...))` then does
      // `C.displayName` / renders `<C/>`. If calling the stub returned `null`
      // (the target's return value), `C` is null and `C.displayName` throws
      // "Cannot read properties of null". Returning `noop` makes `C` a no-op
      // component whose props access is harmless.
      contents:
        "const noop = () => null; module.exports = new Proxy(noop, { get: (_t, p) => (p === '__esModule' ? false : noop), apply: () => noop });",
      loader: "js",
    }))
  },
}

// Packages the CLI's lazy chunks name but no Node process can run. They are
// reached only through desktop UI the CLI never mounts: the app's UI graph sits
// behind dynamic imports (plugin chat/context-panel bridges, the UI module
// registry, the palette actions hook), and esbuild follows those into chunks.
// Each resolves to a module that throws on load, so the published CLI does not
// carry WebGL renderers or webview plugins it cannot use, and a code path that
// ever does load one fails with a clear error instead of an unresolved import.
// A package the CLI really needs belongs in cli/package.json instead; the two
// lists are disjoint (esbuild-shared.test.mjs).
export const CLI_UNAVAILABLE_PACKAGES = Object.freeze({
  "@tauri-apps/plugin-updater": "the desktop updater runs only inside the Tauri webview",
  "pixi.js": "the pet's Live2D renderer needs a browser canvas",
  "untitled-pixi-live2d-engine": "the pet's Live2D renderer needs a browser canvas",
})

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

export const stubUnavailablePackagesPlugin = {
  name: "stub-cli-unavailable-packages",
  setup(build) {
    const names = Object.keys(CLI_UNAVAILABLE_PACKAGES).map(escapeRegExp).join("|")
    build.onResolve({ filter: new RegExp(`^(${names})(/.*)?$`) }, (args) => ({
      path: args.path,
      namespace: "cli-unavailable",
    }))
    build.onLoad({ filter: /.*/, namespace: "cli-unavailable" }, (args) => {
      const name = Object.keys(CLI_UNAVAILABLE_PACKAGES).find(
        (pkg) => args.path === pkg || args.path.startsWith(`${pkg}/`)
      )
      const message = `cognia-agent: ${args.path} is not available in the CLI (${CLI_UNAVAILABLE_PACKAGES[name]})`
      return { contents: `throw new Error(${JSON.stringify(message)})`, loader: "js" }
    })
  },
}

// Load the i18n aggregate messages as DEFAULT-ONLY JSON modules. esbuild's
// json loader also emits a named export per top-level key, and the messages
// contain an `eval` namespace — `var eval = ...` is a SyntaxError in the
// strict-mode ESM chunk, which crashed `cognia-agent serve` at the runtimes
// import (ADR-0059 T-B3 hand-run). Default-only sidesteps the reserved names.
export const jsonDefaultOnlyPlugin = {
  name: "json-default-only-messages",
  setup(build) {
    build.onLoad({ filter: /i18n[\\/]messages[\\/].+\.json$/ }, async (args) => {
      const { readFile } = await import("node:fs/promises")
      const raw = await readFile(args.path, "utf8")
      return { contents: `export default ${raw}`, loader: "js" }
    })
  },
}

// The RPC protocol is imported from the standalone @cognia/agent source so the
// client and host share one schema map. Unlike the app's ordinary npm runtime
// dependencies, its validator belongs to the host wire contract and must remain
// available after the CLI bundle is copied into a platform host package.
export function createBundleAgentProtocolDependenciesPlugin(root) {
  return {
    name: "bundle-agent-protocol-dependencies",
    setup(build) {
      build.onResolve({ filter: /^valibot$/ }, () => ({
        path: path.join(root, "packages/agent/node_modules/valibot/dist/index.mjs"),
      }))
    },
  }
}

/**
 * SheetJS is published on its own server, not on npm. npm 12 refuses to install
 * a package from a URL unless the user allows it, so as a dependency it would
 * make the whole CLI uninstallable; the bundle carries it instead.
 */
export function createBundleSheetJsPlugin(root) {
  return {
    name: "bundle-sheetjs",
    setup(build) {
      build.onResolve({ filter: /^xlsx$/ }, () => ({
        path: path.join(root, "node_modules/xlsx/xlsx.mjs"),
      }))
    },
  }
}

/** Dependencies npm 12 does not install by default: anything that is not a registry version. */
export function remoteCliDependencies(manifest) {
  return Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })
    .filter(([, range]) => /[:/]/.test(range) && !/^(catalog|workspace|npm):/.test(range))
    .map(([name]) => name)
}

/** The plugin list, in the order the CLI bundle has always used. */
export function createCliEsbuildPlugins(root) {
  return [
    createBundleAgentProtocolDependenciesPlugin(root),
    createBundleSheetJsPlugin(root),
    stubNextPlugin,
    stubUnavailablePackagesPlugin,
    jsonDefaultOnlyPlugin,
  ]
}

// The CLI and its workers do not render browser assets. esbuild's more
// specific CSS Modules loader wins over ".css" unless overridden as well.
export const CLI_ASSET_LOADERS = {
  ".ttf": "empty",
  ".css": "empty",
  ".module.css": "empty",
  ".svg": "empty",
  ".woff": "empty",
  ".woff2": "empty",
}

/**
 * The shared esbuild option set. `entry`, `outdir` and `entryNames` vary per
 * caller; everything else is the shipped CLI's configuration.
 */
export function cliEsbuildOptions({ root, entry, outdir, entryNames, banner = true }) {
  return {
    entryPoints: [entry],
    outdir,
    entryNames,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    tsconfig: path.join(root, "tsconfig.json"),
    ...(banner ? { banner: { js: "#!/usr/bin/env node" } } : {}),
    // Code-splitting: dynamic `import()` chains (the desktop option-builder pulls
    // many, some reaching browser-only UI) become lazy chunks loaded only when
    // their code path runs. The entry chunk eagerly imports just what the
    // synchronous command path needs, so `--help` / `config` / a headless `run`
    // never touch the browser-only graph.
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    // npm deps stay external runtime imports (resolved from node_modules) — keeps
    // the bundle small and browser-only packages out of the eager graph.
    packages: "external",
    loader: CLI_ASSET_LOADERS,
    plugins: createCliEsbuildPlugins(root),
    logLevel: "info",
  }
}

export async function loadEsbuild() {
  try {
    return await import("esbuild")
  } catch {
    console.error("esbuild is not installed. Run: pnpm add -D esbuild")
    process.exit(1)
  }
}
