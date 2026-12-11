#!/usr/bin/env node
/**
 * Safe preflight wrapper for `pnpm release:version` (G01, G12).
 *
 * Changesets consumes `.changeset/*.md` files immediately when `changeset version`
 * runs. If prerelease mode uses an unsupported channel tag (such as `canary`,
 * which `getAndroidVersion` rejects because mobile versions only allow
 * `alpha`, `beta`, `rc`) or a changeset names an unknown workspace package,
 * running `changeset version && pnpm version:sync` leaves fragments consumed
 * before failing in `version:sync`.
 *
 * This wrapper validates:
 *   1. Every `.changeset/*.md` file against workspace package names and syntax.
 *   2. `.changeset/pre.json` (when present) uses a mobile-compatible prerelease tag.
 *   3. Planned root `cognia-next` version from `changeset status --output` satisfies
 *      `getAndroidVersion(...)` BEFORE `changeset version` touches the working tree.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { getAndroidVersion } from "../sync/version-sync.mjs"
import { validateChangesets } from "./release-notes.mjs"

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
export const ALLOWED_PRERELEASE_TAGS = new Set(["alpha", "beta", "rc"])

/** Validate `.changeset/pre.json` prerelease tag compatibility with mobile versioning. */
export function validatePrereleaseState(root = DEFAULT_ROOT) {
  const prePath = join(root, ".changeset", "pre.json")
  if (!existsSync(prePath)) return { active: false, tag: null }
  const pre = JSON.parse(readFileSync(prePath, "utf8"))
  if (pre.mode !== "pre") return { active: false, tag: null }
  const tag = typeof pre.tag === "string" ? pre.tag.trim() : ""
  if (!ALLOWED_PRERELEASE_TAGS.has(tag)) {
    throw new Error(
      `Unsupported prerelease tag "${tag}" in .changeset/pre.json. Mobile versioning supports only: ${[...ALLOWED_PRERELEASE_TAGS].join(", ")}. Exit prerelease mode and re-enter with a supported tag before running release:version.`
    )
  }
  return { active: true, tag }
}

/** Validate planned root release version from a parsed `changeset status --output` payload. */
export function validatePlannedRootVersion(statusPayload, rootPackageName = "cognia-next") {
  const releases = Array.isArray(statusPayload?.releases) ? statusPayload.releases : []
  const rootRelease = releases.find((entry) => entry?.name === rootPackageName)
  if (!rootRelease) return null
  getAndroidVersion(rootRelease.newVersion)
  return rootRelease.newVersion
}

/** Run preflight checks without mutating the working tree. */
export function preflightReleaseVersion(root = DEFAULT_ROOT, { runStatus } = {}) {
  const cs = validateChangesets(root)
  if (cs.errors.length > 0) {
    throw new Error(
      `Changeset validation failed before consuming fragments:\n${cs.errors.map((e) => `  - ${e}`).join("\n")}`
    )
  }
  validatePrereleaseState(root)

  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const rootName = rootPkg.name || "cognia-next"

  let statusPayload
  if (runStatus) {
    statusPayload = runStatus()
  } else {
    const dir = mkdtempSync(join(tmpdir(), "cognia-release-preflight-"))
    const statusPath = join(dir, "status.json")
    try {
      const res = spawnSync("pnpm", ["exec", "changeset", "status", "--output", statusPath], {
        cwd: root,
        encoding: "utf8",
      })
      if (res.status !== 0) {
        throw new Error(`changeset status failed:\n${res.stderr || res.stdout}`)
      }
      statusPayload = JSON.parse(readFileSync(statusPath, "utf8"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const plannedRootVersion = validatePlannedRootVersion(statusPayload, rootName)
  return { totalChangesets: cs.total, plannedRootVersion }
}

export function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes("--dry-run")
  const preflight = preflightReleaseVersion(DEFAULT_ROOT)
  console.log(
    `[release:version] preflight passed (${preflight.totalChangesets} changeset(s)` +
      (preflight.plannedRootVersion ? `, planned root ${preflight.plannedRootVersion}` : "") +
      ")"
  )
  if (dryRun) return

  const versionRun = spawnSync("pnpm", ["exec", "changeset", "version"], {
    cwd: DEFAULT_ROOT,
    stdio: "inherit",
  })
  if (versionRun.status !== 0) process.exit(versionRun.status ?? 1)

  const syncRun = spawnSync("pnpm", ["run", "version:sync"], {
    cwd: DEFAULT_ROOT,
    stdio: "inherit",
  })
  if (syncRun.status !== 0) process.exit(syncRun.status ?? 1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`[release:version] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
