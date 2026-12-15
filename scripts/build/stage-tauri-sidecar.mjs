#!/usr/bin/env node

/**
 * Assemble a pruned, esbuild-bundled sidecar staging tree for Tauri release
 * builds at `src-tauri/resources/sidecar/`.
 *
 * Historically `src-tauri/tauri.conf.json` shipped raw `../sidecar/node_modules/**`,
 * `../sidecar/webclone/node_modules/**`, and `../sidecar/vscode-ext-host/node_modules/**`,
 * copying ~917 MB of dev dependencies (`typescript` × 2 = 45 MB, `esbuild` = 20 MB),
 * sourcemaps (56 MB), `.d.ts` declarations (40 MB), Windows `.pdb` debug symbols
 * (~40 MB), duplicate `tree-sitter-wasms` (49 MB), unused `@napi-rs/canvas` (28 MB),
 * `effect` (60 MB), and C sources into every desktop installer.
 *
 * This script mirrors the proven CLI sidecar packaging pipeline
 * (`scripts/build/build-cli-binary.mjs`):
 *   1. Bundles the ESM sidecar entries (`agent-host-core.mjs` + shims for
 *      `agent-host.mjs` & `claude-host.mjs`, `cognia-tool-bridge.mjs`,
 *      `mcp-oauth-helper.mjs`, `mcp-stdio-relay.mjs`) with esbuild, keeping only
 *      native/dynamic-require externals in `node_modules/`.
 *   2. Copies only the minimal runtime closure + target-platform Claude SDK
 *      runtime + `ast-grep` binary + pre-copied code-graph `.wasm` grammars.
 *   3. Copies only runtime dependencies for `vscode-ext-host` and `webclone`
 *      (zero `typescript` / `@types` devDependencies).
 *   4. Strips sourcemaps, `.d.ts`, debug symbols, C sources, wrong-OS prebuilds,
 *      tests, docs, and unused optional `@napi-rs/canvas` packages.
 *   5. Stages the target-specific native agent closure so Rust's embedded
 *      SHA-256 pin verification (`crates/cognia-external-agent/src/native_bridge.rs`)
 *      passes unchanged, and preserves `REQUIRED_SIDECAR_ENTRIES`
 *      (`agent-host.mjs`, `package.json`, `src`, `node_modules`).
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"

import { copyRuntimeClosure } from "./lib/copy-runtime-closure.mjs"
import { sidecarVersionDefines } from "./lib/sidecar-version-info.mjs"
import { stageClaudeRuntime } from "./lib/stage-claude-runtime.mjs"
import { stagePiExtension } from "./lib/stage-pi-extension.mjs"
import { stageNativeAgentBridges } from "./lib/stage-native-agent-bridges.mjs"
import { createWebcloneBundlePlugin } from "./lib/webclone-bundle-plugin.mjs"
import { npmBinaryPath } from "../../sidecar/src/tools/builtin/ast-grep/binary.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = path.resolve(__dirname, "../..")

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
 * Heavy/native runtime dependencies left external by esbuild.
 * Unlike `build-cli-binary.mjs`, `tree-sitter-wasms` (49 MB) is omitted here
 * because `copy-codegraph-grammars.mjs` already copies the exact ~5.8 MB
 * language subset into `grammars/` beside the bundled sidecar entry.
 */
export const TAURI_SIDECAR_EXTERNALS = [
  "@anthropic-ai/claude-agent-sdk",
  "node-pty",
  "pdfjs-dist",
  "better-sqlite3",
  "web-tree-sitter",
  "undici",
]

/** Runtime dependency closure of `@cognia/vscode-ext-host` (no TypeScript/@types). */
export const VSCODE_HOST_RUNTIME_DEPS = [
  "balanced-match",
  "brace-expansion",
  "minimatch",
  "semver",
  "vscode-jsonrpc",
  "vscode-languageclient",
  "vscode-languageserver-protocol",
  "vscode-languageserver-types",
]

const PRUNABLE_DIR_NAMES = new Set([
  "test",
  "tests",
  "__tests__",
  "docs",
  "doc",
  "example",
  "examples",
  "bench",
  "benchmarks",
  "ai-docs",
  ".github",
])

const PRUNABLE_EXTENSIONS = [
  ".map",
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".pdb",
  ".lib",
  ".exp",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".gyp",
  ".gypi",
]

const EXCLUDED_OPTIONAL_PREFIXES = ["@napi-rs/canvas"]

function isLicenseOrNotice(name) {
  return /^(?:license|licence|notice)/i.test(name)
}

function shouldKeepPrebuildEntry(entryName, platform, arch) {
  const stem = entryName.toLowerCase().replace(/\.(node|tar\.gz)$/, "")
  const target = `${platform}-${arch}`.toLowerCase()
  if (stem === target) return true
  if (platform === "darwin" && (stem === "darwin" || stem === "darwin-universal")) return true
  if (platform === "linux" && stem === `linuxmusl-${arch}`.toLowerCase()) return true
  if (stem.startsWith(`${target}-`)) return true
  return false
}

/**
 * Deterministically strip non-runtime packaging residue from a staged
 * `node_modules` directory. Never touches `native-agents` (which is SHA-256
 * pinned in Rust).
 */
export function pruneNodeModulesForTarget(
  nodeModulesDir,
  { platform = process.platform, arch = process.arch } = {}
) {
  const stats = { removedFiles: 0, removedDirs: 0, removedBytes: 0 }
  if (!fs.existsSync(nodeModulesDir)) return stats

  const measureTree = (target) => {
    let bytes = 0
    const walkSize = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) walkSize(full)
        else if (entry.isFile()) bytes += fs.statSync(full).size
      }
    }
    const st = fs.lstatSync(target)
    if (st.isDirectory()) walkSize(target)
    else if (st.isFile()) bytes += st.size
    return bytes
  }

  const removeDir = (dir) => {
    stats.removedBytes += measureTree(dir)
    stats.removedDirs += 1
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const removeFile = (file) => {
    const st = fs.lstatSync(file)
    if (st.isFile()) stats.removedBytes += st.size
    stats.removedFiles += 1
    fs.rmSync(file, { force: true })
  }

  // Strip unused optional peer packages such as @napi-rs/canvas* (28 MB Skia).
  const napiDir = path.join(nodeModulesDir, "@napi-rs")
  if (fs.existsSync(napiDir)) {
    for (const entry of fs.readdirSync(napiDir, { withFileTypes: true })) {
      const pkgName = `@napi-rs/${entry.name}`
      if (EXCLUDED_OPTIONAL_PREFIXES.some((prefix) => pkgName.startsWith(prefix))) {
        removeDir(path.join(napiDir, entry.name))
      }
    }
    if (fs.existsSync(napiDir) && fs.readdirSync(napiDir).length === 0) {
      fs.rmdirSync(napiDir)
    }
  }

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (PRUNABLE_DIR_NAMES.has(entry.name)) {
          removeDir(full)
          continue
        }
        if (entry.name === "prebuilds") {
          for (const child of fs.readdirSync(full, { withFileTypes: true })) {
            const childPath = path.join(full, child.name)
            if (!shouldKeepPrebuildEntry(child.name, platform, arch)) {
              if (child.isDirectory()) removeDir(childPath)
              else if (child.isFile()) removeFile(childPath)
            }
          }
          walk(full)
          continue
        }
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (
        PRUNABLE_EXTENSIONS.some((ext) => lower.endsWith(ext)) ||
        (lower.endsWith(".md") && !isLicenseOrNotice(entry.name))
      ) {
        removeFile(full)
      }
    }
  }

  // Sidecar PDF text extraction only loads `pdfjs-dist/legacy/build/pdf.mjs`;
  // the modern browser build and PDF.js web viewer assets are unused at runtime.
  for (const unusedPdfDir of ["pdfjs-dist/build", "pdfjs-dist/web"]) {
    const candidate = path.join(nodeModulesDir, unusedPdfDir)
    if (fs.existsSync(candidate)) removeDir(candidate)
  }

  // ConPTY vendor binaries are Windows-only.
  if (platform !== "win32") {
    const conptyDir = path.join(nodeModulesDir, "node-pty/third_party/conpty")
    if (fs.existsSync(conptyDir)) removeDir(conptyDir)
  }

  walk(nodeModulesDir)
  return stats
}

function copyFilteredDir(srcDir, destDir, { excludeTests = true } = {}) {
  fs.mkdirSync(destDir, { recursive: true })
  fs.cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const base = path.basename(src)
      if (excludeTests && /\.test\.[cm]?[jt]sx?$/.test(base)) return false
      return true
    },
  })
}

function dirSizeBytes(dir) {
  if (!fs.existsSync(dir)) return 0
  let total = 0
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) total += fs.statSync(full).size
    }
  }
  walk(dir)
  return total
}

/**
 * Resolve target platform/arch from Tauri's cross-compile env var
 * (`TAURI_ENV_TARGET_TRIPLE`) or fall back to the host.
 */
export function resolveTargetPlatformArch(
  targetTriple = process.env.TAURI_ENV_TARGET_TRIPLE ?? process.env.CARGO_BUILD_TARGET
) {
  if (!targetTriple) return { platform: process.platform, arch: process.arch }
  const lower = targetTriple.toLowerCase()
  const platform = lower.includes("apple-darwin")
    ? "darwin"
    : lower.includes("windows")
      ? "win32"
      : lower.includes("linux")
        ? "linux"
        : process.platform
  const arch =
    lower.startsWith("aarch64-") || lower.startsWith("arm64-")
      ? "arm64"
      : lower.startsWith("x86_64-")
        ? "x64"
        : process.arch
  return { platform, arch }
}

/** Mirror dsh_runtime::RUNTIME_ARTIFACTS in the fresh, target-specific staging tree. */
export function stageDshRuntime(root, stagingDir, platform, arch) {
  const relative = "packages/agent-dsh/runtime"
  const files = [
    "package.json",
    "launcher.mjs",
    "managed-plugins.mjs",
    "host.root.yml",
    "host.sdk-readonly.yml",
    "host.sdk-workspace.yml",
    "host.acp.yml",
  ]
  // stage-dsh-ops-runtime produces a native reader only on these targets.
  if (["darwin", "linux"].includes(platform) && ["arm64", "x64"].includes(arch)) {
    const worker = `ops-worker-${platform}-${arch}`
    files.push(worker, `${worker}.json`, `${worker}.LICENSE`)
  }
  const destination = path.join(stagingDir, relative)
  fs.mkdirSync(destination, { recursive: true })
  for (const file of files) {
    fs.copyFileSync(path.join(root, relative, file), path.join(destination, file))
  }
}

/**
 * Build and stage the pruned Tauri desktop sidecar into `outDir` (default:
 * `src-tauri/resources/sidecar`).
 */
export async function stageTauriSidecar({
  root = DEFAULT_ROOT,
  outDir = path.join(root, "src-tauri", "resources", "sidecar"),
  platform,
  arch,
  log = (line) => console.log(line),
} = {}) {
  const resolved = resolveTargetPlatformArch()
  const targetPlatform = platform ?? resolved.platform
  const targetArch = arch ?? resolved.arch

  const sidecarRoot = path.join(root, "sidecar")
  const sidecarNodeModules = path.join(sidecarRoot, "node_modules")
  if (!fs.existsSync(sidecarNodeModules)) {
    throw new Error(`stage-tauri-sidecar: ${path.relative(root, sidecarNodeModules)} is missing`)
  }

  const parent = path.dirname(outDir)
  fs.mkdirSync(parent, { recursive: true })
  const stagingDir = fs.mkdtempSync(path.join(parent, ".sidecar-stage-"))

  try {
    // 1. Minimal runtime package.json (required by Node ESM + Rust completeness check).
    const srcPkg = JSON.parse(fs.readFileSync(path.join(sidecarRoot, "package.json"), "utf8"))
    fs.writeFileSync(
      path.join(stagingDir, "package.json"),
      JSON.stringify(
        {
          name: srcPkg.name ?? "cognia-claude-sidecar",
          version: srcPkg.version ?? "0.1.0",
          private: true,
          type: "module",
          main: "agent-host.mjs",
        },
        null,
        2
      ) + "\n"
    )

    // 2. Bundle ESM sidecar entries once; `agent-host.mjs` and `claude-host.mjs`
    //    share `agent-host-core.mjs` so the host bundle is not emitted twice.
    const webclonePlugin = createWebcloneBundlePlugin({ root })
    const defines = sidecarVersionDefines(root)

    await esbuild.build({
      entryPoints: [path.join(sidecarRoot, "src/entry/agent-host.ts")],
      outfile: path.join(stagingDir, "agent-host-core.mjs"),
      define: defines,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      minifySyntax: true,
      minifyWhitespace: true,
      external: TAURI_SIDECAR_EXTERNALS,
      plugins: [webclonePlugin],
      banner: { js: CREATE_REQUIRE_BANNER },
      loader: ASSET_LOADERS,
      logLevel: "warning",
    })

    const hostEntryShim = [
      "// Thin entry shim sharing bundled agent-host-core.mjs.",
      'export * from "./agent-host-core.mjs"',
      'import { runAgentHostEntry } from "./agent-host-core.mjs"',
      "runAgentHostEntry(import.meta.url)",
      "",
    ].join("\n")
    fs.writeFileSync(path.join(stagingDir, "agent-host.mjs"), hostEntryShim)
    fs.writeFileSync(path.join(stagingDir, "claude-host.mjs"), hostEntryShim)

    await esbuild.build({
      entryPoints: [path.join(sidecarRoot, "cognia-tool-bridge.mjs")],
      outfile: path.join(stagingDir, "cognia-tool-bridge.mjs"),
      define: defines,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      minifySyntax: true,
      minifyWhitespace: true,
      external: TAURI_SIDECAR_EXTERNALS,
      plugins: [webclonePlugin],
      banner: { js: CREATE_REQUIRE_BANNER },
      loader: ASSET_LOADERS,
      logLevel: "warning",
    })

    await esbuild.build({
      entryPoints: [path.join(sidecarRoot, "mcp-oauth-helper.mjs")],
      outfile: path.join(stagingDir, "mcp-oauth-helper.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      minifySyntax: true,
      minifyWhitespace: true,
      external: ["undici"],
      banner: { js: CREATE_REQUIRE_BANNER },
      logLevel: "warning",
    })

    await esbuild.build({
      entryPoints: [path.join(sidecarRoot, "mcp-stdio-relay.mjs")],
      outfile: path.join(stagingDir, "mcp-stdio-relay.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      minifySyntax: true,
      minifyWhitespace: true,
      external: ["undici"],
      banner: { js: CREATE_REQUIRE_BANNER },
      logLevel: "warning",
    })

    // Already-bundled MCP sidecars (produced by prebuild).
    for (const prebuilt of ["cognia-mcp.mjs", "a2ui-mcp.mjs"]) {
      const src = path.join(sidecarRoot, prebuilt)
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(stagingDir, prebuilt))
      }
    }

    // 3. Required runtime data files & minimal `src/` tree (satisfies
    //    REQUIRED_SIDECAR_ENTRIES and bundled `import.meta.url` lookups).
    // Copy run-code sandbox child beside bundled agent-host-core.mjs so
    // `new URL("./sandbox-child.ts", import.meta.url)` resolves in packaged builds.
    const sandboxChild = path.join(sidecarRoot, "src/tools/builtin/run-code/sandbox-child.ts")
    if (!fs.existsSync(sandboxChild)) {
      throw new Error(`stage-tauri-sidecar: missing ${path.relative(root, sandboxChild)}`)
    }
    fs.copyFileSync(sandboxChild, path.join(stagingDir, "sandbox-child.ts"))

    const schemaSql = path.join(sidecarRoot, "src/services/code-graph/schema.sql")
    if (!fs.existsSync(schemaSql)) {
      throw new Error(`stage-tauri-sidecar: missing ${path.relative(root, schemaSql)}`)
    }
    fs.copyFileSync(schemaSql, path.join(stagingDir, "schema.sql"))
    const stagedCodeGraphDir = path.join(stagingDir, "src/services/code-graph")
    fs.mkdirSync(stagedCodeGraphDir, { recursive: true })
    fs.copyFileSync(schemaSql, path.join(stagedCodeGraphDir, "schema.sql"))

    // Copy the exact ~5.8 MB subset of tree-sitter grammars staged by
    // `copy-codegraph-grammars.mjs` beside `agent-host-core.mjs` (`grammars/`),
    // avoiding the 49 MB full `tree-sitter-wasms` package.
    const grammarsSrc = path.join(sidecarRoot, "src/services/code-graph/grammars")
    if (fs.existsSync(grammarsSrc)) {
      const grammarsDest = path.join(stagingDir, "grammars")
      fs.mkdirSync(grammarsDest, { recursive: true })
      for (const file of fs.readdirSync(grammarsSrc)) {
        if (file.endsWith(".wasm")) {
          fs.copyFileSync(path.join(grammarsSrc, file), path.join(grammarsDest, file))
        }
      }
    }

    // 4. Auxiliary sidecar directories: codex-app-control, pi-extension,
    //    codeserver-agent-ext, ast-grep, native-agents (verified against SHA-256 pins).
    const codexControlSrc = path.join(sidecarRoot, "codex-app-control")
    if (fs.existsSync(codexControlSrc)) {
      copyFilteredDir(codexControlSrc, path.join(stagingDir, "codex-app-control"))
    }

    stagePiExtension({ root, sidecarOutDir: stagingDir })
    stageDshRuntime(root, stagingDir, targetPlatform, targetArch)

    const vsixSrcDir = path.join(sidecarRoot, "codeserver-agent-ext")
    const vsixFiles = ["cognia-managed-broker.vsix", "cognia-managed-broker.vsix.sha256"]
    const presentVsix = vsixFiles.filter((f) => fs.existsSync(path.join(vsixSrcDir, f)))
    if (presentVsix.length > 0) {
      if (presentVsix.length !== vsixFiles.length) {
        const missing = vsixFiles.filter((f) => !presentVsix.includes(f)).join(", ")
        throw new Error(`stage-tauri-sidecar: codeserver-agent-ext is missing ${missing}`)
      }
      const vsixDestDir = path.join(stagingDir, "codeserver-agent-ext")
      fs.mkdirSync(vsixDestDir, { recursive: true })
      for (const f of vsixFiles) {
        fs.copyFileSync(path.join(vsixSrcDir, f), path.join(vsixDestDir, f))
      }
    }

    const astGrepSrc = npmBinaryPath(targetPlatform, targetArch)
    if (astGrepSrc && fs.existsSync(astGrepSrc)) {
      const astGrepDest = path.join(
        stagingDir,
        targetPlatform === "win32" ? "ast-grep.exe" : "ast-grep"
      )
      fs.copyFileSync(astGrepSrc, astGrepDest)
      if (targetPlatform !== "win32") fs.chmodSync(astGrepDest, 0o755)
    }

    stageNativeAgentBridges({ root, sidecarOutDir: stagingDir, platform: targetPlatform, arch: targetArch })

    // 5. Pruned sidecar `node_modules/` (externals + webclone runtime closure +
    //    target-platform Claude runtime).
    const destNodeModules = path.join(stagingDir, "node_modules")
    fs.mkdirSync(destNodeModules, { recursive: true })

    const presentExternals = TAURI_SIDECAR_EXTERNALS.filter((dep) =>
      fs.existsSync(path.join(sidecarNodeModules, dep))
    )
    copyRuntimeClosure({
      names: presentExternals,
      fromDir: sidecarRoot,
      destNodeModules,
    })

    // 6. Webclone standalone runner (`webclone/dist/runner.js`) + runtime deps
    //    shared into `<sidecar>/node_modules` (zero `typescript` / `@types`).
    const webcloneSrc = path.join(sidecarRoot, "webclone")
    if (fs.existsSync(path.join(webcloneSrc, "dist", "runner.js"))) {
      const webcloneDest = path.join(stagingDir, "webclone")
      fs.mkdirSync(webcloneDest, { recursive: true })
      fs.copyFileSync(
        path.join(webcloneSrc, "package.json"),
        path.join(webcloneDest, "package.json")
      )
      copyFilteredDir(path.join(webcloneSrc, "dist"), path.join(webcloneDest, "dist"))
      if (fs.existsSync(path.join(webcloneSrc, "node_modules"))) {
        const webclonePkg = JSON.parse(
          fs.readFileSync(path.join(webcloneSrc, "package.json"), "utf8")
        )
        const webcloneDeps = Object.keys(webclonePkg.dependencies ?? {})
        if (webcloneDeps.length > 0) {
          copyRuntimeClosure({
            names: webcloneDeps,
            fromDir: webcloneSrc,
            destNodeModules,
          })
        }
      }
    }

    // Stage target-platform Claude SDK runtime (`@anthropic-ai/claude-agent-sdk-<os>-<arch>`).
    stageClaudeRuntime({
      root,
      nodeModulesDir: destNodeModules,
      platform: targetPlatform,
      arch: targetArch,
    })

    const sidecarPruneStats = pruneNodeModulesForTarget(destNodeModules, {
      platform: targetPlatform,
      arch: targetArch,
    })

    // 7. VS Code extension host (`vscode-ext-host/dist/host.js`) + ONLY its
    //    8 runtime dependencies (zero `typescript` 22.6 MB / `@types` 8.1 MB).
    const vscodeSrc = path.join(sidecarRoot, "vscode-ext-host")
    if (fs.existsSync(path.join(vscodeSrc, "dist", "host.js"))) {
      const vscodeDest = path.join(stagingDir, "vscode-ext-host")
      fs.mkdirSync(vscodeDest, { recursive: true })
      fs.copyFileSync(path.join(vscodeSrc, "package.json"), path.join(vscodeDest, "package.json"))
      copyFilteredDir(path.join(vscodeSrc, "dist"), path.join(vscodeDest, "dist"))
      const vscodeSrcModules = path.join(vscodeSrc, "node_modules")
      const vscodeDestModules = path.join(vscodeDest, "node_modules")
      fs.mkdirSync(vscodeDestModules, { recursive: true })
      for (const dep of VSCODE_HOST_RUNTIME_DEPS) {
        const depSrc = path.join(vscodeSrcModules, dep)
        if (!fs.existsSync(depSrc)) {
          throw new Error(`stage-tauri-sidecar: missing VS Code host runtime dependency ${dep}`)
        }
        fs.cpSync(depSrc, path.join(vscodeDestModules, dep), {
          recursive: true,
          dereference: true,
        })
      }
      pruneNodeModulesForTarget(vscodeDestModules, {
        platform: targetPlatform,
        arch: targetArch,
      })
    }

    // Atomic swap into `outDir`.
    const backupDir = fs.existsSync(outDir)
      ? path.join(parent, `.sidecar-prev-${process.pid}-${Date.now()}`)
      : null
    if (backupDir) fs.renameSync(outDir, backupDir)
    try {
      fs.renameSync(stagingDir, outDir)
    } catch (error) {
      if (backupDir && fs.existsSync(backupDir)) fs.renameSync(backupDir, outDir)
      throw error
    }
    if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true })

    const totalBytes = dirSizeBytes(outDir)
    log(
      `[stage-tauri-sidecar] staged ${path.relative(root, outDir)} (${(totalBytes / 1024 / 1024).toFixed(1)} MB; pruned ${(sidecarPruneStats.removedBytes / 1024 / 1024).toFixed(1)} MB from node_modules)`
    )
    return { outDir, totalBytes, pruneStats: sidecarPruneStats }
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageTauriSidecar()
}
