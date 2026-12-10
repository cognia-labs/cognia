/**
 * Gate before Tauri packages `frontendDist` (`out/`): the directory must be the
 * shared web export of this build, and nothing else.
 *
 * It used to check one thing, the profiling marker, and printed "accepted" for
 * a directory that did not exist. Packaging consumes whatever sits in `out/`,
 * and the Capacitor build writes the same directory, so the check reads the
 * build identity the root layout writes into every page (lib/app-version.ts):
 *
 *   - the directory exists and holds an exported `index.html`;
 *   - the page names its build (`<meta name="cognia-build">`);
 *   - the build is the shared `web` variant, not Capacitor's `mobile`;
 *   - it is not an E2E export (test bridges compiled in);
 *   - it is not a profiling export (`.cognia-profile.json`).
 *
 * Usage: node scripts/build/assert-tauri-frontend.mjs [outDir]
 */

import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { readBuildIdentity } from "./lib/build-identity.mjs"

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false
    }
    throw error
  }
}

/**
 * Why `output` must not be packaged, or null when it may.
 * @param {string} output absolute path of the export directory
 */
export async function rejectTauriFrontend(output) {
  const directory = await stat(output).catch(() => null)
  if (!directory?.isDirectory()) return `${output} is not a directory (run pnpm build first)`

  const profile = path.join(output, ".cognia-profile.json")
  if (await exists(profile)) {
    const detail = await readFile(profile, "utf8")
    return `${output} is a profiling frontend: ${detail.trim()}`
  }

  const indexHtml = path.join(output, "index.html")
  if (!(await exists(indexHtml))) return `${output} has no index.html; it is not a static export`
  const identity = readBuildIdentity(await readFile(indexHtml, "utf8"))
  if (!identity) return `${output}/index.html names no build (<meta name="cognia-build">)`
  if (identity.variant !== "web") {
    return `${output} is the ${JSON.stringify(identity.variant)} export, not the shared web export`
  }
  if (identity.e2e === true) return `${output} is an E2E export with test bridges compiled in`
  if (identity.sameOriginHost === true) {
    return `${output} is a Compose same-origin web export, not the shared Tauri/Web export`
  }
  return null
}

async function main() {
  const output = path.resolve(process.argv[2] ?? "out")
  const reason = await rejectTauriFrontend(output)
  if (reason) {
    process.stderr.write(`Tauri packaging rejected the frontend: ${reason}\n`)
    process.exit(1)
  }
  process.stdout.write(`Tauri frontend accepted: ${output}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main()
}
