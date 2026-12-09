#!/usr/bin/env node
/**
 * Stage a pruned desktop `frontendDist` from Next.js's static export (`out/`)
 * into `src-tauri/resources/frontend-dist/` before `tauri build`.
 *
 * The shared `out/` directory stays untouched for Web/Cloudflare deployments.
 * Desktop staging drops only verified non-runtime or duplicated payload:
 *   - `plugins/<id>/**` mirrors whose runtime copy already exists under
 *     `_cognia/builtin-plugins/<id>/resources/` (preserving Next.js `/plugins`
 *     route files such as `plugins/__next.*.txt` and `plugins/index.html`);
 *   - PWA Service Worker bundles (`sw.js`, `sw.js.map`, `swe-worker-*.js*`),
 *     which Tauri desktop never registers;
 *   - `monaco/vs/.monaco-version` freshness markers and `.DS_Store` files;
 *   - non-runtime `marketing/` posters and legacy `icons/.../png/` duplicates
 *     when their `webp/` runtime directory is present.
 *
 * Usage: node scripts/build/stage-tauri-frontend.mjs [sourceDir] [outDir]
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { rejectTauriFrontend } from "./assert-tauri-frontend.mjs"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "../..")
export const DEFAULT_SOURCE_REL = "out"
export const DEFAULT_OUT_REL = path.join("src-tauri", "resources", "frontend-dist")

const ROOT_EXCLUDED_FILES = new Set(["sw.js", "sw.js.map", "monaco/vs/.monaco-version"])
const SW_WORKER_PATTERN = /^swe-worker-[^/]+\.js(?:\.map)?$/

/**
 * Inspect `sourceDir` once to determine which conditional exclusions are safe
 * (e.g. only prune `plugins/<id>/` when `_cognia/builtin-plugins/<id>/resources/`
 * is actually present in the same export).
 */
export function buildExclusionContext(sourceDir) {
  const duplicatePluginMirrors = new Set()
  const pluginsDir = path.join(sourceDir, "plugins")
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const builtinResources = path.join(
        sourceDir,
        "_cognia",
        "builtin-plugins",
        entry.name,
        "resources"
      )
      if (fs.existsSync(builtinResources) && fs.statSync(builtinResources).isDirectory()) {
        duplicatePluginMirrors.add(entry.name)
      }
    }
  }

  const mobileSpotWebpNames = listWebpBasenames(
    path.join(sourceDir, "icons", "cognia-mobile-spots", "webp")
  )
  const agentTeamWebpNames = listWebpBasenames(
    path.join(sourceDir, "icons", "cognia-agent-team", "webp")
  )

  return {
    duplicatePluginMirrors,
    mobileSpotWebpNames,
    agentTeamWebpNames,
  }
}

function listWebpBasenames(dir) {
  const names = new Set()
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return names
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith(".webp")) names.add(name.slice(0, -".webp".length))
  }
  return names
}

/**
 * Decide whether a POSIX relative path inside `out/` should be omitted from the
 * desktop `frontendDist`.
 */
export function isExcludedTauriFrontendPath(relativePosix, context) {
  const segments = relativePosix.split("/")
  if (segments[segments.length - 1] === ".DS_Store") return true
  if (ROOT_EXCLUDED_FILES.has(relativePosix)) return true
  if (SW_WORKER_PATTERN.test(relativePosix)) return true
  if (segments[0] === "marketing" && segments.length > 1) return true

  if (segments[0] === "plugins" && segments.length >= 2) {
    // Only skip verified duplicate plugin asset subdirectories; preserve
    // Next.js `/plugins` route files (`plugins/__next.*.txt`, `plugins/index.html`).
    if (context.duplicatePluginMirrors.has(segments[1])) return true
  }

  if (relativePosix.startsWith("icons/cognia-mobile-spots/png/") && relativePosix.endsWith(".png")) {
    const base = path.posix.basename(relativePosix, ".png")
    if (context.mobileSpotWebpNames.has(base)) return true
  }
  if (relativePosix.startsWith("icons/cognia-agent-team/png/") && relativePosix.endsWith(".png")) {
    const base = path.posix.basename(relativePosix, ".png")
    if (context.agentTeamWebpNames.has(base)) return true
  }

  return false
}

function linkOrCopyFile(src, dst) {
  try {
    fs.linkSync(src, dst)
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined
    if (code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "EMLINK" || code === "ENOTSUP") {
      fs.copyFileSync(src, dst)
      return
    }
    throw error
  }
}

function walkAndStage(srcRoot, dstRoot, relPrefix, context, stats) {
  const currentSrc = relPrefix ? path.join(srcRoot, relPrefix) : srcRoot
  const entries = fs.readdirSync(currentSrc, { withFileTypes: true })
  for (const entry of entries) {
    const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    const srcPath = path.join(currentSrc, entry.name)
    const dstPath = path.join(dstRoot, relPosix)

    if (entry.isSymbolicLink()) {
      throw new Error(`stage-tauri-frontend: refusing symlink in static export: ${relPosix}`)
    }

    if (entry.isDirectory()) {
      // Fast-path skip entire excluded directories without descending into files
      // other than to tally pruned byte counts.
      if (isExcludedTauriFrontendPath(`${relPosix}/_`, context)) {
        tallyTree(srcPath, stats)
        continue
      }
      fs.mkdirSync(dstPath, { recursive: true })
      walkAndStage(srcRoot, dstRoot, relPosix, context, stats)
      continue
    }

    if (!entry.isFile()) {
      throw new Error(`stage-tauri-frontend: unsupported filesystem entry: ${relPosix}`)
    }

    const size = fs.statSync(srcPath).size
    if (isExcludedTauriFrontendPath(relPosix, context)) {
      stats.prunedFiles += 1
      stats.prunedBytes += size
      continue
    }

    fs.mkdirSync(path.dirname(dstPath), { recursive: true })
    linkOrCopyFile(srcPath, dstPath)
    stats.stagedFiles += 1
    stats.stagedBytes += size
  }
}

function tallyTree(dirPath, stats) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      tallyTree(full, stats)
    } else if (entry.isFile()) {
      stats.prunedFiles += 1
      stats.prunedBytes += fs.statSync(full).size
    }
  }
}

export async function stageTauriFrontend({
  root = DEFAULT_ROOT,
  sourceDir = path.join(root, DEFAULT_SOURCE_REL),
  outDir = path.join(root, DEFAULT_OUT_REL),
  quiet = false,
} = {}) {
  const resolvedSource = path.resolve(sourceDir)
  const resolvedOut = path.resolve(outDir)
  if (resolvedSource === resolvedOut) {
    throw new Error("stage-tauri-frontend: sourceDir and outDir must differ")
  }

  const sourceRejection = await rejectTauriFrontend(resolvedSource)
  if (sourceRejection) {
    throw new Error(`stage-tauri-frontend: invalid source export: ${sourceRejection}`)
  }

  const context = buildExclusionContext(resolvedSource)
  const parent = path.dirname(resolvedOut)
  fs.mkdirSync(parent, { recursive: true })
  const staging = fs.mkdtempSync(path.join(parent, ".frontend-dist-stage-"))
  const stats = {
    stagedFiles: 0,
    stagedBytes: 0,
    prunedFiles: 0,
    prunedBytes: 0,
    duplicatePluginMirrors: [...context.duplicatePluginMirrors].sort(),
  }

  try {
    walkAndStage(resolvedSource, staging, "", context, stats)

    const stagedRejection = await rejectTauriFrontend(staging)
    if (stagedRejection) {
      throw new Error(`stage-tauri-frontend: staged output failed verification: ${stagedRejection}`)
    }

    // Remove empty directories that only contained excluded files (e.g. empty `plugins/`).
    pruneEmptyDirs(staging, staging)

    fs.rmSync(resolvedOut, { recursive: true, force: true })
    fs.renameSync(staging, resolvedOut)
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }

  if (!quiet) {
    const relOut = path.relative(root, resolvedOut) || resolvedOut
    console.log(
      `[stage-tauri-frontend] staged ${relOut} (${(stats.stagedBytes / 1024 / 1024).toFixed(1)} MB, ${stats.stagedFiles} files; pruned ${(stats.prunedBytes / 1024 / 1024).toFixed(1)} MB, ${stats.prunedFiles} files)`
    )
  }

  return { outDir: resolvedOut, ...stats }
}

function pruneEmptyDirs(dir, rootDir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dir, entry.name), rootDir)
    }
  }
  if (dir !== rootDir && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceArg, outArg] = process.argv.slice(2)
  await stageTauriFrontend({
    sourceDir: sourceArg ? path.resolve(sourceArg) : undefined,
    outDir: outArg ? path.resolve(outArg) : undefined,
  })
}
