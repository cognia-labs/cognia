/**
 * Detects that the CLI on disk is no longer the one a long-running worker
 * daemon was started from.
 *
 * `npm i -g @cognia/agent-cli` swaps the files under a daemon without touching
 * the running process, so without this a fleet keeps executing runs on last
 * month's code. Node cannot reload itself; the daemon has to be restarted.
 */

import fs from "node:fs"
import path from "node:path"

const PACKAGE_NAME = "@cognia/agent-cli"

/**
 * The version of the CLI package that owns the entry script, or null when there
 * is none (a standalone executable) or it cannot be read right now (an install
 * in progress rewrites it).
 */
export function installedVersion(scriptPath: string): string | null {
  let directory: string
  try {
    // A global install puts a link on the PATH; the package is where it leads.
    directory = path.dirname(fs.realpathSync(scriptPath))
  } catch {
    return null
  }
  for (;;) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(directory, "package.json"), "utf8")
      ) as { name?: unknown; version?: unknown }
      if (manifest.name === PACKAGE_NAME) {
        return typeof manifest.version === "string" ? manifest.version : null
      }
    } catch {
      // No manifest here, or not a readable one: the package may be further up.
    }
    const parent = path.dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

/** Call `onDrift` once, when the installed CLI is no longer `startedFrom`. */
export function watchVersionDrift(options: {
  startedFrom: string
  scriptPath: string
  intervalMs: number
  onDrift: (installed: string) => void
}): () => void {
  const timer = setInterval(() => {
    const installed = installedVersion(options.scriptPath)
    if (installed === null || installed === options.startedFrom) return
    clearInterval(timer)
    options.onDrift(installed)
  }, options.intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
