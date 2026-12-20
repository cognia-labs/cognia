/**
 * `/doctor` disk report: how much room this machine has, and where the CLI's
 * own footprint sits. It prints the commands the user could run to reclaim
 * space and performs zero changes itself. The filesystem it receives is a
 * read-only facade, so there is no path by which it could delete anything.
 */

import fs from "node:fs"
import path from "node:path"
import { shellQuote } from "../../util/shell"

import {
  directoryBytes,
  formatBytes,
  freeBytesAt,
  type ReadOnlyDirFs,
  type StatfsFn,
} from "../../util/disk"

export interface DiskReportEntry {
  label: string
  path: string
  /** Undefined when the directory does not exist or cannot be read. */
  bytes?: number
  /** What the user could run to reclaim it. Never run by the report. */
  reclaim?: string
}

export interface DiskReport {
  checkedAt: number
  /** Free bytes on the filesystem holding the config home. */
  freeBytes?: number
  entries: DiskReportEntry[]
}

export interface DiskReportDeps {
  /** Config home (`~/.cognia`). */
  home: string
  /** Repository root when the CLI runs inside a checkout, for `cli/dist` and `target/`. */
  repoRoot?: string
  fsx?: ReadOnlyDirFs
  statfs?: StatfsFn
  now?: () => number
}

function isCogniaCheckout(root: string): boolean {
  try {
    return (
      JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name === "cognia-next"
    )
  } catch {
    return false
  }
}

/** Format a platform-appropriate directory removal hint. */
function removeDirCmd(target: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `Remove-Item -Recurse -Force '${target.replace(/'/g, "''")}'`
  }
  return `rm -rf -- ${shellQuote(target)}`
}

/** The directories the report measures, with the reclaim command for each. */
export function diskReportTargets(
  home: string,
  repoRoot?: string,
  platform: NodeJS.Platform = process.platform
): DiskReportEntry[] {
  const sessions = path.join(home, "sessions")
  const logs = path.join(home, "logs")
  const checkpoints = path.join(home, "checkpoints")
  const plugins = path.join(home, "plugins")
  const targets: DiskReportEntry[] = [
    {
      label: "Sessions",
      path: sessions,
      // The CLI's own transcripts (`<id>.jsonl`) and their external-session
      // links: plain files no command manages. List the old ones first.
      reclaim:
        platform === "win32"
          ? `Get-ChildItem '${sessions.replace(/'/g, "''")}' | Where-Object LastWriteTime -lt (Get-Date).AddDays(-30)`
          : `find ${shellQuote(sessions)} -type f -mtime +30 -print   # review, then rerun with -delete`,
    },
    { label: "Logs", path: logs, reclaim: removeDirCmd(logs, platform) },
    { label: "Checkpoints", path: checkpoints, reclaim: removeDirCmd(checkpoints, platform) },
    { label: "Plugins", path: plugins, reclaim: removeDirCmd(plugins, platform) },
  ]
  if (repoRoot && isCogniaCheckout(repoRoot)) {
    const dist = path.join(repoRoot, "cli", "dist")
    const target = path.join(repoRoot, "target")
    targets.push(
      {
        label: "CLI build",
        path: dist,
        reclaim: `${removeDirCmd(dist, platform)}   # pnpm cli:build rebuilds it`,
      },
      {
        label: "Cargo target",
        path: target,
        reclaim: `cargo clean --manifest-path ${shellQuote(path.join(repoRoot, "Cargo.toml"))}`,
      }
    )
  }
  return targets
}

export async function buildDiskReport(deps: DiskReportDeps): Promise<DiskReport> {
  const fsx = deps.fsx ?? fs.promises
  const checkedAt = (deps.now ?? Date.now)()
  const targets = diskReportTargets(deps.home, deps.repoRoot)
  const [freeBytes, sizes] = await Promise.all([
    freeBytesAt(deps.home, deps.statfs),
    Promise.all(targets.map((target) => directoryBytes(target.path, fsx))),
  ])
  const entries: DiskReportEntry[] = targets.map((target, index) => {
    const bytes = sizes[index]
    return bytes === undefined ? { ...target, reclaim: undefined } : { ...target, bytes }
  })
  return {
    checkedAt,
    ...(freeBytes !== undefined ? { freeBytes } : {}),
    entries,
  }
}

/** Plain-text rendering, one line per entry, then the commands. */
export function formatDiskReport(report: DiskReport): string {
  const lines = [`Free space:   ${formatBytes(report.freeBytes)}`]
  for (const entry of report.entries) {
    const size = entry.bytes === undefined ? "absent" : formatBytes(entry.bytes)
    lines.push(`  ${entry.label.padEnd(13)} ${size.padStart(9)}  ${entry.path}`)
  }
  const reclaimable = report.entries.filter((entry) => entry.reclaim && (entry.bytes ?? 0) > 0)
  if (reclaimable.length > 0) {
    lines.push("To reclaim (nothing is deleted by this report):")
    for (const entry of reclaimable) lines.push(`  ${entry.reclaim}`)
  }
  return lines.join("\n")
}
