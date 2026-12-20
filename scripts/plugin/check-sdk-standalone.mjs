#!/usr/bin/env node
// The plugin SDK and the plugin contract must build without host source.
//
// `@cognia/plugin-sdk` used to compile from host source through the `@/*`
// alias: its types were the host's, and its registries were the host's
// modules re-exported. That ties the SDK (and every plugin compiled against it)
// to this checkout. The rule is that the SDK owns no host code: contract types
// belong in `@cognia/plugin-contract`, and capabilities that need the running
// host are neutral facades the host binds at load
// (`lib/plugin/core/sdk-subpath-loaders.ts`).
//
// This gate holds that line for the two packages and for every `@cognia/*`
// package they reach. A file may not reference host source (`@/…`) or reach
// outside its own package with a relative path. The references that remain
// are listed in a baseline that may only shrink, one `file -> specifier` entry
// per occurrence. A reference the baseline does not list fails, even when it
// replaces a listed one in the same file; a listed reference that is gone
// fails too, so the record never overstates what is left.
//
//   node scripts/plugin/check-sdk-standalone.mjs                   # check
//   node scripts/plugin/check-sdk-standalone.mjs --write-baseline  # record current references

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, extname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { moduleReferences } from "./check-author-imports.mjs"

/** The packages that must be standalone; their `@cognia/*` dependencies are followed. */
export const SDK_STANDALONE_ROOTS = ["packages/plugin-sdk", "packages/plugin-contract"]

export const SDK_STANDALONE_BASELINE = "scripts/plugin/sdk-standalone-baseline.json"

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])

function sourceFiles(directory) {
  if (!existsSync(directory)) return []
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (SOURCE_EXTENSIONS.has(extname(entry.name))) files.push(path)
    }
  }
  walk(directory)
  return files.sort()
}

/** `@cognia/name/sub/path` → `name`, or `undefined` for anything else. */
function cogniaPackageName(specifier) {
  const match = /^@cognia\/([^/]+)/.exec(specifier)
  return match?.[1]
}

/**
 * The host references in one file: `@/…` specifiers, and relative specifiers
 * that resolve outside `packageRoot`.
 */
export function findHostReferences(source, file, packageRoot) {
  const found = []
  for (const specifier of moduleReferences(source)) {
    if (specifier.startsWith("@/")) found.push(specifier)
    else if (specifier.startsWith(".")) {
      const target = resolve(dirname(file), specifier)
      if (target !== packageRoot && !target.startsWith(packageRoot + sep)) found.push(specifier)
    }
  }
  return found
}

/**
 * Every package directory the roots reach through `@cognia/*` imports
 * (including the roots that exist), sorted.
 */
export function reachablePackages(repoRoot = process.cwd(), roots = SDK_STANDALONE_ROOTS) {
  const reached = new Set()
  const queue = roots.filter((root) => existsSync(resolve(repoRoot, root)))
  while (queue.length > 0) {
    const root = queue.shift()
    if (reached.has(root)) continue
    reached.add(root)
    for (const file of sourceFiles(resolve(repoRoot, root, "src"))) {
      for (const specifier of moduleReferences(readFileSync(file, "utf8"))) {
        const name = cogniaPackageName(specifier)
        if (!name) continue
        const dir = `packages/${name}`
        if (!reached.has(dir) && existsSync(resolve(repoRoot, dir, "package.json"))) queue.push(dir)
      }
    }
  }
  return [...reached].sort()
}

/**
 * Every host reference across every reachable package's `src/`, as
 * `file -> specifier`, once per occurrence, sorted.
 */
export function hostReferences(repoRoot = process.cwd(), roots = SDK_STANDALONE_ROOTS) {
  const references = []
  for (const pkg of reachablePackages(repoRoot, roots)) {
    const packageRoot = resolve(repoRoot, pkg)
    for (const file of sourceFiles(join(packageRoot, "src"))) {
      const name = relative(repoRoot, file).split(sep).join("/")
      for (const specifier of findHostReferences(readFileSync(file, "utf8"), file, packageRoot))
        references.push(`${name} -> ${specifier}`)
    }
  }
  return references.sort()
}

export function readSdkStandaloneBaseline(repoRoot = process.cwd()) {
  const path = resolve(repoRoot, SDK_STANDALONE_BASELINE)
  if (!existsSync(path)) return []
  const { references } = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(references) || references.some((entry) => typeof entry !== "string"))
    throw new Error(
      `${SDK_STANDALONE_BASELINE}: "references" must be a list of "file -> specifier" strings`
    )
  return references
}

function tally(entries) {
  const counts = new Map()
  for (const entry of entries) counts.set(entry, (counts.get(entry) ?? 0) + 1)
  return counts
}

/**
 * Compare the references with the baseline, occurrence by occurrence.
 *
 * @returns {{ regressed: string[], stale: string[], total: number, files: number }}
 *   `regressed` — references the baseline does not list (or lists fewer times).
 *   `stale`     — listed references that are gone (remove them from the baseline).
 */
export function checkSdkStandalone(repoRoot = process.cwd(), roots = SDK_STANDALONE_ROOTS) {
  const references = hostReferences(repoRoot, roots)
  const found = tally(references)
  const allowed = tally(readSdkStandaloneBaseline(repoRoot))
  const regressed = []
  const stale = []
  for (const [reference, count] of found) {
    const listed = allowed.get(reference) ?? 0
    if (count > listed) regressed.push(`${reference}: ${count} occurrence(s), baseline ${listed}`)
  }
  for (const [reference, listed] of allowed) {
    const count = found.get(reference) ?? 0
    if (count < listed) stale.push(`${reference}: ${count} occurrence(s), baseline ${listed}`)
  }
  const files = new Set(references.map((reference) => reference.split(" -> ")[0]))
  return { regressed, stale, total: references.length, files: files.size }
}

export function writeSdkStandaloneBaseline(repoRoot = process.cwd(), roots = SDK_STANDALONE_ROOTS) {
  const references = hostReferences(repoRoot, roots)
  writeFileSync(
    resolve(repoRoot, SDK_STANDALONE_BASELINE),
    `${JSON.stringify(
      {
        $comment:
          "Host-source references left in the plugin SDK, the plugin contract, and the @cognia packages they reach, one `file -> specifier` entry per occurrence. The list may only shrink — see scripts/plugin/check-sdk-standalone.mjs.",
        references,
      },
      null,
      2
    )}\n`
  )
  return references
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--write-baseline")) {
    const references = writeSdkStandaloneBaseline()
    console.log(`[sdk-standalone] baseline: ${references.length} host reference(s)`)
  } else {
    const { regressed, stale, total, files } = checkSdkStandalone()
    for (const line of regressed) console.error(`[sdk-standalone] new    ${line}`)
    for (const line of stale) console.error(`[sdk-standalone] gone   ${line}`)
    if (regressed.length > 0 || stale.length > 0) {
      console.error(
        "[sdk-standalone] the plugin SDK must not gain host references; if one is gone, run `pnpm plugin:sdk:standalone:baseline` to lock it in."
      )
      process.exitCode = 1
    } else {
      console.log(
        total === 0
          ? "[sdk-standalone] OK: the plugin SDK and the packages it reaches reference no host source."
          : `[sdk-standalone] OK: ${total} host reference(s) left in ${files} file(s), each one baselined.`
      )
    }
  }
}
